import type { VulnerabilityCounts, WatchSource, WatchSurveyTarget } from "@opsifier/contract";
import type { ActionContext, ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { Lane } from "../../core/lane";
import { findAction } from "../actions/repo";
import { capacityGateState } from "../project-expiry/capacity";
import { enqueueWatchCheck } from "../service-tabs/box-dependencies/service";
import { enqueueScan } from "../service-tabs/vulnerabilities/service";
import { reachesServer } from "../services/reach";
import { listServiceRecords, type ServiceRecord } from "../services/repo";
import { requireProject, type ServiceTarget } from "../services/service";
import { watchId } from "./keys";
import {
  findResultByAction,
  findSurveyById,
  insertSurvey,
  linkResultToSurvey,
  resultsOfSurvey,
  runningSurveys,
  type SurveyRow,
  updateSurvey,
} from "./repo";

export const SURVEY_ACTION_TYPE = "security.survey";
/** A survey somebody asked for waits this long for the server's memory to ease, then gives up. */
export const ROOM_WAIT_MS = 30 * 60_000;
const PANEL_STOPPED = "The panel stopped during the survey.";
const ROOM_POLL_MS = 30_000;

const FINISHED = new Set(["succeeded", "failed", "cancelled", "uncertain"]);
const ZERO: VulnerabilityCounts = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };

/** One survey at a time on a server: each scans images one after the other, which is heavy enough. */
const lanes = new WeakMap<AppDeps, Lane>();
const laneOf = (deps: AppDeps): Lane => {
  let lane = lanes.get(deps);
  if (lane === undefined) {
    lane = new Lane();
    lanes.set(deps, lane);
  }
  return lane;
};

/**
 * Why heavy work should wait now: the server's memory at or above the capacity limit. A figure that
 * nobody could read holds nothing back.
 */
export function memoryRefusal(deps: AppDeps): string | null {
  const { settings, readings } = capacityGateState(deps);
  const percent = readings.memoryPercent;
  if (percent === null || percent < settings.memoryPercent) {
    return null;
  }
  return `The server's memory is at ${Math.round(percent)}% (limit ${settings.memoryPercent}%).`;
}

export interface PlannedTarget {
  serviceName: string;
  source: WatchSource;
  /** Why it is left out, decided before anything runs. */
  skip: string | null;
}

/**
 * What a survey looks at: the image of each app and database, and the packages of each box linked to
 * its repository. A box that reaches the server is left to a person who may reach it.
 */
export function plannedTargets(records: readonly ServiceRecord[]): PlannedTarget[] {
  return [...records]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((record): PlannedTarget => {
      const { compose, box } = record.spec;
      if (compose !== null) {
        return { serviceName: record.name, source: "image", skip: "A Compose stack runs several images." };
      }
      if (box !== null) {
        if (box.repository === null || box.repository === undefined) {
          return {
            serviceName: record.name,
            source: "dependencies",
            skip: "This box is not linked to a repository.",
          };
        }
        if (reachesServer(record)) {
          return {
            serviceName: record.name,
            source: "dependencies",
            skip: "This box reaches the server: only a person who may reach it checks it.",
          };
        }
        return { serviceName: record.name, source: "dependencies", skip: null };
      }
      return { serviceName: record.name, source: "image", skip: null };
    });
}

/** Resolves once the Action is over, however it ended. */
function waitForAction(deps: AppDeps, id: string, signal: AbortSignal): Promise<ActionRow> {
  return new Promise((resolve, reject) => {
    const settle = (row: ActionRow) => {
      unsubscribe();
      signal.removeEventListener("abort", abort);
      resolve(row);
    };
    const unsubscribe = deps.actions.onFinished((row) => {
      if (row.id === id) {
        settle(row);
      }
    });
    const abort = () => {
      unsubscribe();
      reject(signal.reason ?? new Error("Cancelled."));
    };
    signal.addEventListener("abort", abort, { once: true });
    const now = findAction(deps.db, id);
    if (now !== undefined && FINISHED.has(now.status)) {
      settle(now);
    }
  });
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Cancelled."));
    };
    signal.addEventListener("abort", stop, { once: true });
  });

async function waitForRoom(
  deps: AppDeps,
  ctx: ActionContext,
  waiting: (reason: string | null) => void,
): Promise<void> {
  const until = deps.now() + ROOM_WAIT_MS;
  let said = false;
  for (;;) {
    const refusal = memoryRefusal(deps);
    if (refusal === null) {
      if (said) {
        waiting(null);
      }
      return;
    }
    if (deps.now() >= until) {
      throw new Error(`${refusal} The survey waited ${ROOM_WAIT_MS / 60_000} minutes and gave up.`);
    }
    if (!said) {
      ctx.log(`${refusal} The survey waits until it eases.`);
      said = true;
    }
    // Said on the survey too, so that whoever waits for it sees why.
    waiting(refusal);
    await sleep(ROOM_POLL_MS, ctx.signal);
  }
}

function enqueueTarget(
  deps: AppDeps,
  target: ServiceTarget,
  source: WatchSource,
): Promise<ActionRow> | ActionRow {
  return source === "image" ? enqueueScan(deps, target, undefined) : enqueueWatchCheck(deps, target);
}

async function surveyTarget(
  deps: AppDeps,
  ctx: ActionContext,
  survey: SurveyRow,
  planned: PlannedTarget,
): Promise<WatchSurveyTarget> {
  const base = { serviceName: planned.serviceName, source: planned.source, actionId: null, resultId: null };
  if (planned.skip !== null) {
    ctx.log(`${planned.serviceName}: left out. ${planned.skip}`);
    return { ...base, status: "skipped", reason: planned.skip };
  }
  const target = { projectName: survey.projectName, serviceName: planned.serviceName };
  let action: ActionRow;
  try {
    action = await enqueueTarget(deps, target, planned.source);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.log(`${planned.serviceName}: left out. ${reason}`);
    return { ...base, status: "skipped", reason };
  }
  ctx.log(
    `${planned.serviceName}: ${planned.source === "image" ? "scanning its image" : "checking its packages"} (Action ${action.id}).`,
  );
  let finished: ActionRow;
  try {
    finished = await waitForAction(deps, action.id, ctx.signal);
  } catch (error) {
    try {
      deps.actions.cancel(action.id);
    } catch {
      // Over already: nothing to stop.
    }
    throw error;
  }
  if (finished.status !== "succeeded") {
    const reason = finished.error ?? `It ended ${finished.status}.`;
    ctx.log(`${planned.serviceName}: ${reason}`);
    return { ...base, actionId: finished.id, status: "failed", reason };
  }
  const result = findResultByAction(deps.db, finished.id);
  if (result === undefined) {
    const reason = "What it found could not be written down.";
    ctx.log(`${planned.serviceName}: ${reason}`);
    return { ...base, actionId: finished.id, status: "failed", reason };
  }
  linkResultToSurvey(deps.db, result.id, survey.id);
  ctx.log(
    `${planned.serviceName}: ${result.total} found, ${result.newCount} new, ${result.fixedCount} fixed, ${result.unchangedCount} unchanged${
      result.partial ? " (partial)" : ""
    }. Fingerprint ${result.fingerprint.slice(0, 16)}.`,
  );
  return { ...base, actionId: finished.id, resultId: result.id, status: "done", reason: null };
}

async function runSurvey(deps: AppDeps, surveyId: string, ctx: ActionContext): Promise<void> {
  await laneOf(deps).run(
    ctx.signal,
    () => ctx.log("Another survey is under way: this one waits for it to end."),
    async () => {
      const survey = findSurveyById(deps.db, surveyId);
      if (survey === undefined) {
        throw new Error("This survey is no longer known.");
      }
      const targets: WatchSurveyTarget[] = [];
      const counts = { ...ZERO };
      let fresh = 0;
      let fixed = 0;
      try {
        ctx.phase("survey-room");
        if (survey.trigger === "manual") {
          await waitForRoom(deps, ctx, (reason) => updateSurvey(deps.db, surveyId, { reason }));
        }
        ctx.phase("survey");
        requireProject(deps, survey.projectName);
        const planned = plannedTargets(listServiceRecords(deps.db, survey.projectName));
        ctx.log(
          planned.length === 0
            ? `${survey.projectName} has no service to look at.`
            : `${planned.length} ${planned.length === 1 ? "service" : "services"} to look at, one after the other.`,
        );
        for (const item of planned) {
          const outcome = await surveyTarget(deps, ctx, survey, item);
          targets.push(outcome);
          updateSurvey(deps.db, surveyId, { targets });
        }
        for (const result of resultsOfSurvey(deps.db, surveyId)) {
          for (const severity of Object.keys(counts) as (keyof VulnerabilityCounts)[]) {
            counts[severity] += result.counts[severity];
          }
          fresh += result.newCount;
          fixed += result.fixedCount;
        }
      } catch (error) {
        // A panel that stops ends its Actions as failed, not cancelled: nobody asked for it to stop.
        const stopped = ctx.signal.aborted && deps.actions.isStopping();
        const cancelled = ctx.signal.aborted && !stopped;
        updateSurvey(deps.db, surveyId, {
          status: cancelled ? "cancelled" : "failed",
          reason: stopped
            ? PANEL_STOPPED
            : cancelled
              ? "Cancelled."
              : error instanceof Error
                ? error.message
                : String(error),
          targets,
          counts,
          newCount: fresh,
          fixedCount: fixed,
          finishedAt: new Date(deps.now()),
        });
        throw error;
      }
      const failed = targets.filter((item) => item.status === "failed");
      updateSurvey(deps.db, surveyId, {
        status: failed.length === 0 ? "done" : "failed",
        reason:
          failed.length === 0
            ? null
            : `${failed.map((item) => item.serviceName).join(", ")}: ${failed.length === 1 ? "it" : "they"} could not be looked at.`,
        targets,
        counts,
        newCount: fresh,
        fixedCount: fixed,
        finishedAt: new Date(deps.now()),
      });
      ctx.log(
        `Survey done: ${fresh} new, ${fixed} fixed, ${targets.filter((item) => item.status === "done").length} of ${targets.length} looked at.`,
      );
      if (failed.length > 0) {
        throw new Error(`${failed.map((item) => item.serviceName).join(", ")} could not be looked at.`);
      }
    },
  );
}

export interface StartedSurvey {
  survey: SurveyRow;
  action: ActionRow;
}

/**
 * Queues a survey of the project. One already under way or waiting for the same project does the work
 * of this one too, so asking twice never surveys twice.
 */
export function enqueueSurvey(
  deps: AppDeps,
  project: string,
  trigger: SurveyRow["trigger"],
  options: { actorEmail?: string; windowDay?: string | null } = {},
): StartedSurvey {
  requireProject(deps, project);
  const already = runningSurveys(deps.db).find((row) => row.projectName === project);
  const alreadyAction = already?.actionId == null ? undefined : findAction(deps.db, already.actionId);
  if (already !== undefined && alreadyAction !== undefined && !FINISHED.has(alreadyAction.status)) {
    return { survey: already, action: alreadyAction };
  }
  const id = watchId();
  const action = deps.actions.enqueue({
    type: SURVEY_ACTION_TYPE,
    title: `Survey ${project} for known vulnerabilities`,
    projectName: project,
    actorEmail: options.actorEmail,
    run: (ctx) => runSurvey(deps, id, ctx),
  });
  const survey = insertSurvey(deps.db, {
    id,
    projectName: project,
    trigger,
    status: "running",
    actionId: action.id,
    windowDay: options.windowDay ?? null,
    counts: { ...ZERO },
    targets: [],
    startedAt: new Date(deps.now()),
  });
  return { survey, action };
}

/**
 * Surveys left `running` by a panel that stopped: their Action ended with it, so they did too. Done at
 * boot, before anything new starts.
 */
export function settleInterruptedSurveys(deps: AppDeps): void {
  for (const survey of runningSurveys(deps.db)) {
    const action = survey.actionId === null ? undefined : findAction(deps.db, survey.actionId);
    if (action !== undefined && (action.status === "queued" || action.status === "running")) {
      continue;
    }
    updateSurvey(deps.db, survey.id, {
      status: "failed",
      reason: PANEL_STOPPED,
      finishedAt: new Date(deps.now()),
    });
  }
}
