import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { ScenarioInput, ScenarioRun, ScenarioStep } from "@opsifier/contract";
import { and, desc, eq, isNull, lt } from "drizzle-orm";
import { currentSource, runAs } from "../../core/actions/source";
import type { AppDeps } from "../../core/context";
import { publicationGrants, scenarioRuns } from "../../core/db/schema";
import { conflict, forbidden, notFound } from "../../core/errors";
import { type Access, hasProjectLevel } from "../access/rules";
import { emit } from "../events/outbox";
import { retention } from "../events/retention";
import { requireDecision } from "../maintenance/decisions";
import { documentOf } from "../project-profile/routes";
import { watchId } from "../security-watch/keys";
import { requireProject } from "../services/service";
import { plan } from "./plans";

export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const now = (d: AppDeps) => new Date(d.now()).toISOString();
const hour = 3600000;
const busy = new WeakSet<AppDeps>();
const locked = new WeakSet<AppDeps>();
export type Result = {
  state: "done" | "running" | "retry" | "review" | "failed";
  actionId?: string;
  evidence?: ScenarioStep["evidence"];
};
export type Driver = (
  deps: AppDeps,
  run: ScenarioRun,
  step: ScenarioStep,
  recovering: boolean,
) => Promise<Result>;

export function policy(deps: AppDeps, project: string, input: ScenarioInput) {
  const doc = documentOf(deps, project);
  const manifest = doc.manifests.find((m) => m.id === input.branchId);
  const profile = doc.profile;
  if (
    !profile ||
    !manifest ||
    !profile.branches.includes(input.branchId) ||
    doc.missing.length ||
    profile.autonomy === "paused"
  )
    throw conflict("incomplete_profile", "Complete and enable this project profile first.");
  if (
    input.update &&
    !manifest.manifest.roots.some(
      (root) => root.directory === input.update?.folder && root.manager === input.update?.manager,
    )
  )
    throw conflict("unknown_root", "Choose a declared package directory.");
  const role = input.recipe?.target;
  if (
    role &&
    (profile.targets.filter((t) => t.role === role).length !== 1 ||
      (role === "production" && ["no_production", "on_site"].includes(profile.autonomy)))
  )
    throw conflict("invalid_target", "Choose a single permitted check target in the project profile.");
  const scope: unknown[] = [doc.profile, doc.updatedAt, manifest];
  const environment = input.kind === "post-deploy-checks" ? "production" : (role ?? "staging");
  const targets = profile.targets.filter((t) => t.role === environment);
  const required = targets.flatMap((t) => t.requiredEvidence ?? []);
  const verified = new Map<string, string>();
  for (const id of input.evidenceIds ?? []) {
    const proof = requireDecision(deps, project, id);

    if (
      proof.revision !== manifest.commit ||
      proof.environment !== environment ||
      targets.length !== 1 ||
      targets[0]?.accessRef !== proof.target
    )
      throw conflict("wrong_evidence", "The observation belongs to another target or revision.");
    verified.set(proof.rule, proof.ruleVersion);
    scope.push([id, proof.changes.length]);
  }
  if (required.some(({ rule, ruleVersion }) => verified.get(rule) !== ruleVersion))
    throw conflict("evidence_required", "Supply current evidence for all required target rules.");
  if (input.publish) {
    const grant = deps.db
      .select({ nonce: publicationGrants.nonce, spec: publicationGrants.spec })
      .from(publicationGrants)
      .where(eq(publicationGrants.sourceId, input.branchId))
      .get();
    if (!grant || !(Date.parse(grant.spec.expiresAt) > deps.now()))
      throw conflict(
        "publication_required",
        "Grant publication on this branch before starting the execution.",
      );
    scope.push(grant.nonce);
  }
  return {
    profile,
    commit: manifest.commit,
    hash: hash(JSON.stringify(scope)),
  };
}
function save(d: AppDeps, run: ScenarioRun) {
  run.updatedAt = now(d);
  d.db
    .update(scenarioRuns)
    .set({ data: run, finishedAt: run.finishedAt ? new Date(run.finishedAt) : null })
    .where(eq(scenarioRuns.id, run.id))
    .run();
  return run;
}
export function getRun(d: AppDeps, project: string, id: string) {
  const row = d.db
    .select()
    .from(scenarioRuns)
    .where(and(eq(scenarioRuns.id, id), eq(scenarioRuns.projectName, project)))
    .get();
  if (!row || row.createdAt < requireProject(d, project).createdAt) throw notFound("No such execution.");
  return row.data;
}
export function runs(d: AppDeps, project: string) {
  const start = requireProject(d, project).createdAt;
  return d.db
    .select()
    .from(scenarioRuns)
    .where(eq(scenarioRuns.projectName, project))
    .orderBy(desc(scenarioRuns.createdAt))
    .limit(100)
    .all()
    .filter((row) => row.createdAt >= start)
    .map((row) => row.data);
}
export function createRun(d: AppDeps, project: string, input: ScenarioInput, actor: string) {
  const known = d.db
    .select()
    .from(scenarioRuns)
    .where(and(eq(scenarioRuns.projectName, project), eq(scenarioRuns.requestKey, input.key)))
    .get();
  if (known) {
    if (JSON.stringify(known.data.input) !== JSON.stringify(input))
      throw conflict("key_reused", "The execution key belongs to another request.");
    return getRun(d, project, known.id);
  }
  const p = policy(d, project, input);
  if (active(d).some((row) => row.projectName === project))
    throw conflict("active_scenario", "This project already has an active execution.");
  const id = watchId();
  const run: ScenarioRun = {
    id,
    input,
    project,
    startedAt: now(d),
    updatedAt: now(d),
    finishedAt: null,
    commit: p.commit,
    policyHash: p.hash,
    copy: "sc-" + id.toLowerCase(),
    reason: null,
    state: "queued",
    steps: plan(input).map((type, i) => ({
      key: `${id}.${i}`,
      type,
      status: "pending",
      attempts: 0,
      startedAt: null,
      finishedAt: null,
      deadline: null,
      actionId: null,
      evidence: {},
    })),
  };
  d.db
    .insert(scenarioRuns)
    .values({
      id,
      projectName: project,
      requestKey: input.key,
      createdAt: new Date(d.now()),
      askedBy: currentSource(),
      data: run,
    })
    .run();
  d.actions.record({
    type: "scenario.start",
    title: `Start ${input.kind} (${id})`,
    projectName: project,
    actorEmail: actor,
  });
  return run;
}
/** What it does from here on is done for whoever decided that it goes on. */
function goOnFor(d: AppDeps, run: ScenarioRun) {
  d.db
    .update(scenarioRuns)
    .set({ askedBy: currentSource() ?? null })
    .where(eq(scenarioRuns.id, run.id))
    .run();
}
function clean(d: AppDeps, run: ScenarioRun, reason: string) {
  run.state = "cleaning";
  run.reason = reason;
  for (const s of run.steps) {
    if (s.type === "cleanup" || s.status === "succeeded" || s.status === "failed") continue;
    s.status = s.status === "pending" ? "skipped" : "failed";
    s.finishedAt = now(d);
  }
  save(d, run);
}
export function decide(d: AppDeps, run: ScenarioRun, access: Access, approve: boolean, comment: string) {
  const step = run.steps.find((s) => s.status === "waiting" && s.type === "approval");
  if (!step || run.state !== "waiting") throw conflict("not_waiting", "No approval is pending.");
  if (Date.parse(step.deadline ?? "") <= d.now()) {
    clean(d, run, "expired");
    throw conflict("expired", "The approval deadline passed.");
  }
  const current = policy(d, run.project, run.input);
  const { approvers } = current.profile;
  if (current.hash !== run.policyHash)
    throw conflict("profile_changed", "The profile changed. Start a new execution.");
  const who = access.principal;
  if (
    who.kind !== "session" ||
    !hasProjectLevel(access, run.project, approvers.role) ||
    (approvers.userIds.length && !approvers.userIds.includes(who.user.id))
  )
    throw forbidden("approval_forbidden", "The profile does not allow this approval.");
  step.evidence = { userId: who.user.id, comment, approve };
  step.finishedAt = now(d);
  d.actions.record({
    type: "scenario.decision",
    title: `${approve ? "Approve" : "Refuse"} ${run.id}`,
    projectName: run.project,
    actorEmail: who.user.email,
  });
  goOnFor(d, run);
  if (!approve) clean(d, run, "refused");
  else {
    step.status = "succeeded";
    run.state = "queued";
    save(d, run);
  }
  return run;
}
export function control(d: AppDeps, run: ScenarioRun, mode: "resume" | "abandon", actor: string) {
  if (locked.has(d) || run.finishedAt) throw conflict("not_ready", "This execution is busy or finished.");
  if (mode === "resume") {
    if (run.state !== "review") throw conflict("not_paused", "Only a blocked cleanup can be resumed.");
    run.state = "cleaning";
    const cleanup = run.steps.find((s) => s.type === "cleanup");
    if (cleanup) {
      cleanup.status = "pending";
      cleanup.deadline = null;
      cleanup.actionId = null;
    }
    save(d, run);
  } else {
    if (run.state === "cleaning" || run.state === "review")
      throw conflict("cleanup_required", "Finish cleanup first.");
    const active = run.steps.find((s) => s.status === "running");
    if (active?.actionId) {
      try {
        d.actions.cancel(active.actionId);
      } catch {
        throw conflict("busy", "Wait for the running action to finish.");
      }
    }
    clean(d, run, "abandoned");
  }
  goOnFor(d, run);
  d.actions.record({
    type: `scenario.${mode}`,
    title: `${mode} ${run.id}`,
    projectName: run.project,
    actorEmail: actor,
  });
  return run;
}
function active(d: AppDeps) {
  return d.db
    .select()
    .from(scenarioRuns)
    .where(isNull(scenarioRuns.finishedAt))
    .orderBy(scenarioRuns.createdAt)
    .all();
}
function finish(d: AppDeps, run: ScenarioRun) {
  run.state = run.reason === "abandoned" ? "abandoned" : run.reason ? "failed" : "succeeded";
  run.finishedAt = now(d);
  save(d, run);
  emit(
    d,
    run.state === "succeeded" ? "scenario.succeeded" : "scenario.failed",
    run.project,
    run.input.service,
    { reference: run.id, run: run.id, status: run.state, advisory: run.input.advisory },
  );
  d.actions.record({
    type: "scenario.finished",
    title: `${run.input.kind} ${run.id} ${run.state}`,
    projectName: run.project,
    status: run.state === "succeeded" ? "succeeded" : "failed",
  });
}
async function advance(d: AppDeps, run: ScenarioRun, driver: Driver) {
  const s = run.steps.find((v) => v.status === "pending" || v.status === "running" || v.status === "waiting");
  if (!s) return;
  if (s.type !== "cleanup") {
    try {
      if (policy(d, run.project, run.input).hash !== run.policyHash) throw Error();
    } catch {
      clean(d, run, "profile_changed");
      return;
    }
  }
  const recovering = s.status === "running";
  if (s.status === "pending") {
    s.startedAt ??= now(d);
    s.deadline ??= new Date(
      d.now() +
        (s.type === "approval"
          ? run.input.approvalHours * hour
          : s.type === "wait"
            ? run.input.waitSeconds * 1000
            : hour),
    ).toISOString();
    s.status = "running";
    s.attempts++;
    run.state = s.type === "cleanup" ? "cleaning" : "running";
    save(d, run);
  }
  if (s.type === "wait" || s.type === "approval") {
    if (Date.parse(s.deadline ?? "") <= d.now()) {
      if (s.type === "approval") {
        clean(d, run, "expired");
        return;
      }
      s.status = "succeeded";
      s.finishedAt = now(d);
      run.state = "queued";
    } else if (s.status !== "waiting") {
      s.status = "waiting";
      run.state = "waiting";
      if (s.type === "approval")
        emit(d, "scenario.waiting_approval", run.project, run.input.service, {
          reference: run.id,
          run: run.id,
          advisory: run.input.advisory,
        });
    } else return;
    save(d, run);
    return;
  }
  let result: Result;
  if (Date.parse(s.deadline ?? "") <= d.now()) {
    if (s.actionId)
      try {
        d.actions.cancel(s.actionId);
      } catch {}
    result = { state: "failed", evidence: { timeout: true } };
  } else {
    locked.add(d);
    try {
      result = await driver(d, run, s, recovering);
    } catch {
      result = { state: "review" };
    } finally {
      locked.delete(d);
    }
    // The panel stops without waiting for this one past its time, so what goes wrong by then may well go wrong
    // for that. The step stays under way, as if the process had died: the next start looks how far it got.
    if (d.actions.isStopping() && (result.state === "failed" || result.state === "review")) return;
  }
  if (result.actionId) s.actionId = result.actionId;
  Object.assign(s.evidence, result.evidence);
  if (result.state === "running") {
    if (result.actionId || result.evidence) save(d, run);
    return;
  }
  if (result.state === "retry" && s.attempts < 3) {
    s.status = "pending";
    s.actionId = null;
    save(d, run);
    return;
  }
  s.finishedAt = now(d);
  if (result.state === "done") {
    s.status = "succeeded";
    if (s.type === "cleanup") finish(d, run);
    else {
      run.state = "queued";
      save(d, run);
    }
  } else if (s.type === "cleanup") {
    s.status = "failed";
    run.state = "review";
    run.reason ??= "cleanup_failed";
    save(d, run);
  } else {
    s.status = "failed";
    clean(d, run, `${s.type}_${result.state}`);
  }
}
export async function tick(d: AppDeps, driver: Driver) {
  if (busy.has(d)) return;
  busy.add(d);
  try {
    const rows = active(d);
    // A step may do no more than whoever it is done for could ask for by now. The panel decides none of it.
    const goOn = ({ data, askedBy }: (typeof rows)[number]) =>
      askedBy === null
        ? advance(d, data, driver)
        : runAs({ origin: "system", onBehalfOf: askedBy }, () => advance(d, data, driver));
    for (const row of rows) if (row.data.state === "waiting") await goOn(row);
    const next =
      rows.find((r) => r.data.state === "running" || r.data.state === "cleaning") ??
      rows.find((r) => r.data.state === "queued");
    if (next) await goOn(next);
    d.db
      .delete(scenarioRuns)
      .where(lt(scenarioRuns.finishedAt, new Date(d.now() - retention(d).executions * 86400000)))
      .run();
  } finally {
    busy.delete(d);
  }
}
export function archive(run: ScenarioRun) {
  const jsonl =
    run.steps
      .map((s) => JSON.stringify({ run: run.id, project: run.project, commit: run.commit, ...s }))
      .join("\n") + "\n";
  const bytes = gzipSync(JSON.stringify(run));
  return { name: run.id + ".json.gz", sha256: hashBytes(bytes), gzipBase64: bytes.toString("base64"), jsonl };
}
const hashBytes = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
