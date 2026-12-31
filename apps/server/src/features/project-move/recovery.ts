import { moveActionType } from "@opsifier/contract";
import { type ActionContext, runAs } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { nodesOf } from "../nodes/manager";
import { findNode } from "../nodes/repo";
import {
  findMove,
  isOnItsWay,
  isUnderWay,
  listOpenMoves,
  type MoveRow,
  type ServerId,
  staysThere,
  subjectOf,
  updateMove,
} from "./repo";
import { finishMove, goBack } from "./run";

/** How long after one that did not get to its end the next attempt is made, and at most. */
const RETRY_MS = 60_000;
const LONGEST_RETRY_MS = 6 * 60 * 60_000;
/** The same while something is stopped for it, and nobody can change the project meanwhile. */
const LONGEST_STOPPED_MS = 5 * 60_000;

/** Whether a server can be asked to do its part. One that was removed has none any more. */
function isReady(deps: AppDeps, server: ServerId): boolean {
  const node = server === null ? undefined : findNode(deps.db, server);
  return (
    node === undefined ||
    (nodesOf(deps).find(node.id)?.connectedNow === true && node.version === deps.config.version)
  );
}

/** Whether something of what is left to do can be done now. */
function canGoOn(deps: AppDeps, move: MoveRow): boolean {
  const { step, fromNode, toNode, users } = move;
  switch (step) {
    case "discard":
      // Those that call what moved don't wait for the copies to go, except where the copies are.
      return isReady(deps, toNode) || users.some(({ server }) => server !== toNode && isReady(deps, server));
    case "restart":
      return users.length === 0 || users.some(({ server }) => isReady(deps, server));
    case "clear":
      return (
        isReady(deps, fromNode) &&
        isReady(deps, toNode) &&
        (users.length === 0 || users.some(({ server }) => isReady(deps, server)))
      );
    default:
      // What has arrived on the other one stays there when the first is not this panel's any more.
      return isReady(deps, staysThere(deps.db, move) ? toNode : fromNode);
  }
}

async function goOn(deps: AppDeps, id: string, ctx: ActionContext): Promise<void> {
  const move = findMove(deps.db, id);
  if (move === undefined || move.finishedAt !== null) {
    ctx.log("There is nothing left to do.");
  } else if (move.step === "clear") {
    await finishMove(deps, move, ctx);
  } else {
    ctx.log(await goBack(deps, move, ctx));
    if (findMove(deps.db, id)?.finishedAt == null) {
      throw new Error("Not everything could be done yet. It is tried again later.");
    }
  }
}

/**
 * Sees every move to an end. One that was cut short, by a panel that stopped or a link that went, is
 * undone; one whose services had changed servers already is finished. Each as soon as the servers it
 * needs can be asked.
 */
export class MoveRecovery {
  private timer: NodeJS.Timeout | undefined;
  private attempts = 0;
  /** Actions that were at work on a move when a server came back: they may have needed it just before. */
  private readonly overtaken = new Set<string>();
  private readonly stops: Array<() => void> = [];

  constructor(private readonly deps: AppDeps) {}

  boot(): void {
    this.stops.push(
      nodesOf(this.deps).onConnected(() => this.look(true)),
      // Nobody waits any more for a node that was removed.
      this.deps.actions.onAnnounced(({ type }) => {
        if (type === "node.remove") {
          this.look(true);
        }
      }),
      this.deps.actions.onFinished(({ id, type, node }) => {
        if (type === moveActionType && node === null) {
          this.later(id);
        }
      }),
    );
    this.look();
  }

  shutdown(): void {
    clearTimeout(this.timer);
    for (const stop of this.stops) {
      stop();
    }
  }

  /**
   * Takes up what can be taken up now. When that is because a server `came` back, or went for good, what is
   * under way is looked at again as soon as it ends.
   */
  look(came = false): void {
    try {
      for (const move of listOpenMoves(this.deps.db)) {
        if (isUnderWay(this.deps.db, move)) {
          if (came && move.actionId !== null) {
            this.overtaken.add(move.actionId);
          }
        } else if (canGoOn(this.deps, move)) {
          this.takeUp(move);
        }
      }
    } catch (error) {
      // Shutting down, or the panel is about to update itself: the next start looks again.
      this.deps.logger.warn({ err: error }, "Could not take up a move that was cut short");
    }
  }

  /** The panel's own work, whoever's Action ended just before: one that began has to come to its end. */
  private takeUp(move: MoveRow): void {
    const { id, projectName, service, step } = move;
    const what = subjectOf(projectName, service);
    const goesOn = step === "clear" || staysThere(this.deps.db, move);
    const { id: actionId } = runAs({ origin: "system" }, () =>
      this.deps.actions.enqueue({
        type: moveActionType,
        title: goesOn ? `Finish moving ${what}` : `Undo the move of ${what}`,
        projectName,
        run: (ctx) => goOn(this.deps, id, ctx),
      }),
    );
    updateMove(this.deps.db, id, { actionId }, new Date(this.deps.now()));
  }

  /** Something may be left of the one that just ended. */
  private later(actionId: string): void {
    const wasOvertaken = this.overtaken.delete(actionId);
    const open = listOpenMoves(this.deps.db);
    if (open.length === 0) {
      this.attempts = 0;
      return;
    }
    const longest = open.some(isOnItsWay) ? LONGEST_STOPPED_MS : LONGEST_RETRY_MS;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.look(), Math.min(RETRY_MS * 2 ** this.attempts, longest));
    this.timer.unref();
    this.attempts += 1;
    if (wasOvertaken) {
      this.look();
    }
  }
}
