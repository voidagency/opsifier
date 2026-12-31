import type { WatchSource, WatchSurveyTarget } from "@opsifier/contract";
import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { findAction } from "../actions/repo";
import type { WorkContext } from "../nodes/work";
import { enqueueWatchCheck } from "../service-tabs/box-dependencies/service";
import { enqueueScan } from "../service-tabs/vulnerabilities/service";
import { reachesServer } from "../services/reach";
import type { ServiceRecord } from "../services/repo";
import type { ServiceTarget } from "../services/service";
import { findResultByAction, type ResultRow } from "./repo";

/** What a survey does with one service of this server: its image scanned, or its packages checked. */

const FINISHED = new Set(["succeeded", "failed", "cancelled", "uncertain"]);
export const isOver = ({ status }: Pick<ActionRow, "status">): boolean => FINISHED.has(status);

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
    signal.throwIfAborted();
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
    if (now !== undefined && isOver(now)) {
      settle(now);
    }
  });
}

function enqueueTarget(
  deps: AppDeps,
  target: ServiceTarget,
  source: WatchSource,
): Promise<ActionRow> | ActionRow {
  return source === "image" ? enqueueScan(deps, target, undefined) : enqueueWatchCheck(deps, target);
}

/** What came of it, with what was found when it is done. */
export interface Looked extends Pick<WatchSurveyTarget, "source" | "status" | "reason" | "actionId"> {
  result: ResultRow | null;
}

/** Has one service looked at, and waits for the end of it. */
export async function lookAt(
  deps: AppDeps,
  ctx: WorkContext,
  target: ServiceTarget,
  planned: PlannedTarget,
): Promise<Looked> {
  const { source } = planned;
  const say = (line: string) => ctx.log(`${target.serviceName}: ${line}`);
  const skipped = (reason: string): Looked => {
    say(`left out. ${reason}`);
    return { source, status: "skipped", reason, actionId: null, result: null };
  };
  if (planned.skip !== null) {
    return skipped(planned.skip);
  }
  let action: ActionRow;
  try {
    action = await enqueueTarget(deps, target, source);
  } catch (error) {
    return skipped(error instanceof Error ? error.message : String(error));
  }
  say(`${source === "image" ? "scanning its image" : "checking its packages"} (Action ${action.id}).`);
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
  const failed = (reason: string): Looked => {
    say(reason);
    return { source, status: "failed", reason, actionId: finished.id, result: null };
  };
  if (finished.status !== "succeeded") {
    return failed(finished.error ?? `It ended ${finished.status}.`);
  }
  const result = findResultByAction(deps.db, finished.id);
  if (result === undefined) {
    return failed("What it found could not be written down.");
  }
  say(
    `${result.total} found, ${result.newCount} new, ${result.fixedCount} fixed, ${result.unchangedCount} unchanged${
      result.partial ? " (partial)" : ""
    }. Fingerprint ${result.fingerprint.slice(0, 16)}.`,
  );
  return { source, status: "done", reason: null, actionId: finished.id, result };
}
