import {
  type CopyPreview,
  type MaintenanceRequest,
  maintenanceRef as ref,
  type StagingRun,
  stagingRun,
} from "@opsifier/contract";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { maintenanceRecords as records, users } from "../../core/db/schema";
import { conflict } from "../../core/errors";
import { findAction } from "../actions/repo";
import { type Bridge, exchange, receipt } from "./bridge";
import { requireDecision, scope } from "./decisions";
import { attestation, digest, inspectPreview } from "./preview";

const orderSchema = z.strictObject({
  order: ref,
  plan: z.string().regex(/^[a-f0-9]{64}$/),
  actor: z.string().max(128),
  requestedBy: ref,
  expiresAt: z.iso.datetime(),
  decisionId: z.string().regex(/^[a-f0-9]{64}$/),
});
const now = (d: AppDeps) => new Date(d.now()).toISOString();
function refuse(): never {
  throw conflict("copy_refused", "Review the approved plan, evidence, actor and expiry.");
}
function authorized(d: AppDeps, project: string, plan: CopyPreview, key: string) {
  const order = attestation(d, project, "order", orderSchema);
  if (
    !order ||
    d.db.select({ role: users.role }).from(users).where(eq(users.id, plan.actor)).get()?.role !== "admin" ||
    order.order !== key ||
    order.plan !== plan.id ||
    order.actor !== plan.actor ||
    order.requestedBy === plan.actor ||
    plan.blockers.length ||
    !plan.expiresAt ||
    Date.parse(order.expiresAt) > Date.parse(plan.expiresAt) ||
    Date.parse(order.expiresAt) <= d.now()
  )
    refuse();
  const proof = requireDecision(d, project, order.decisionId);
  if (
    proof.kind !== "engine" ||
    proof.environment !== "production" ||
    proof.target !== plan.connection ||
    proof.source !== plan.source ||
    proof.revision !== plan.revision ||
    proof.values.version !== plan.version ||
    proof.values.family !== plan.family
  )
    refuse();
  return order;
}
function save(d: AppDeps, r: StagingRun) {
  r.updatedAt = now(d);
  if (
    !d.db
      .update(records)
      .set({ data: r })
      .where(and(scope(r.project, "copy"), eq(records.id, r.id)))
      .run().changes
  )
    refuse();
}
function read(d: AppDeps, project: string, id: string) {
  const row = d.db
    .select()
    .from(records)
    .where(and(scope(project, "copy"), eq(records.id, id)))
    .get();
  return row ? stagingRun.parse(row.data) : undefined;
}
function busy(d: AppDeps, r: StagingRun) {
  const action = r.actionId ? findAction(d.db, r.actionId) : undefined;
  return action?.status === "queued" || action?.status === "running";
}
function recheck(d: AppDeps, r: StagingRun) {
  const plan = inspectPreview(d, r.project, r.plan.actor);
  const order = authorized(d, r.project, plan, r.order);
  if (
    plan.id !== r.plan.id ||
    order.decisionId !== r.decisionId ||
    order.requestedBy !== r.requestedBy ||
    order.expiresAt !== r.expiresAt
  )
    refuse();
}

const next = { sanitize: "import", import: "verify", verify: "activate" } as const;
async function perform(d: AppDeps, r: StagingRun, bridge: Bridge, signal: AbortSignal, inspect: boolean) {
  while (true) {
    const cleanup = r.phase === "remove";
    signal.throwIfAborted();
    if (!cleanup) recheck(d, r);
    const response = receipt.parse(await bridge(d, r, inspect, signal));
    signal.throwIfAborted();
    if (read(d, r.project, r.id)?.actionId !== r.actionId) throw Error();
    if (response.id !== r.id || response.phase !== r.phase || response.result === "unknown") throw Error();
    if (response.result === "refused" && !cleanup) {
      r.reason = "connector_refused";
      r.phase = "remove";
      r.state = "removing";
      save(d, r);
      inspect = false;
      continue;
    }
    if (response.result !== "complete") throw Error();
    const first = r.receipts[0];
    if (
      !cleanup &&
      (!response.tables ||
        (first &&
          (first.snapshot !== response.snapshot ||
            first.rows !== response.rows ||
            first.tables !== response.tables)))
    )
      throw Error();
    if (!cleanup) recheck(d, r);
    r.receipts.push({
      phase: r.phase,
      at: now(d),
      snapshot: response.snapshot,
      rows: response.rows,
      tables: response.tables,
    });
    if (r.phase === "activate" || r.phase === "remove") {
      r.state = r.phase === "activate" ? "ready" : "removed";
      save(d, r);
      return;
    }
    r.phase = next[r.phase];
    save(d, r);
    inspect = false;
  }
}
function enqueue(d: AppDeps, r: StagingRun, bridge: Bridge, inspect: boolean) {
  const action = d.actions.enqueue({
    type: "maintenance.staging",
    projectName: r.project,
    title: "Staging " + r.id.slice(0, 12) + " · " + r.phase,
    run: async (ctx) => {
      if (read(d, r.project, r.id)?.actionId !== ctx.id) throw Error("Superseded staging action.");
      try {
        await perform(d, r, bridge, ctx.signal, inspect);
      } catch {
        if (read(d, r.project, r.id)?.actionId === ctx.id) {
          r.state = r.phase === "remove" ? "cleanup_required" : "review";
          r.reason = "unconfirmed";
          save(d, r);
        }
        throw Error("No confirmed staging result. Inspect the execution before continuing.");
      }
      if (r.reason === "connector_refused") throw Error("Connector refused staging. Cleanup confirmed.");
    },
  });
  r.actionId = action.id;
  save(d, r);
}
function remove(d: AppDeps, r: StagingRun, bridge: Bridge, reason: string) {
  if (r.state === "removed" || (r.phase === "remove" && busy(d, r))) return;
  if (r.actionId && busy(d, r)) d.actions.cancel(r.actionId);
  r.phase = "remove";
  r.state = "removing";
  r.reason = reason;
  save(d, r);
  enqueue(d, r, bridge, false);
}
export function copies(
  d: AppDeps,
  project: string,
  plan: CopyPreview,
  input: MaintenanceRequest,
  bridge: Bridge = exchange,
) {
  let selected: StagingRun | undefined;
  if (input.op === "start") {
    if (plan.id !== input.plan) refuse();
    const id = digest([project, plan.projectCreatedAt, "copy", input.order]);
    selected = read(d, project, id);
    if (selected) {
      if (selected.plan.id !== input.plan || selected.plan.actor !== plan.actor) refuse();
    } else {
      const order = authorized(d, project, plan, input.order);
      const existing = d.db
        .select()
        .from(records)
        .where(scope(project, "copy"))
        .all()
        .some((row) => {
          const other = stagingRun.parse(row.data);
          return other.state !== "removed" && other.plan.target === plan.target;
        });
      if (existing) refuse();
      const run: StagingRun = {
        id,
        project,
        plan,
        order: order.order,
        requestedBy: order.requestedBy,
        decisionId: order.decisionId,
        expiresAt: order.expiresAt,
        createdAt: now(d),
        updatedAt: now(d),
        phase: "sanitize",
        state: "running",
        actionId: null,
        reason: null,
        receipts: [],
      };
      d.db
        .insert(records)
        .values({ id, projectName: project, kind: "copy", createdAt: new Date(d.now()), data: run })
        .run();
      enqueue(d, run, bridge, false);
      selected = run;
    }
  } else if (input.op === "status" || input.op === "resume" || input.op === "cancel") {
    const run = read(d, project, input.id);
    if (!run) refuse();
    if (input.op === "cancel") remove(d, run, bridge, "cancelled");
    if (input.op === "resume") {
      if (
        run.plan.actor !== plan.actor ||
        busy(d, run) ||
        run.phase === "remove" ||
        !["review", "running"].includes(run.state)
      )
        refuse();
      recheck(d, run);
      run.state = "running";
      run.reason = null;
      enqueue(d, run, bridge, true);
    }
    selected = run;
  }
  const rows = d.db
    .select()
    .from(records)
    .where(scope(project, "copy"))
    .orderBy(desc(records.createdAt))
    .limit(10)
    .all()
    .map((x) => stagingRun.parse(x.data));
  const result = selected ? [selected, ...rows.filter((r) => r.id !== selected?.id)] : rows;
  // Do not advertise a retry while the action runner is still closing the previous log.
  return result.map((run): StagingRun => {
    if (run.state !== "removed" && run.phase !== "remove" && Date.parse(run.expiresAt) <= d.now())
      return { ...run, state: "cleanup_required", reason: "expired" };
    if (run.state === "review" && busy(d, run)) return { ...run, state: "running" };
    return run;
  });
}
/** The only scheduled operation is retirement. Never resume an extraction on boot. */
export function retire(d: AppDeps, bridge: Bridge = exchange) {
  for (const row of d.db.select().from(records).where(eq(records.kind, "copy")).all()) {
    const run = stagingRun.parse(row.data);
    if (run.state === "removed") continue;
    if (Date.parse(run.expiresAt) <= d.now() || (run.phase === "remove" && !busy(d, run))) {
      remove(d, run, bridge, run.reason ?? "expired");
    } else if (run.state === "running" && !busy(d, run)) {
      run.state = "review";
      run.reason = "interrupted";
      save(d, run);
    }
  }
}
