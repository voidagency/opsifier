import type {
  BoxDependencies,
  DependencyProject,
  DependencyUpdateResult,
  updateBoxDependenciesRequest,
} from "@opsifier/contract";
import type { z } from "zod";
import type { ActionContext, ActionRow, ActionRun } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { FakeDriver } from "../../../core/docker";
import { badRequest, conflict } from "../../../core/errors";
import { holdToRequester, requireHostAccessNow } from "../../access/guard";
import type { Access } from "../../access/rules";
import { boxUnavailable, requireRunningBox } from "../../box/availability";
import { requireBox } from "../../box/service";
import { matches } from "../../dependency-watch/audit";
import { assertScanCapacity } from "../../security-watch/capacity";
import { reachesServer } from "../../services/reach";
import type { ServiceTarget } from "../../services/service";
import { checkWorkspace } from "./check";
import { coreSet } from "./composer";
import { findProjects, isManaged } from "./projects";
import { findDependencyRecords, saveDependencyRecords } from "./repo";
import { projectShell } from "./shell";
import { type PlannedUpdate, updatePackages } from "./update";
import { isNewer, widened } from "./versions";

export const CHECK_ACTION_TYPE = "box.dependencies-check";
export const UPDATE_ACTION_TYPE = "box.dependencies-update";

export async function readDependencies(deps: AppDeps, target: ServiceTarget): Promise<BoxDependencies> {
  const record = requireBox(deps, target);
  return {
    unavailable: await boxUnavailable(deps, target, record),
    ...findDependencyRecords(deps.db, target),
  };
}

async function runCheck(deps: AppDeps, target: ServiceTarget, ctx: ActionContext): Promise<void> {
  const found = await checkWorkspace(deps, target, ctx);
  saveDependencyRecords(deps.db, target, {
    report: {
      ...found,
      actionId: ctx.id,
      checkedAt: new Date(deps.now()).toISOString(),
      simulated: deps.docker instanceof FakeDriver,
    },
  });
}

/** Queues a check of every project in the workspace. Asked for twice before it starts, it runs once. */
export async function enqueueCheck(
  deps: AppDeps,
  target: ServiceTarget,
  access: Access,
  actorEmail: string | undefined,
): Promise<ActionRow> {
  const record = requireBox(deps, target);
  await requireHostAccessNow(deps, access, target, record);
  await requireRunningBox(deps, target, record);
  const assertStillAllowed = holdToRequester(deps, access, target);
  const run: ActionRun = async (ctx) => {
    await assertStillAllowed();
    assertScanCapacity(deps);
    await runCheck(deps, target, ctx);
  };
  return deps.actions.enqueue({
    type: CHECK_ACTION_TYPE,
    title: `Check the dependencies of ${target.projectName}/${target.serviceName}`,
    ...target,
    actorEmail,
    run,
    join: () => run,
  });
}

/**
 * The same check, queued by the panel itself for the security watch, with nobody behind it. A box
 * that reaches the server is left to a person who may reach it.
 */
export async function enqueueWatchCheck(deps: AppDeps, target: ServiceTarget): Promise<ActionRow> {
  const record = requireBox(deps, target);
  if (reachesServer(record)) {
    throw conflict(
      "box_reaches_server",
      "This box reaches the server: only a person who may reach it checks it.",
    );
  }
  await requireRunningBox(deps, target, record);
  const run: ActionRun = (ctx) => {
    assertScanCapacity(deps);
    return runCheck(deps, target, ctx);
  };
  return deps.actions.enqueue({
    type: CHECK_ACTION_TYPE,
    title: `Check the dependencies of ${target.projectName}/${target.serviceName}`,
    ...target,
    run,
    join: () => run,
  });
}

type ParsedRequest = z.output<typeof updateBoxDependenciesRequest>;

/** What was asked for, in the versions the last check reported: those are the ones the person was shown. */
export function planUpdates(
  project: DependencyProject,
  { manager, packages }: ParsedRequest,
): PlannedUpdate[] {
  return packages.map(({ name, to, version }, index) => {
    const found = project.packages.find((candidate) => candidate.name === name);
    if (to === "exact" && found && version) {
      if (!found.constraint || matches(manager, found.constraint, version) !== true)
        throw badRequest(
          "version_out_of_range",
          `${name} ${version} is not allowed by ${found.constraint ?? "an unknown indirect constraint"}.`,
        );
      if (!isNewer(version, found.current))
        throw badRequest("not_newer", `Choose a release newer than ${found.current}.`);
      return {
        name,
        current: found.current,
        wanted: version,
        range: null,
        development: found.development,
        exact: true,
      };
    }
    const wanted = to === "latest" ? found?.latest : found?.compatible;
    const range = to === "latest" ? widened(found?.constraint ?? "", wanted ?? "", manager) : null;
    if (found === undefined || wanted == null || (to === "latest" && range === null)) {
      throw badRequest("no_such_update", `The last check found no such update for ${name}. Check again.`, {
        [`packages.${index}.name`]: "The last check found no such update",
      });
    }
    return { name, current: found.current, wanted, range, development: found.development };
  });
}

async function runUpdate(
  deps: AppDeps,
  target: ServiceTarget,
  { folder, manager, allowBrokenPatches }: ParsedRequest,
  plans: readonly PlannedUpdate[],
  ctx: ActionContext,
): Promise<void> {
  ctx.phase("packages-update");
  const { projects } = await findProjects(deps, target, ctx.signal);
  const project = projects.find((candidate) => isManaged(candidate, folder, manager));
  if (project === undefined) {
    throw new Error("This project is no longer in the workspace. Check again.");
  }
  const { results, stopped } = await updatePackages(plans, {
    manager: project.manager,
    shellFor: (signal) => projectShell(deps, target, project, { signal, log: ctx.log }),
    signal: ctx.signal,
    log: ctx.log,
    allowBrokenPatches,
  });
  saveDependencyRecords(deps.db, target, {
    lastUpdate: {
      actionId: ctx.id,
      finishedAt: new Date(deps.now()).toISOString(),
      folder,
      manager,
      results,
    },
  });
  for (const line of summaryOf(results)) {
    ctx.log(line);
  }
  if (stopped !== null) {
    throw stopped;
  }

  ctx.phase("packages-check");
  try {
    await runCheck(deps, target, ctx);
  } catch (error) {
    ctx.signal.throwIfAborted();
    // What was updated is updated. The report in place is simply older than that, and says when it is from.
    ctx.log(`The packages could not be checked again: ${(error as Error).message}`);
  }

  if (results.some((r) => r.review?.length))
    throw new Error("Review the new installation warnings before proceeding.");
  if (plans.some((p) => p.exact && results.some((r) => r.name === p.name && r.to !== p.wanted)))
    throw new Error("An exact version could not be installed. Check the update report.");
  const failed = results.filter(({ outcome }) => outcome === "failed");
  if (failed.length > 0 && !results.some(({ outcome }) => outcome === "updated")) {
    throw new Error(
      failed.length === 1
        ? `${failed[0]?.name} could not be updated. ${failed[0]?.reason ?? ""}`.trim()
        : "None of these packages could be updated. Each has its reason in the log.",
    );
  }
}

const WORDS: Readonly<Record<DependencyUpdateResult["outcome"], string>> = {
  updated: "updated",
  unchanged: "left as it was",
  failed: "refused",
  skipped: "not tried",
};

function summaryOf(results: readonly DependencyUpdateResult[]): string[] {
  return [
    "Result:",
    ...results.map(({ name, from, to, outcome, brokenPatches }) =>
      outcome === "updated"
        ? `  ${name} ${from} → ${to}${brokenPatches.length > 0 ? `, without ${brokenPatches.join(", ")}` : ""}`
        : `  ${name} ${WORDS[outcome]}, at ${to}`,
    ),
  ];
}

const projectNameOf = (names: readonly string[]): string =>
  names.length === 1 ? (names[0] ?? "") : `${names.length} packages`;

/** Only the Drupal core group can move together under a single core advisory. */
export function coversUpdates(
  project: Pick<DependencyProject, "advisories">,
  request: ParsedRequest,
  advisory: string,
) {
  const affected = new Set(project.advisories.filter((a) => a.id === advisory).map((a) => a.packageName));
  return (
    request.packages.length > 0 &&
    request.packages.every(
      (p) =>
        affected.has(p.name) ||
        (request.manager === "composer" && affected.has("drupal/core") && coreSet.has(p.name)),
    )
  );
}

/** The scenario has its own approval and may only install named fixes in an isolated box. */
export async function scenarioUpdate(
  deps: AppDeps,
  target: ServiceTarget,
  request: ParsedRequest,
  advisory: string,
  verify: () => Promise<void>,
) {
  const record = requireBox(deps, target);
  if (reachesServer(record) || request.allowBrokenPatches || request.packages.some((p) => p.to !== "exact"))
    throw new Error("This update cannot run unattended.");
  await requireRunningBox(deps, target, record);
  const report = findDependencyRecords(deps.db, target).report;
  const project = report?.projects.find((p) => p.folder === request.folder && p.manager === request.manager);
  if (
    !project ||
    project.problem ||
    project.advisoriesProblem !== null ||
    project.omitted ||
    !coversUpdates(project, request, advisory)
  )
    throw new Error("The advisory does not match the last complete check.");
  const plans = planUpdates(project, request);
  return deps.actions.enqueue({
    type: UPDATE_ACTION_TYPE,
    title: `Apply approved fixes in ${target.projectName}/${target.serviceName}`,
    ...target,
    run: async (ctx) => {
      assertScanCapacity(deps);
      if (reachesServer(requireBox(deps, target))) throw new Error("This box reaches the host.");
      await verify();
      await runUpdate(deps, target, request, plans, ctx);
      const followUp = findDependencyRecords(deps.db, target).report;
      const after = followUp?.projects.find(
        (p) => p.folder === request.folder && p.manager === request.manager,
      );
      if (
        followUp?.actionId !== ctx.id ||
        !after ||
        after.problem ||
        after.omitted ||
        after.advisoriesProblem !== null ||
        after.advisories.some((a) => a.id === advisory)
      )
        throw new Error("The follow-up audit did not establish that the vulnerability was fixed.");
    },
  });
}

/** Queues the update of the chosen packages, each on its own, and a new check after them. */
export async function enqueueUpdate(
  deps: AppDeps,
  target: ServiceTarget,
  request: ParsedRequest,
  access: Access,
  actorEmail: string | undefined,
): Promise<ActionRow> {
  const record = requireBox(deps, target);
  await requireHostAccessNow(deps, access, target, record);
  await requireRunningBox(deps, target, record);
  const { report } = findDependencyRecords(deps.db, target);
  const project = report?.projects.find(
    ({ folder, manager }) => folder === request.folder && manager === request.manager,
  );
  if (project === undefined) {
    throw conflict("dependencies_not_checked", "Check this project's dependencies first.");
  }
  const plans = planUpdates(project, request);
  const assertStillAllowed = holdToRequester(deps, access, target);
  return deps.actions.enqueue({
    type: UPDATE_ACTION_TYPE,
    title: `Update ${projectNameOf(plans.map(({ name }) => name))} in ${target.projectName}/${target.serviceName}`,
    ...target,
    actorEmail,
    run: async (ctx) => {
      await assertStillAllowed();
      await runUpdate(deps, target, request, plans, ctx);
    },
  });
}
