import { once } from "node:events";
import { join } from "node:path";
import { maintenanceReport, type StagingRun } from "@opsifier/contract";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { retire } from "./copies";
import { fixture } from "./fixtures";
import { type Policy, type Snapshot, sanitize } from "./sanitize";
import { connectorServer, type Proof, sourceWorker } from "./source-worker";

const policy: Policy = {
  users: { uid: { key: "person" }, mail: { alias: "email" }, active: { constant: 0 } },
  content: { author: { reference: "person" }, body: { constant: null } },
  sessions: "exclude",
  media: "exclude",
};
it("refuses unknown tables, additional columns and dangling relations", () => {
  const data = {
    users: { columns: ["uid", "mail", "active"], rows: [{ uid: 44, mail: "marker", active: 1 }] },
    content: { columns: ["author", "body"], rows: [{ author: 45, body: "marker" }] },
  };
  expect(() => sanitize(data, { users: policy.users ?? "exclude" }, [])).toThrow();
  const allowed = { ...policy };
  delete allowed.sessions;
  delete allowed.media;
  expect(() => sanitize(data, allowed, [])).toThrow();
  data.content.rows[0] = { author: 44, body: "marker" };
  expect(() => sanitize(data, allowed, ["users"])).toThrow();
  expect(JSON.stringify(sanitize(data, allowed, []))).not.toContain("marker");
  data.content.columns.push("new_field");
  expect(() => sanitize(data, allowed, [])).toThrow();
});
it.each(["recover", "refuse", "egress", "cancel", "markers"])(
  "runs a single explicit, isolated copy over a local socket (%s)",
  async (mode) => {
    // A private mkdtemp under the short system temp path fits Unix socket path limits on macOS.
    vi.stubEnv("TMPDIR", "/tmp");
    const { c, iso, write, meta, request } = await fixture();
    vi.unstubAllEnvs();
    const journal = new Database(":memory:");
    const target = new Database(":memory:");
    const sourceData = {
      users: [{ uid: 55, mail: "private-marker", active: 1 }],
      content: [{ author: 55, body: "private-marker" }],
    };
    const raw = JSON.stringify(sourceData);
    const sql: string[] = [];
    let imports = 0,
      opens = 0,
      starts = 0,
      removed = 0;
    let committed: Proof | null = null;
    const previous = "old-staging";
    target.exec("CREATE TABLE existing (name TEXT); INSERT INTO existing VALUES ('old-staging')");
    let order: {
      order: string;
      plan: string;
      actor: string;
      requestedBy: string;
      expiresAt: string;
      decisionId: string;
    };
    const worker = sourceWorker(
      journal,
      {
        approve: async (m) => m.plan.id === order.plan && m.order === order.order,
        validate: async (_, data) => mode !== "markers" && !JSON.stringify(data).includes("private-marker"),
        open: async () => {
          opens++;
          return {
            policy,
            close: async () => {},
            reader: {
              rows: async (text) => {
                sql.push(text);
                if (text.includes("information_schema"))
                  return Object.keys(policy).map((name) => ({ name, engine: "InnoDB" }));
                const name = text.includes("users") ? "users" : "content";
                if (text.startsWith("SHOW"))
                  return Object.keys(sourceData[name][0] ?? {}).map((Field) => ({ Field }));
                if (text.startsWith("SELECT")) return sourceData[name];
                return [];
              },
            },
          };
        },
      },
      {
        isolated: async (m) => ({
          owner: m.id,
          staging: true,
          expiresAt: m.expiresAt,
          encrypted: true,
          egressBlocked: mode !== "egress",
          jobsDisabled: true,
        }),
        importOnce: async (m, data: Snapshot) => {
          imports++;
          target.exec(
            "CREATE TABLE users(uid INTEGER PRIMARY KEY,mail TEXT,active INTEGER); CREATE TABLE content(author INTEGER REFERENCES users(uid),body TEXT)",
          );
          for (const user of data.users ?? [])
            target.prepare("INSERT INTO users VALUES (@uid,@mail,@active)").run(user);
          for (const item of data.content ?? [])
            target.prepare("INSERT INTO content VALUES (@author,@body)").run(item);
          committed = {
            id: m.id,
            snapshot: m.snapshot ?? "",
            phase: "import",
            tables: 2,
            rows: 2,
            result: "complete",
          };
          if (mode === "recover") throw Error("private-marker");
        },
        inspect: async () => committed,
        verify: async () =>
          mode !== "refuse" &&
          !!target
            .prepare(
              "SELECT 1 FROM content JOIN users ON uid=author WHERE active=0 AND body IS NULL AND mail LIKE '%@example.invalid'",
            )
            .get(),
        startAndCheck: async () => {
          starts++;
          return true;
        },
        removeOwned: async () => {
          target.exec("DROP TABLE IF EXISTS content; DROP TABLE IF EXISTS users");
          removed++;
          return true;
        },
      },
      c.deps.now,
    );
    const server = connectorServer(worker);
    try {
      server.listen(join(c.dataDir, "maintenance", "staging.sock"));
      await once(server, "listening");
      const preview = maintenanceReport.parse((await request({ op: "preview" })).body).preview;
      const binding = {
        source: "primary",
        target: "live-web",
        revision: "r1",
        environment: "production",
        family: "mysql",
      };
      write("rules", {
        projectCreatedAt: meta.projectCreatedAt,
        rules: [
          { ...binding, id: "db", minimum: "8.0.0", kind: "engine", maxAgeSeconds: 600, ruleVersion: "v1" },
        ],
      });
      write("db", { ...binding, version: "8.0.35", observedAt: iso() });
      const decisionId =
        maintenanceReport.parse((await request({ op: "evaluate", rule: "db" })).body).decisions[0]?.id ?? "";
      const input = { op: "start", order: "single-use", plan: preview.id };
      expect((await request(input)).status).toBe(409);
      order = {
        order: input.order,
        plan: preview.id,
        actor: preview.actor,
        requestedBy: "reviewer",
        decisionId,
        expiresAt: iso(120000),
      };
      write("order", { ...order, actor: "wrong" });
      expect((await request(input)).status).toBe(409);
      write("order", { ...order, requestedBy: preview.actor });
      expect((await request(input)).status).toBe(409);
      write("order", order);
      const reviewed = maintenanceReport.parse((await request({ op: "preview" })).body);
      expect(reviewed.preparation).toMatchObject({ state: "review", authorized: false });
      expect(reviewed.copies).toEqual([]);
      expect((await request({ ...input, plan: "0".repeat(64) })).status).toBe(409);
      retire(c.deps);
      expect(opens).toBe(0);
      const run = async (body: unknown) => {
        const result = await request(body);
        expect(
          result.status,
          JSON.stringify((result.body as { error?: { code?: string } }).error?.code),
        ).toBe(200);
        expect(JSON.stringify(result.body)).not.toContain("private-marker");
        return maintenanceReport.parse(result.body).copies[0] as StagingRun;
      };
      const { id } = await run(input);
      expect((await run(input)).id).toBe(id);
      const wait = async (state: string) =>
        vi.waitFor(async () => expect((await run({ op: "status", id })).state).toBe(state), {
          timeout: 5000,
          interval: 20,
        });
      if (mode === "recover") {
        await wait("review");
        expect(imports).toBe(1);
        await run({ op: "resume", id });
        await wait("ready");
        expect(starts).toBe(1);
        expect(JSON.stringify(journal.prepare("SELECT * FROM runs").all())).not.toContain("private-marker");
        c.advance(120001);
        expect((await run({ op: "status", id })).state).toBe("cleanup_required");
        retire(c.deps);
      } else if (mode === "egress") {
        await wait("review");
        expect(imports).toBe(0);
        expect(starts).toBe(0);
        await run({ op: "cancel", id });
      } else if (mode === "cancel") {
        await wait("ready");
        await run({ op: "cancel", id });
      } else expect(starts).toBe(0);
      await wait("removed");
      expect(removed).toBe(1);
      expect(opens).toBe(1);
      expect(imports).toBe(mode === "egress" || mode === "markers" ? 0 : 1);
      expect((await run(input)).state).toBe("removed");
      expect(target.prepare("SELECT name FROM existing").get()).toEqual({ name: previous });
      expect(JSON.stringify(sourceData)).toBe(raw);
      expect(sql.some((q) => q.includes("READ ONLY"))).toBe(true);
      expect(sql.at(-1)).toBe("ROLLBACK");
      expect(sql.some((q) => q.startsWith("SELECT") && q.includes("sessions"))).toBe(false);
    } finally {
      server.close();
      journal.close();
      target.close();
      await c.close();
    }
  },
);
