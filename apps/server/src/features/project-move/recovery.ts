import { moveActionType } from "@opsifier/contract";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { nodesOf } from "../nodes/manager";
import { findNode } from "../nodes/repo";
import { findMove, isUnderWay, listOpenMoves, type MoveRow, type ServerId, updateMove } from "./repo";
import { finishMove, goBack } from "./run";

/** How long after one that did not get to its end the next attempt is made, and at most. */
const RETRY_MS = 5 * 60_000;
const LONGEST_RETRY_MS = 6 * 60 * 60_000;

/** Whether a server can be asked to do its part. One that was removed has none any more. */
function isReady(deps: AppDeps, server: ServerId): boolean {
  const node = server === null ? undefined : findNode(deps.db, server);
  return (
    node === undefined ||
    (nodesOf(deps).find(node.id)?.connectedNow === true && node.version === deps.config.version)
  );
}

const canGoOn = (deps: AppDeps, { step, fromNode, toNode }: MoveRow): boolean =>
  step === "copy"
    ? isReady(deps, fromNode)
    : step === "discard"
      ? isReady(deps, toNode)
      : isReady(deps, fromNode) && isReady(deps, toNode);

async function goOn(deps: AppDeps, id: string, ctx: ActionContext): Promise<void> {
  const move = findMove(deps.db, id);
  if (move === undefined || move.finishedAt !== null) {
    ctx.log("There is nothing left to do.");
  } else if (move.step === "clear") {
    await finishMove(deps, move, ctx);
  } else {
    ctx.log(await goBack(deps, move, ctx));
    if (findMove(deps.db, id)?.finishedAt == null) {
      throw new Error("Not everything could be put back yet. It is tried again later.");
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
  private readonly stops: Array<() => void> = [];

  constructor(private readonly deps: AppDeps) {}

  boot(): void {
    this.stops.push(
      nodesOf(this.deps).onConnected(() => this.look()),
      // Nobody waits any more for a node that was removed.
      this.deps.actions.onAnnounced(({ type }) => {
        if (type === "node.remove") {
          this.look();
        }
      }),
      this.deps.actions.onFinished(({ type, node }) => {
        if (type === moveActionType && node === null) {
          this.later();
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

  /** Takes up what can be taken up now. */
  look(): void {
    try {
      for (const move of listOpenMoves(this.deps.db)) {
        if (!isUnderWay(this.deps.db, move) && canGoOn(this.deps, move)) {
          this.takeUp(move);
        }
      }
    } catch (error) {
      // Shutting down, or the panel is about to update itself: the next start looks again.
      this.deps.logger.warn({ err: error }, "Could not take up a move that was cut short");
    }
  }

  private takeUp({ id, projectName, step }: MoveRow): void {
    const { id: actionId } = this.deps.actions.enqueue({
      type: moveActionType,
      title: step === "clear" ? `Finish moving ${projectName}` : `Undo the move of ${projectName}`,
      projectName,
      run: (ctx) => goOn(this.deps, id, ctx),
    });
    updateMove(this.deps.db, id, { actionId }, new Date(this.deps.now()));
  }

  /** Something may be left of the one that just ended. */
  private later(): void {
    if (listOpenMoves(this.deps.db).length === 0) {
      this.attempts = 0;
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.look(), Math.min(RETRY_MS * 2 ** this.attempts, LONGEST_RETRY_MS));
    this.timer.unref();
    this.attempts += 1;
  }
}
