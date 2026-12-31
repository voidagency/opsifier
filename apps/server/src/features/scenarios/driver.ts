import type { ScenarioRun, ScenarioStep } from "@opsifier/contract";
import { interruptedByRestart } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { LIVE_STATES } from "../../core/docker";
import { findAction } from "../actions/repo";
import { requireBox } from "../box/service";
import { runInWorkspace } from "../box/workspace-run";
import { worksOutside } from "../project-duplicate/part";
import { duplicateProject } from "../project-duplicate/service";
import { capacityRefusal } from "../project-expiry/capacity";
import { saveExpiry } from "../project-expiry/repo";
import { documentOf } from "../project-profile/routes";
import { findProject } from "../projects/repo";
import { capture } from "../publication/files";
import { findSurvey } from "../security-watch/repo";
import { enqueueSurvey } from "../security-watch/survey";
import { listServiceScripts } from "../service-runtime/repo";
import { findDependencyRecords } from "../service-tabs/box-dependencies/repo";
import {
  coversUpdates,
  enqueueWatchCheck,
  planUpdates,
  scenarioUpdate,
} from "../service-tabs/box-dependencies/service";
import { findRun } from "../service-tabs/scripts/repo";
import { startScenarioScript } from "../service-tabs/scripts/run";
import { enqueueDeploy, enqueueStop } from "../services/lifecycle";
import { inspectOwnedService } from "../services/ownership";
import { reachesServer } from "../services/reach";
import { findService } from "../services/repo";
import { type Driver, hash, policy, type Result } from "./engine";

const adapters: Partial<Record<"publish" | "checks" | "notify", Driver>> = {};
export function attachStep(kind: keyof typeof adapters, driver: Driver) {
  adapters[kind] = driver;
}
const done = (evidence: ScenarioStep["evidence"] = {}): Result => ({ state: "done", evidence });
const pending = (action: { id: string }, evidence?: ScenarioStep["evidence"]): Result => ({
  state: "running",
  actionId: action.id,
  evidence,
});
const blocked: Result = { state: "review" };
const target = (run: ScenarioRun) => ({ projectName: run.project, serviceName: run.input.service });
async function verifyBox(d: AppDeps, run: ScenarioRun, clean: boolean) {
  const ref = target(run);
  const box = requireBox(d, ref);
  if (reachesServer(box)) throw Error();
  const read = async (command: string[]) => {
    const r = await runInWorkspace(d, ref, { command }, { timeoutMs: 15000, maxOutputBytes: 8192 });
    if (r.exitCode !== 0 || r.truncated) throw Error();
    return r.stdout.toString("utf8").trim();
  };
  if ((await read(["git", "rev-parse", "HEAD"])) !== run.commit) throw Error();
  if (clean && (await read(["git", "--no-optional-locks", "status", "--porcelain"]))) throw Error();
  // Git reads yield to other requests. The box or its permissions may have changed meanwhile.
  const current = requireBox(d, ref);
  const fingerprint = hash(JSON.stringify([box.createdAt, box.spec]));
  if (
    current.id !== box.id ||
    hash(JSON.stringify([current.createdAt, current.spec])) !== fingerprint ||
    policy(d, run.project, run.input).hash !== run.policyHash
  )
    throw Error();
  return fingerprint;
}
/** Undefined if gone, null if the project is no longer ours to manage. */
function copyOf(d: AppDeps, run: ScenarioRun) {
  const record = findProject(d.db, run.copy);
  if (!record) return undefined;
  const step = run.steps.find((s) => s.type === "copy");
  if (
    !step ||
    record.createdAt.toISOString() !== step.evidence.created ||
    !record.expiryDeletesVolumes ||
    !record.expiresAt ||
    record.expiresAt.toISOString() !== step.evidence.expires
  )
    return null;
  return record;
}
async function cleanup(d: AppDeps, run: ScenarioRun, step: ScenarioStep): Promise<Result> {
  for (const s of run.steps) {
    if (s === step || !s.actionId) continue;
    const action = findAction(d.db, s.actionId);
    if (action && (action.status === "running" || action.status === "queued")) return { state: "running" };
  }
  const copy = copyOf(d, run);
  if (copy && !step.evidence.expiring) {
    // Commit an earlier expiry and the corresponding ownership marker together.
    const when = new Date(d.now());
    const owner = run.steps.find((s) => s.type === "copy");
    if (!owner) return blocked;
    saveExpiry(d.db, run.copy, { expiresAt: when, deleteVolumes: true }, when);
    owner.evidence.expires = when.toISOString();
    return { state: "running", evidence: { expiring: true } };
  }
  // A delayed or reassigned copy must not keep the independently verified box running.
  const boundBox =
    run.steps.find((s) => s.type === "dependencies")?.evidence.box ??
    run.steps.find((s) => s.type === "update")?.evidence.box;
  if (boundBox) {
    const ref = target(run);
    const box = findService(d.db, ref.projectName, ref.serviceName);
    if (step.actionId) {
      const action = findAction(d.db, step.actionId);
      if (action && ["running", "queued"].includes(action.status)) return { state: "running" };
    }
    if (box) {
      // Stopping sets the flag before Docker has wound down the tasks. All other fields must still match.
      if (
        !box.spec.box ||
        reachesServer(box) ||
        hash(JSON.stringify([box.createdAt, { ...box.spec, stopped: false }])) !== boundBox
      )
        return blocked;
      if (!box.spec.stopped) return step.actionId ? blocked : pending(await enqueueStop(d, ref, undefined));
    }
    const live = await inspectOwnedService(d, ref);
    if (live) {
      if (!box || live.spec.Mode?.Replicated?.Replicas !== 0) return blocked;
      const tasks = await d.docker.listTasks({ service: live.name });
      if (tasks.some((t) => LIVE_STATES.has(t.state) || t.desiredState === "running"))
        return { state: "running" };
    }
  }
  if (copy === null) return { state: "review", evidence: { copyAbsent: false, boxStopped: !!boundBox } };
  if (copy) return { state: "running" };
  return done({ copyAbsent: true, boxStopped: !!boundBox });
}
async function verifiedUpdate(d: AppDeps, r: ScenarioRun, s: ScenarioStep): Promise<Result> {
  const update = r.input.update;
  if (!s.actionId || !update || !r.input.advisory) return blocked;
  const { lastUpdate, report } = findDependencyRecords(d.db, target(r));
  const manifest = documentOf(d, r.project).manifests.find((m) => m.id === r.input.branchId)?.manifest;
  const project = report?.projects.find((p) => p.folder === update.folder && p.manager === update.manager);
  if (
    lastUpdate?.actionId === s.actionId &&
    lastUpdate.folder === update.folder &&
    lastUpdate.manager === update.manager &&
    lastUpdate.results.length === update.packages.length &&
    report?.actionId === s.actionId &&
    report.checkedAt >= lastUpdate.finishedAt &&
    project &&
    !project.problem &&
    project.advisoriesProblem === null &&
    !project.omitted &&
    !project.advisories.some((a) => a.id === r.input.advisory) &&
    update.packages.every((p) =>
      lastUpdate.results.some(
        (v) =>
          v.outcome === "updated" &&
          v.name === p.name &&
          v.to === p.version &&
          !v.review?.length &&
          !v.brokenPatches.length,
      ),
    )
  )
    return done({
      verified: "locked_report",
      digest: hash(JSON.stringify(lastUpdate)),
      followUp: hash(JSON.stringify(report)),
      ...(r.input.publish || manifest?.critical || manifest?.playwright
        ? { files: (await capture(d, r)).digest }
        : {}),
    });
  return blocked;
}
async function verifyInterrupted(d: AppDeps, r: ScenarioRun, s: ScenarioStep): Promise<Result> {
  if (s.type === "survey" || s.type === "dependencies") return { state: "retry" };
  if (s.type === "script" && s.actionId) {
    const record = findRun(d.db, target(r), s.actionId);
    if (record?.origin !== "api" || record.originDetail !== s.key || record.scriptName !== r.input.script)
      return blocked;
    if (record.status === "succeeded") return done({ verified: "script_run" });
    if (["queued", "running"].includes(record.status)) return { state: "running" };
  }
  if (s.type === "update") return verifiedUpdate(d, r, s);
  if (s.type === "start" && r.input.copyService && copyOf(d, r)) {
    const record = findService(d.db, r.copy, r.input.copyService);
    if (
      record?.deployed &&
      !record.spec.stopped &&
      record.createdAt.toISOString() === s.evidence.created &&
      s.actionId
    ) {
      const live = await inspectOwnedService(d, { projectName: r.copy, serviceName: r.input.copyService });
      const image = live?.spec.TaskTemplate.ContainerSpec.Image;
      const expected = record.deployed.digest?.split("@").at(-1);
      if (
        !live ||
        !image ||
        !expected ||
        !/^sha256:[0-9a-f]{64}$/.test(expected) ||
        !image.endsWith("@" + expected)
      )
        return blocked;
      const tasks = (await d.docker.listTasks({ service: live.name })).filter(
        (t) => t.state === "running" || t.desiredState === "running",
      );
      if (
        tasks.length > 0 &&
        tasks.length === live.spec.Mode?.Replicated?.Replicas &&
        tasks.every(
          (t) =>
            t.serviceId === live.id &&
            t.state === "running" &&
            t.desiredState === "running" &&
            t.image === image,
        )
      )
        return done({ verified: "deployment", digest: expected });
    }
  }
  return { state: "review", evidence: { verification: "inconclusive" } };
}
export const drive: Driver = async (d, run, s, recovering) => {
  const ref = target(run);
  const input = run.input;
  if (s.type === "cleanup") return cleanup(d, run, s);
  if (s.type === "publish" || s.type === "checks" || s.type === "notify") {
    const handler = adapters[s.type];
    if (handler) return handler(d, run, s, recovering);
    if (s.type === "notify") {
      if (!recovering)
        d.actions.record({
          type: "scenario.notice",
          projectName: run.project,
          title: `Execution ${run.id} completed its planned steps`,
        });
      return done();
    }
    return blocked;
  }
  if (recovering) {
    const action = s.actionId ? findAction(d.db, s.actionId) : undefined;
    if (!action || action.status === "uncertain" || interruptedByRestart(action))
      return verifyInterrupted(d, run, s);
    if (action.status === "running" || action.status === "queued") return { state: "running" };
    if (action.status !== "succeeded") return { state: "failed", evidence: { status: action.status } };
    const evidence: ScenarioStep["evidence"] = { status: action.status, type: action.type };
    if (s.type === "update") {
      const verified = await verifiedUpdate(d, run, s);
      if (verified.state !== "done") return verified;
      Object.assign(evidence, verified.evidence);
    }
    if (s.type === "survey") {
      const id = s.evidence.survey;
      const survey = typeof id === "string" ? findSurvey(d.db, run.project, id) : undefined;
      if (!survey || survey.actionId !== action.id || survey.status !== "done") return blocked;
      evidence.digest = hash(JSON.stringify(survey));
    }
    if (s.type === "dependencies") {
      const data = findDependencyRecords(d.db, ref);
      evidence.digest = hash(JSON.stringify(data.report));
      const pkg = data.report?.projects.find(
        (p) => p.manager === input.update?.manager && p.folder === input.update?.folder,
      );
      if (
        !pkg ||
        pkg.problem ||
        pkg.advisoriesProblem !== null ||
        pkg.omitted ||
        data.report?.actionId !== s.actionId ||
        !input.update ||
        !input.advisory ||
        !coversUpdates(pkg, input.update, input.advisory)
      )
        return blocked;
      // Refuse impossible requests before approval. Replan against the same report when applying.
      try {
        planUpdates(pkg, input.update);
      } catch {
        return blocked;
      }
    }
    return done(evidence);
  }
  if (capacityRefusal(d)) return { state: "retry" };
  switch (s.type) {
    case "survey": {
      const { action, survey } = enqueueSurvey(d, run.project, "manual");
      return pending(action, { survey: survey.id });
    }
    case "dependencies": {
      const box = await verifyBox(d, run, true);
      return pending(await enqueueWatchCheck(d, ref), { box });
    }
    case "update": {
      if (!input.update || !input.advisory) return blocked;
      const box = await verifyBox(d, run, true);
      const check = run.steps.find((s) => s.type === "dependencies");
      const sameReport = () => {
        const report = findDependencyRecords(d.db, ref).report;
        return (
          report &&
          report.actionId === check?.actionId &&
          hash(JSON.stringify(report)) === check.evidence.digest
        );
      };
      if (check?.evidence.box !== box || !sameReport()) return blocked;
      const verify = async () => {
        if (
          (await verifyBox(d, run, true)) !== box ||
          !sameReport() ||
          policy(d, run.project, input).hash !== run.policyHash
        )
          throw Error();
      };
      return pending(await scenarioUpdate(d, ref, input.update, input.advisory, verify), { box });
    }
    case "script": {
      if (
        !input.script ||
        (await verifyBox(d, run, false)) !== run.steps.find((p) => p.type === "update")?.evidence.box
      )
        return blocked;
      const script = listServiceScripts(d.db, ref).find((v) => v.name === input.script);
      if (!script) return blocked;
      return pending(startScenarioScript(d, ref, input.script, s.key), {
        script: hash(script.script.trim()),
      });
    }
    case "copy": {
      const expires = new Date(d.now() + 6 * 3600000).toISOString();
      const action = await duplicateProject(
        d,
        run.project,
        { name: run.copy, data: "none", deploy: false, expiry: { expiresAt: expires, deleteVolumes: true } },
        null,
        undefined,
      );
      return pending(action, {
        created: findProject(d.db, run.copy)?.createdAt.toISOString() ?? "",
        expires,
      });
    }
    case "start": {
      if (!input.copyService) return blocked;
      const seen = findService(d.db, run.copy, input.copyService);
      // Nobody is there to say that it may work in the data of the project it was copied from.
      if (seen && (await worksOutside(d, seen, run.project)))
        return { state: "review", evidence: { sharesSourceData: true } };
      // It may have changed while its files were read.
      const record = findService(d.db, run.copy, input.copyService);
      if (!copyOf(d, run) || !record || record.updatedAt.getTime() !== seen?.updatedAt.getTime())
        return blocked;
      if (reachesServer(record)) return blocked;
      return pending(enqueueDeploy(d, { projectName: run.copy, serviceName: input.copyService }, undefined), {
        created: record.createdAt.toISOString(),
      });
    }
    default:
      return blocked;
  }
};
