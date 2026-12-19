import { lstatSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { copyPhase, type StagingRun } from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../core/context";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const receipt = z.strictObject({
  id: hash,
  phase: copyPhase,
  snapshot: hash,
  rows: z.number().int().nonnegative(),
  tables: z.number().int().nonnegative(),
  result: z.enum(["complete", "refused", "unknown"]),
});
export type Bridge = (d: AppDeps, run: StagingRun, inspect: boolean, signal: AbortSignal) => Promise<unknown>;

/** A trusted source-side connector. Never pass credentials, SQL, data rows or provider diagnostics. */
export const exchange: Bridge = async (d, run, inspect, signal) => {
  const dir = join(d.config.dataDir, "maintenance");
  const socketPath = join(dir, "staging.sock");
  if (!lstatSync(dir).isDirectory() || !lstatSync(socketPath).isSocket())
    throw Error("Connector unavailable.");
  const msg = JSON.stringify({
    id: run.id,
    phase: run.phase,
    inspect,
    project: run.project,
    plan: run.plan,
    order: run.order,
    requestedBy: run.requestedBy,
    expiresAt: run.expiresAt,
    snapshot: run.receipts[0]?.snapshot ?? null,
  });
  return new Promise((resolve, reject) => {
    const fail = () => reject(Error("Unconfirmed connector result."));
    const req = request(
      {
        socketPath,
        method: "POST",
        path: "/v1/staging",
        agent: false,
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(msg) },
        signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]),
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.destroy();
          fail();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("error", fail);
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 2048) {
            res.destroy();
            fail();
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            fail();
          }
        });
      },
    );
    req.on("error", fail);
    req.end(msg);
  });
};
