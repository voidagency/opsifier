import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { findAction } from "../actions/repo";

const FINISHED = new Set(["succeeded", "failed", "cancelled", "uncertain"]);

/** Resolves once the Action is over, however it ended. */
export function waitForAction(deps: AppDeps, id: string, signal: AbortSignal): Promise<ActionRow> {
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
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    const now = findAction(deps.db, id);
    if (now !== undefined && FINISHED.has(now.status)) {
      settle(now);
    }
  });
}

/** Has an Action end that nobody waits for any more. */
export function stop(deps: AppDeps, id: string): void {
  try {
    deps.actions.cancel(id);
  } catch {
    // Over already: nothing to stop.
  }
}

export const outcomeOf = (row: ActionRow): string =>
  row.status === "failed" ? (row.error ?? "it failed") : `it ended ${row.status}`;
