import { EXPIRY_WARNING_HOURS, type ProjectSummary, type SetProjectExpiryRequest } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { AppError, conflict } from "../../core/errors";
import type { ExpiryRemoval, ExpiryStep } from "../../core/link/protocol";
import { forgetRestores } from "../backups/repo";
import { dropImagesOf } from "../images/settings";
import { forgetLogs } from "../monitor/logstore";
import { removeFromNodes } from "../nodes/expiry";
import { SharedRun } from "../nodes/shared-run";
import { emitEvent } from "../notifications/service";
import { environmentsIn } from "../pipeline/known";
import { isPassing } from "../projects/passing";
import type { ProjectRow } from "../projects/repo";
import { enqueueProjectDestroy, getProjectSummary } from "../projects/service";
import { switchAmong } from "../registry/copies/meanwhile";
import { listRetainedVolumes } from "../retained-volumes/repo";
import { enqueueRetainedVolumeDeletion } from "../retained-volumes/service";
import { enqueueDestroy } from "../services/lifecycle";
import { listServiceRecords } from "../services/repo";
import { requireProject } from "../services/service";
import {
  activeProjectActions,
  activeWorkOfPrograms,
  dropExpiry,
  listProjectsWithExpiry,
  markStarted,
  markWarned,
  saveBlocked,
  saveExpiry,
} from "./repo";
import { parseExpiry } from "./view";

const WARNING_MS = EXPIRY_WARNING_HOURS * 60 * 60_000;

/** Refusals that only mean "not yet": the work in the way ends by itself. */
const WAITING_CODES = new Set([
  "service_busy",
  "deployment_in_progress",
  "project_busy",
  "panel_updating",
  "panel_busy",
  "project_moving",
]);

export async function setProjectExpiry(
  deps: AppDeps,
  name: string,
  request: SetProjectExpiryRequest,
  actorEmail: string | undefined,
): Promise<ProjectSummary> {
  requireProject(deps, name);
  const expiry = parseExpiry(request, deps.now());
  saveExpiry(deps.db, name, expiry, new Date(deps.now()));
  deps.actions.record({
    type: "project.expiry",
    title: `Remove ${name} on ${expiry.expiresAt.toISOString()}${expiry.deleteVolumes ? " with its volumes" : ""}`,
    projectName: name,
    actorEmail,
  });
  return getProjectSummary(deps, name);
}

/** Makes the project stay. Whatever a removal already took is not brought back. */
export async function clearProjectExpiry(
  deps: AppDeps,
  name: string,
  actorEmail: string | undefined,
): Promise<ProjectSummary> {
  const project = requireProject(deps, name);
  if (project.expiresAt === null) {
    throw conflict("project_not_ephemeral", "This project has no expiry date.");
  }
  saveExpiry(deps.db, name, null, new Date(deps.now()));
  deps.actions.record({
    type: "project.expiry",
    title: `Keep ${name}: it no longer expires`,
    projectName: name,
    actorEmail,
  });
  return getProjectSummary(deps, name);
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));
const waitsOnly = (error: unknown) => error instanceof AppError && WAITING_CODES.has(error.code);

function announce(
  deps: AppDeps,
  project: ProjectRow,
  kind: "warning" | "started" | "blocked" | "kept",
  body: string,
) {
  // They come and go all day, for whoever asked for them. What keeps one from going is for people to hear of.
  if (isPassing(deps.db, project.name) && kind !== "blocked") {
    return;
  }
  const at = project.expiresAt?.toISOString() ?? "";
  const titles = {
    warning: `Project ${project.name} expires soon`,
    started: `Project ${project.name} has expired`,
    blocked: `Project ${project.name} could not be removed yet`,
    kept: `Project ${project.name} stays`,
  };
  emitEvent(deps, {
    // One message per project, date and kind, however many passes find it.
    id: `project-expiry:${project.name}:${at}:${kind}`,
    name: "projectExpiry",
    title: titles[kind],
    body,
  });
}

/** Which services of a project are in production, as the beginning of a sentence. Null when none is. */
function inProduction(deps: AppDeps, name: string): string | null {
  const kept = [...environmentsIn(deps, name)].flatMap(([service, environment]) =>
    environment === "production" ? [service] : [],
  );
  return kept.length === 0
    ? null
    : `${new Intl.ListFormat("en").format(kept)} ${kept.length === 1 ? "is" : "are"} in production`;
}

/**
 * No date removes a project that has something in production: it may have been given, by a program as well, before
 * anybody said so. It goes when it comes. Left in place, it would take everything away on the day when nothing there
 * is in production any more.
 */
function letStay(deps: AppDeps, project: ProjectRow, expiresAt: Date, why: string): void {
  const { name } = project;
  if (!dropExpiry(deps.db, name, expiresAt, new Date(deps.now()))) {
    return;
  }
  deps.actions.record({
    type: "project.expiry",
    title: `Keep ${name} past its date: ${why}`,
    projectName: name,
  });
  announce(
    deps,
    project,
    "kept",
    `Its date has come, but ${why}: nothing was removed, and the project has no date any more. Give it another one, or delete it yourself.`,
  );
}

/**
 * One step of a removal. Each step hands the work to the Actions that already do it, so it queues
 * behind whatever runs, is logged and refused where those Actions would be. The next pass picks up
 * where this one stopped, after a restart too.
 */
async function removeStep(deps: AppDeps, project: ProjectRow, expiresAt: Date): Promise<void> {
  const name = project.name;
  const live = inProduction(deps, name);
  if (live !== null) {
    letStay(deps, project, expiresAt, live);
    return;
  }
  if (markStarted(deps.db, name, expiresAt, new Date(deps.now()))) {
    announce(
      deps,
      project,
      "started",
      `Its date has come: the panel is removing its services, then the project${
        project.expiryDeletesVolumes ? ", and the volumes they kept" : ""
      }. Backups stay at their destination.`,
    );
  }

  const removal = {
    project: name,
    since: project.createdAt.getTime(),
    deleteVolumes: project.expiryDeletesVolumes,
    passing: isPassing(deps.db, name),
  };
  const steps = [removeHoldings(deps, removal), ...(await removeFromNodes(deps, removal))];
  const problems = steps.flatMap((step) => step.problems);
  // Nor does it build images any more. The registries keep those they were sent.
  const building = dropImagesOf(deps, name);
  const destroying = activeProjectActions(deps.db, name, ["project.destroy"]).length > 0;
  if (steps.every((step) => step.empty) && !building && !destroying) {
    try {
      enqueueProjectDestroy(deps, name, name, undefined);
    } catch (error) {
      if (!waitsOnly(error)) {
        problems.push(describe(error));
      }
    }
  }
  finishStep(deps, project, expiresAt, problems);
}

/** What a removal is made of, whoever began it. */
const REMOVING: ReadonlySet<string> = new Set(["service.destroy", "volume.delete", "project.destroy"]);

/**
 * Stops what programs do in a project. Work that a person began ends by itself and is waited for. A program could
 * begin something else each time, and stay for as long as it likes.
 */
function stopPrograms(deps: AppDeps, project: string): void {
  for (const { id, type } of activeWorkOfPrograms(deps.db, project)) {
    if (REMOVING.has(type)) {
      continue;
    }
    try {
      deps.actions.cancel(id);
    } catch {
      // Over by now, or as good as: the next pass finds nothing of it.
    }
  }
}

/**
 * Goes as far as it can now with what this server holds of a project, and says what stands in the way.
 * Services go first, then the volumes they kept.
 */
export function removeHoldings(deps: AppDeps, removal: ExpiryRemoval): ExpiryStep {
  const { project: name, since, deleteVolumes, passing } = removal;
  const problems: string[] = [];
  if (passing) {
    stopPrograms(deps, name);
  }
  const queued = activeProjectActions(deps.db, name, ["service.destroy", "volume.delete"]);
  const underWay = (type: string) =>
    new Set(queued.filter((action) => action.type === type).map((action) => action.serviceName));

  const services = listServiceRecords(deps.db, name);
  const destroying = underWay("service.destroy");
  for (const record of services) {
    if (destroying.has(record.name)) {
      continue;
    }
    try {
      enqueueDestroy(deps, { projectName: name, serviceName: record.name }, record.name, undefined);
    } catch (error) {
      if (!waitsOnly(error)) {
        problems.push(`${record.name}: ${describe(error)}`);
      }
    }
  }
  if (services.length > 0) {
    return { problems, empty: false };
  }
  if (passing) {
    // The next one takes the same name, and may be another program's.
    forgetLogs(deps.db, name);
    forgetRestores(deps.db, name);
  }

  // Only what this project kept: a project made later under the same name is not the one they were about.
  const volumes = deleteVolumes
    ? listRetainedVolumes(deps.db).filter(
        (volume) => volume.projectName === name && volume.retainedAt.getTime() >= since,
      )
    : [];
  const deleting = underWay("volume.delete");
  for (const volume of volumes) {
    if (deleting.has(volume.serviceName)) {
      continue;
    }
    if (volume.peopleOnly) {
      problems.push(
        `${volume.name} holds what ${volume.serviceName} left behind, which was in production: no date deletes it. Delete it yourself, or make the project stay.`,
      );
      continue;
    }
    try {
      enqueueRetainedVolumeDeletion(deps, volume.name, volume.name, undefined);
    } catch (error) {
      if (!waitsOnly(error)) {
        problems.push(`${volume.name}: ${describe(error)}`);
      }
    }
  }
  return { problems, empty: volumes.length === 0 && deleting.size === 0 };
}

function finishStep(deps: AppDeps, project: ProjectRow, expiresAt: Date, problems: string[]): void {
  const reason = problems.length === 0 ? null : problems.join(" ");
  if (reason !== null && project.expiryBlocked === null) {
    announce(deps, project, "blocked", `${reason} The panel tries again every minute.`);
  }
  if (reason !== project.expiryBlocked) {
    saveBlocked(deps.db, project.name, expiresAt, reason);
  }
}

const passes = new WeakMap<AppDeps, SharedRun>();

/** Goes through the ephemeral projects as they are from now on. Never twice at once, whoever asks. */
export function sweepNow(deps: AppDeps): Promise<void> {
  let run = passes.get(deps);
  if (run === undefined) {
    run = new SharedRun(() => sweepExpiries(deps));
    passes.set(deps, run);
  }
  return run.run();
}

/** One pass over every ephemeral project: warn the ones whose date is near, remove the ones past it. */
export async function sweepExpiries(deps: AppDeps): Promise<void> {
  const now = deps.now();
  for (const project of listProjectsWithExpiry(deps.db)) {
    const expiresAt = project.expiresAt;
    if (expiresAt === null) {
      continue;
    }
    try {
      if (now < expiresAt.getTime()) {
        if (
          project.expiryWarnedAt === null &&
          now >= expiresAt.getTime() - WARNING_MS &&
          // Nothing goes on that date as long as this holds. Should it end before, the warning goes out then.
          inProduction(deps, project.name) === null &&
          markWarned(deps.db, project.name, expiresAt, new Date(now))
        ) {
          announce(
            deps,
            project,
            "warning",
            `It will be removed on ${expiresAt.toISOString()} with its services${
              project.expiryDeletesVolumes ? " and their volumes" : ""
            }. Set a later date in its settings to keep it longer.`,
          );
        }
        continue;
      }
      // A copy is taking the place of its original in there. Which of them goes last is known after that.
      if (switchAmong(deps, ({ target }) => target.projectName === project.name) === undefined) {
        await removeStep(deps, project, expiresAt);
      }
    } catch (error) {
      deps.logger.warn({ err: error, project: project.name }, "Could not go on with an expired project");
    }
  }
}
