/** Standalone source-side connector. This file is never loaded by the panel. */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { copyPhase, copyPreview, maintenanceRef } from "@opsifier/contract";
import type Database from "better-sqlite3";
import { z } from "zod";
import { type DatabaseReader, mysqlSnapshot, type Policy, type Snapshot } from "./sanitize";

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const message = z.strictObject({
  id: hash,
  phase: copyPhase,
  inspect: z.boolean(),
  project: maintenanceRef,
  plan: copyPreview.strict(),
  order: maintenanceRef,
  requestedBy: maintenanceRef,
  expiresAt: z.iso.datetime(),
  snapshot: hash.nullable(),
});
export type Message = z.infer<typeof message>;
const proof = z.strictObject({
  id: hash,
  phase: copyPhase,
  snapshot: hash,
  rows: z.number().int().nonnegative(),
  tables: z.number().int().nonnegative(),
  result: z.literal("complete"),
});
export type Proof = z.infer<typeof proof>;
export interface SourceAdapter {
  // Independently match the complete message to the trusted order and live connection.
  approve(m: Message): Promise<boolean>;
  // Validate counts, schema and forbidden markers within the trusted perimeter.
  validate(m: Message, snapshot: Readonly<Snapshot>): Promise<boolean>;
  open(m: Message): Promise<{ reader: DatabaseReader; policy: Policy; close: () => Promise<void> }>;
}
export interface StagingAdapter {
  // The destination reserves a fresh, encrypted, isolated resource for this exact run ID.
  // On inspection only attest an existing reservation, never create one.
  isolated(m: Message): Promise<{
    owner: string;
    staging: boolean;
    encrypted: boolean;
    egressBlocked: boolean;
    jobsDisabled: boolean;
    expiresAt: string;
  }>;
  importOnce(m: Message, snapshot: Snapshot): Promise<void>;
  verify(m: Message, expected: Proof): Promise<boolean>;
  startAndCheck(m: Message): Promise<boolean>;
  // Read-only proof following an interrupted remote operation.
  inspect(m: Message): Promise<Proof | null>;
  // Idempotent, owner-checked and confirmed absent afterwards.
  removeOwned(m: Message): Promise<boolean>;
}
function check(value: unknown): asserts value {
  if (!value) throw Error("Unconfirmed staging operation.");
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const previous = { import: "sanitize", verify: "import", activate: "verify" } as const;
export function sourceWorker(
  db: Database.Database,
  source: SourceAdapter,
  target: StagingAdapter,
  now: () => number = Date.now,
) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, binding TEXT NOT NULL, phase TEXT NOT NULL, proof TEXT, payload TEXT)",
  );
  const get = db.prepare("SELECT * FROM runs WHERE id=?");
  const active = new Set<string>();
  return async (raw: unknown) => {
    const m = message.parse(raw);
    const { phase, id } = m;
    const binding = digest([m.project, m.plan, m.order, m.requestedBy, m.expiresAt]);
    const unknown = { id, phase, snapshot: m.snapshot ?? digest(id), tables: 0, rows: 0, result: "unknown" };
    if (active.has(id)) return unknown;
    active.add(id);
    try {
      const row = get.get(id) as
        | { binding: string; phase: string; proof: string | null; payload: string | null }
        | undefined;
      check(!row || row.binding === binding);
      const prior = row?.proof ? proof.parse(JSON.parse(row.proof)) : null;
      if (row?.phase === "remove" && prior?.phase === "remove") return phase === "remove" ? prior : unknown;
      const fresh = () =>
        Date.parse(m.expiresAt) > now() &&
        m.plan.expiresAt &&
        Date.parse(m.plan.expiresAt) >= Date.parse(m.expiresAt);
      const authorize = async () => {
        check(m.plan.blockers.length === 0 && fresh() && (await source.approve(m)) && fresh());
      };
      const guard = async () => {
        await authorize();
        const isolated = await target.isolated(m);
        check(
          isolated.owner === id &&
            isolated.staging &&
            isolated.encrypted &&
            isolated.egressBlocked &&
            isolated.jobsDisabled &&
            isolated.expiresAt === m.expiresAt &&
            fresh(),
        );
      };
      const commit = (value: Proof, payload: string | null) => {
        db.prepare("UPDATE runs SET phase=?, proof=?, payload=? WHERE id=?").run(
          phase,
          JSON.stringify(value),
          payload,
          id,
        );
        return value;
      };
      if (phase === "remove") {
        // Tombstone even if cancellation arrived before the initial request.
        db.prepare(
          "INSERT INTO runs(id,binding,phase) VALUES(?,?,'remove') ON CONFLICT(id) DO UPDATE SET phase='remove',payload=NULL,proof=NULL",
        ).run(id, binding);
        check(await target.removeOwned(m));
        return commit({ ...unknown, result: "complete" }, null);
      }
      await authorize();
      if (row?.phase === "remove") return unknown;
      if (prior?.phase === phase && row?.phase === phase) {
        if (phase !== "sanitize") {
          check(m.snapshot === prior.snapshot);
          await guard();
        }
        return prior;
      }
      if (m.inspect) {
        if (!row || phase === "sanitize" || row.phase !== phase || !prior) return unknown;
        check(m.snapshot === prior.snapshot);
        const remote = proof.parse(await target.inspect(m));
        check(
          remote.id === id &&
            remote.phase === phase &&
            remote.snapshot === prior.snapshot &&
            remote.rows === prior.rows &&
            remote.tables === prior.tables,
        );
        await guard();
        return commit(remote, null);
      }
      if (phase === "sanitize") {
        if (row) return unknown;
        db.prepare("INSERT INTO runs(id,binding,phase) VALUES(?,?,?)").run(id, binding, phase);
        try {
          check(m.plan.family === "mysql" || m.plan.family === "mariadb");
          const connection = await source.open(m);
          let snapshot: Snapshot;
          try {
            snapshot = await mysqlSnapshot(connection.reader, connection.policy, m.plan.exclusions);
          } finally {
            await connection.close();
          }
          check(await source.validate(m, snapshot));
          await authorize();
          const entries = Object.values(snapshot);
          return commit(
            {
              id,
              phase,
              snapshot: digest(snapshot),
              rows: entries.reduce((n, e) => n + e.length, 0),
              tables: entries.length,
              result: "complete",
            },
            JSON.stringify(snapshot),
          );
        } catch {
          return { ...unknown, result: "refused" };
        }
      }
      check(
        row &&
          prior &&
          row.phase === previous[phase] &&
          prior.phase === row.phase &&
          m.snapshot === prior.snapshot,
      );
      db.prepare("UPDATE runs SET phase=? WHERE id=?").run(phase, id);
      await guard();
      if (phase === "import") {
        check(row.payload);
        const data = JSON.parse(row.payload) as Snapshot;
        check(digest(data) === prior.snapshot);
        await target.importOnce(m, data);
      } else if (phase === "verify") {
        if (!(await target.verify(m, prior))) return { ...unknown, result: "refused" };
      } else if (!(await target.startAndCheck(m))) return { ...unknown, result: "refused" };
      await guard();
      return commit({ ...prior, phase }, null);
    } catch {
      return unknown;
    } finally {
      active.delete(id);
    }
  };
}
/** Bind this server only to a private Unix socket in a protected directory. */
export function connectorServer(handle: ReturnType<typeof sourceWorker>) {
  return createServer(async (req, res) => {
    try {
      check(req.method === "POST" && req.url === "/v1/staging");
      let n = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        n += chunk.length;
        check(n <= 32768);
        chunks.push(chunk);
      }
      const result = await handle(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } catch {
      res.writeHead(400);
      res.end();
    }
  });
}
