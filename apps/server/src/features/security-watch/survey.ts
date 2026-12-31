import type { VulnerabilityCounts, WatchSource, WatchSurveyTarget } from "@opsifier/contract";
import type { ActionContext, ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { Lane } from "../../core/lane";
import { findAction } from "../actions/repo";
import { auditBranch, sources } from "../dependency-watch/service";
import { listNodeServices } from "../nodes/directory";
import { listNodeRows, type NodeRow } from "../nodes/repo";
import { listServiceRecords } from "../services/repo";
import { requireProject } from "../services/service";
import { memoryRefusal } from "./capacity";
import { announceUnread } from "./events";
import { watchId } from "./keys";
import { awayBecause, lookThere, NeverEnded, notWatched, restingBecause, roomOn } from "./link";
import { isOver, lookAt, plannedTargets } from "./look";
import {
  findSurveyById,
  insertSurvey,
  linkResultToSurvey,
  readWatchedNodes,
  resultsOfSurvey,
  runningSurveys,
  type SurveyRow,
  updateSurvey,
} from "./repo";

export const SURVEY_ACTION_TYPE = "security.survey";
/** Maximum time to wait for memory before a target. */
export const ROOM_WAIT_MS = 30 * 60_000;
const PANEL_STOPPED = "The panel stopped during the survey.";
const ROOM_POLL_MS = 30_000;

const ZERO: VulnerabilityCounts = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };

/** One survey at a time for a panel: each scans images one after the other, which is heavy enough. */
const lanes = new WeakMap<AppDeps, Lane>();
const laneOf = (deps: AppDeps): Lane => {
  let lane = lanes.get(deps);
  if (lane === undefined) {
    lane = new Lane();
    lanes.set(deps, lane);
  }
  return lane;
};

/** One thing a survey looks at: a service of this server, one of a node, or a tracked branch. */
interface Item {
  serviceName: string;
  source: WatchSource;
  /** Why it is left out, decided before anything runs. */
  skip: string | null;
  /** The node the service runs on. */
  node?: NodeRow;
  branchId?: string;
}

/** The services of this server first, then those of each node, then the tracked branches. */
function planOf(deps: AppDeps, project: string): Item[] {
  const nodes = listNodeRows(deps.db);
  const watched = readWatchedNodes(deps.db);
  const elsewhere = listNodeServices(deps.db, { project });
  return [
    ...plannedTargets(listServiceRecords(deps.db, project)),
    ...nodes.flatMap((node) =>
      elsewhere
        .filter(({ nodeId }) => nodeId === node.id)
        .map(({ name, summary }): Item => {
          const source = summary.type === "box" ? "dependencies" : "image";
          return { serviceName: name, source, skip: node.id in watched ? null : notWatched(node), node };
        }),
    ),
    ...sources(deps, project).map(
      (branch): Item => ({
        branchId: branch.id,
        serviceName: `${branch.spec.repository}@${branch.spec.branch}`,
        source: "dependencies",
        skip: null,
      }),
    ),
  ];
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

/** Why this survey should wait before it looks at anything on a server. A node that is away is not full. */
async function refusalOf(
  deps: AppDeps,
  node: NodeRow | undefined,
  signal: AbortSignal,
): Promise<string | null> {
  if (node === undefined) {
    return memoryRefusal(deps);
  }
  if (awayBecause(deps, node) !== null) {
    return null;
  }
  try {
    return await roomOn(deps, node, signal);
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

/** Resolves to null once there is room on that server, or to why the survey gave up waiting for it. */
async function waitForRoom(
  deps: AppDeps,
  ctx: ActionContext,
  node: NodeRow | undefined,
  patient: boolean,
  waiting: (reason: string | null) => void,
): Promise<string | null> {
  const until = deps.now() + ROOM_WAIT_MS;
  let said = false;
  const over = () => {
    if (said) {
      waiting(null);
      ctx.phase("survey");
    }
  };
  for (;;) {
    ctx.signal.throwIfAborted();
    const refusal = await refusalOf(deps, node, ctx.signal);
    if (refusal === null) {
      over();
      return null;
    }
    if (!patient) {
      return refusal;
    }
    if (deps.now() >= until) {
      over();
      return `${refusal} The survey waited ${ROOM_WAIT_MS / 60_000} minutes and gave up.`;
    }
    if (!said) {
      ctx.phase("survey-room");
      ctx.log(`${refusal} The survey waits until it eases.`);
      said = true;
    }
    // Said on the survey too, so that whoever waits for it sees why.
    waiting(refusal);
    await sleep(ROOM_POLL_MS, ctx.signal);
  }
}

interface Found {
  counts: VulnerabilityCounts;
  new: number;
  fixed: number;
}

/** What came of one item, and what it found when nothing of it is written down on this server. */
interface Seen {
  target: WatchSurveyTarget;
  found?: Found;
  /** Why nothing more is to be asked of its server. */
  gaveUp?: string;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function lookAtItem(deps: AppDeps, ctx: ActionContext, survey: SurveyRow, item: Item): Promise<Seen> {
  const { serviceName, source, skip, node, branchId } = item;
  const base = { serviceName, source, ...(node === undefined ? {} : { node: node.name }) };
  const failed = (error: unknown, actionId: string | null): Seen => {
    ctx.signal.throwIfAborted();
    const reason = messageOf(error);
    ctx.log(`${serviceName}: ${reason}`);
    return { target: { ...base, status: "failed", reason, actionId, resultId: null } };
  };
  if (branchId !== undefined) {
    try {
      const { id, findings, added, fixed } = await auditBranch(deps, survey.projectName, branchId, ctx);
      const counts = { ...ZERO };
      for (const { severity } of findings) {
        counts[severity] += 1;
      }
      return {
        target: { ...base, status: "done", reason: null, actionId: ctx.id, resultId: id },
        found: { counts, new: added.length, fixed: fixed.length },
      };
    } catch (error) {
      return failed(error, ctx.id);
    }
  }
  const target = { projectName: survey.projectName, serviceName };
  if (node !== undefined) {
    if (skip !== null) {
      return { target: { ...base, status: "skipped", reason: skip, actionId: null, resultId: null } };
    }
    try {
      // Somebody who asks for it may have put that server right since.
      const resting = survey.trigger === "manual" ? null : restingBecause(deps, node);
      const away = awayBecause(deps, node) ?? resting;
      if (away !== null) {
        throw new Error(away);
      }
      const { result, ...looked } = await lookThere(deps, node, target, ctx);
      return {
        target: { ...base, ...looked, resultId: result?.id ?? null },
        ...(result === null ? {} : { found: result }),
      };
    } catch (error) {
      return { ...failed(error, null), ...(error instanceof NeverEnded ? { gaveUp: error.message } : {}) };
    }
  }
  const { result, ...looked } = await lookAt(deps, ctx, target, item);
  if (result !== null) {
    linkResultToSurvey(deps.db, result.id, survey.id);
  }
  return { target: { ...base, ...looked, resultId: result?.id ?? null } };
}

/**
 * What a survey that nobody watches could not look at, for a reason of the server's: no scan failed there, so
 * nothing else says it.
 */
function tellUnread(deps: AppDeps, survey: SurveyRow, targets: readonly WatchSurveyTarget[]): void {
  if (survey.trigger === "manual") {
    return;
  }
  for (const { serviceName, reason } of targets) {
    announceUnread(deps, { projectName: survey.projectName, serviceName }, survey.windowDay, reason ?? "");
  }
}

async function runSurvey(
  deps: AppDeps,
  surveyId: string,
  patient: boolean,
  ctx: ActionContext,
): Promise<void> {
  await laneOf(deps).run(
    ctx.signal,
    () => ctx.log("Another survey is under way: this one waits for it to end."),
    async () => {
      const survey = findSurveyById(deps.db, surveyId);
      if (survey === undefined) {
        throw new Error("This survey is no longer known.");
      }
      const targets: WatchSurveyTarget[] = [];
      /** Those of them that nothing was found out about because of their server. */
      const unread: WatchSurveyTarget[] = [];
      /** What was found in branches and on nodes, which have it written down elsewhere. */
      const elsewhere: Found[] = [];
      /** The servers that had no room in time, by the id of the node, and what they were full of. */
      const full = new Map<string | null, string>();
      const totals = () => {
        const counts = { ...ZERO };
        let newCount = 0;
        let fixedCount = 0;
        const here = resultsOfSurvey(deps.db, surveyId).map((row) => ({
          counts: row.counts,
          new: row.newCount,
          fixed: row.fixedCount,
        }));
        for (const found of [...here, ...elsewhere]) {
          for (const severity of Object.keys(counts) as (keyof VulnerabilityCounts)[]) {
            counts[severity] += found.counts[severity];
          }
          newCount += found.new;
          fixedCount += found.fixed;
        }
        return { counts, newCount, fixedCount };
      };
      try {
        ctx.phase("survey");
        requireProject(deps, survey.projectName);
        const planned = planOf(deps, survey.projectName);
        ctx.log(
          planned.length === 0
            ? `${survey.projectName} has no service to look at.`
            : `${planned.length} ${planned.length === 1 ? "target" : "targets"} to look at, one after the other.`,
        );
        for (const item of planned) {
          ctx.signal.throwIfAborted();
          const server = item.node?.id ?? null;
          if (item.skip === null && !full.has(server)) {
            const gaveUp = await waitForRoom(deps, ctx, item.node, patient, (reason) =>
              updateSurvey(deps.db, surveyId, { reason }),
            );
            if (gaveUp !== null) {
              ctx.log(gaveUp);
              full.set(server, gaveUp);
            }
          }
          const reason = full.get(server);
          if (reason !== undefined) {
            const { serviceName, source, node, skip } = item;
            const on = node === undefined ? {} : { node: node.name };
            const left = {
              status: "skipped" as const,
              reason: skip ?? reason,
              actionId: null,
              resultId: null,
            };
            const target = { serviceName, source, ...on, ...left };
            targets.push(target);
            if (skip === null) {
              unread.push(target);
            }
          } else {
            const { target, found, gaveUp } = await lookAtItem(deps, ctx, survey, item);
            targets.push(target);
            if (found !== undefined) {
              elsewhere.push(found);
            }
            if (gaveUp !== undefined) {
              full.set(server, gaveUp);
            }
            if (item.node !== undefined && target.status === "failed" && target.actionId === null) {
              unread.push(target);
            }
          }
          updateSurvey(deps.db, surveyId, { targets });
        }
      } catch (error) {
        // A panel that stops ends its Actions as failed, not cancelled: nobody asked for it to stop.
        const stopped = ctx.signal.aborted && deps.actions.isStopping();
        const cancelled = ctx.signal.aborted && !stopped;
        updateSurvey(deps.db, surveyId, {
          status: cancelled ? "cancelled" : "failed",
          reason: stopped ? PANEL_STOPPED : cancelled ? "Cancelled." : messageOf(error),
          targets,
          ...totals(),
          finishedAt: new Date(deps.now()),
        });
        throw error;
      }
      tellUnread(deps, survey, unread);
      const summary = totals();
      const failed = targets.filter((item) => item.status === "failed").map((item) => item.serviceName);
      const wrong = [
        ...full.values(),
        ...(failed.length === 0
          ? []
          : [`${failed.join(", ")}: ${failed.length === 1 ? "it" : "they"} could not be looked at.`]),
      ];
      updateSurvey(deps.db, surveyId, {
        status: wrong.length === 0 ? "done" : "failed",
        reason: wrong.length === 0 ? null : wrong.join(" "),
        targets,
        ...summary,
        finishedAt: new Date(deps.now()),
      });
      ctx.log(
        `Survey done: ${summary.newCount} new, ${summary.fixedCount} fixed, ${targets.filter((item) => item.status === "done").length} of ${targets.length} looked at.`,
      );
      if (wrong.length > 0) {
        throw new Error(full.size > 0 ? wrong.join(" ") : `${failed.join(", ")} could not be looked at.`);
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
  options: {
    actorEmail?: string;
    windowDay?: string | null;
    /** False to leave out at once what is on a server that is full now, for want of time to wait. */
    patient?: boolean;
  } = {},
): StartedSurvey {
  requireProject(deps, project);
  const already = runningSurveys(deps.db).find((row) => row.projectName === project);
  const alreadyAction = already?.actionId == null ? undefined : findAction(deps.db, already.actionId);
  if (already !== undefined && alreadyAction !== undefined && !isOver(alreadyAction)) {
    return { survey: already, action: alreadyAction };
  }
  const id = watchId();
  const action = deps.actions.enqueue({
    type: SURVEY_ACTION_TYPE,
    title: `Survey ${project} for known vulnerabilities`,
    projectName: project,
    actorEmail: options.actorEmail,
    run: (ctx) => runSurvey(deps, id, options.patient !== false, ctx),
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
 * Cancellation in the engine queue or while waiting for the lane never reaches the survey body.
 * Only settle a still-running survey. At boot and before scheduling, also catch missed completions.
 */
export function settleInterruptedSurveys(deps: AppDeps, finished?: ActionRow): void {
  for (const survey of runningSurveys(deps.db)) {
    if (finished && survey.actionId !== finished.id) {
      continue;
    }
    const action = finished ?? (survey.actionId === null ? undefined : findAction(deps.db, survey.actionId));
    if (action && !isOver(action)) {
      continue;
    }
    const cancelled = action?.status === "cancelled";
    const reason =
      !finished || deps.actions.isStopping()
        ? PANEL_STOPPED
        : (action?.error ?? "The Action ended without recording the survey outcome.");
    updateSurvey(deps.db, survey.id, {
      status: cancelled ? "cancelled" : "failed",
      reason: cancelled ? "Cancelled." : reason,
      finishedAt: action?.finishedAt ?? new Date(deps.now()),
    });
  }
}
