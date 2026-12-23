import type { NodeUpdate } from "@opsifier/contract";
import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { AppError, conflict, serviceUnavailable } from "../../core/errors";
import { engineUpdate, LINK_PREFIX } from "../../core/link/protocol";
import { findAction } from "../actions/repo";
import { panelUpdates } from "../panel-update/service";
import { compareVersions } from "../panel-update/version";
import { LinkError, LinkRefusal } from "./client";
import { nodesOf } from "./manager";
import { type RemoteNode, unreachable } from "./remote";
import { listNodeRows, type NodeRow, updateNodeRow } from "./repo";

const LOOK_EVERY_MS = 60_000;
/** After this long, a node still at it no longer keeps the next one waiting. */
const TURN_MS = 15 * 60_000;
const START_TIMEOUT_MS = 30_000;
const CONFLICT = 409;

const NOTHING_TRIED = { updateTo: null, updateAction: null, updateStartedAt: null, updateError: null };

type Attempt = { state: "running" | "succeeded" } | { state: "failed"; error: string };

/** What became of the last time this panel asked the node to run the version it runs now. */
function attemptOf(deps: Pick<AppDeps, "config" | "db">, row: NodeRow): Attempt | null {
  if (row.updateTo !== deps.config.version) {
    return null;
  }
  if (row.updateError !== null) {
    return { state: "failed", error: row.updateError };
  }
  const action = row.updateAction === null ? undefined : findAction(deps.db, row.updateAction);
  switch (action?.status) {
    case undefined:
    case "queued":
    case "running":
      return { state: "running" };
    case "succeeded":
      return { state: "succeeded" };
    default:
      return { state: "failed", error: action?.error ?? "The node did not say why it stopped." };
  }
}

/** Where a node is on its way to this panel's version. Null for one that has none to make. */
export function updateOf(deps: Pick<AppDeps, "config" | "db">, row: NodeRow): NodeUpdate | null {
  const { version } = deps.config;
  const order = row.version === null ? 0 : compareVersions(row.version, version);
  if (order === 0) {
    return null;
  }
  if (order > 0) {
    return { state: "ahead", version, actionId: null, error: null };
  }
  const attempt = attemptOf(deps, row);
  return attempt === null || attempt.state === "succeeded"
    ? { state: "pending", version, actionId: null, error: null }
    : {
        state: attempt.state,
        version,
        actionId: row.updateAction,
        error: attempt.state === "failed" ? attempt.error : null,
      };
}

/**
 * Brings the nodes to the version of their panel, once that one is there to stay. They go one after the
 * other, and by themselves only once each: one whose new version did not start is back on the version it
 * had, as a panel would be, and stays there until a person tries again.
 */
export class NodeUpdates {
  private turn: Promise<void> = Promise.resolve();
  private waiting = false;
  private readonly ending: Array<() => void> = [];

  constructor(private readonly deps: AppDeps) {}

  /** Looks whenever something it waits for may have happened, and every so often in case it missed that. */
  boot(): void {
    const { actions } = this.deps;
    const look = () => this.look();
    const timer = setInterval(look, LOOK_EVERY_MS);
    timer.unref();
    this.ending.push(
      () => clearInterval(timer),
      nodesOf(this.deps).onConnected(look),
      actions.onFinished(look),
      actions.onMirroredFinished(look),
    );
  }

  shutdown(): void {
    for (const end of this.ending.splice(0)) {
      end();
    }
  }

  /** Whose turn it is. Never two looks at once, and one more when something changed during the last. */
  look(): void {
    if (this.waiting) {
      return;
    }
    this.waiting = true;
    this.turn = this.turn.then(async () => {
      this.waiting = false;
      try {
        await this.next();
      } catch (error) {
        this.deps.logger.warn({ err: error }, "Could not bring the nodes to this panel's version");
      }
    });
  }

  private async next(): Promise<void> {
    const { config, logger } = this.deps;
    const panel = panelUpdates(this.deps);
    if (!panel.isSettled() || (await panel.image()) === null) {
      return;
    }
    for (const row of listNodeRows(this.deps.db)) {
      this.close(row);
    }
    const rows = listNodeRows(this.deps.db);
    if (rows.some((row) => this.holdsTheTurn(row))) {
      return;
    }
    const nodes = nodesOf(this.deps);
    for (const row of rows) {
      const isNext = updateOf(this.deps, row)?.state === "pending" || this.wasNotHeard(row);
      if (isNext && nodes.find(row.id)?.connectedNow === true) {
        try {
          await this.start(row, null);
          return;
        } catch (error) {
          logger.info({ err: error, node: row.id, version: config.version }, "A node was not updated");
        }
      }
    }
  }

  /** Writes down how the last attempt ended, since its Action does not stay in the list for ever. */
  private close(row: NodeRow): void {
    const attempt = attemptOf(this.deps, row);
    if (attempt?.state === "succeeded") {
      updateNodeRow(this.deps.db, row.id, NOTHING_TRIED);
    } else if (attempt?.state === "failed" && row.updateError === null) {
      updateNodeRow(this.deps.db, row.id, { updateError: attempt.error });
    }
  }

  private holdsTheTurn(row: NodeRow): boolean {
    return (
      attemptOf(this.deps, row)?.state === "running" &&
      !this.wasNotHeard(row) &&
      this.deps.now() - (row.updateStartedAt?.getTime() ?? 0) < TURN_MS
    );
  }

  /** The link went before the node answered. Asked again, it says whether it is at it. */
  private wasNotHeard(row: NodeRow): boolean {
    return row.updateAction === null && attemptOf(this.deps, row)?.state === "running";
  }

  /** Has a node go to this panel's version. Resolves with the Action it does that in. */
  async start(row: NodeRow, by: string | null): Promise<ActionRow> {
    const { config, db, now } = this.deps;
    const remote = nodesOf(this.deps).reach(row);
    const image = await panelUpdates(this.deps).image();
    if (image === null) {
      throw serviceUnavailable(
        "not_managed",
        "This panel does not run as a Swarm service, so it has no image to give to a node.",
      );
    }
    updateNodeRow(db, row.id, {
      ...NOTHING_TRIED,
      updateTo: config.version,
      updateStartedAt: new Date(now()),
    });
    const { id, seq } = await this.ask(row, remote, { version: config.version, image, by });
    updateNodeRow(db, row.id, { updateAction: id });
    await remote.heard(seq);
    // It may have ended already, before this panel knew which one to look out for.
    this.look();
    const action = findAction(db, id);
    if (action === undefined) {
      throw unreachable(row.name);
    }
    return action;
  }

  private async ask(row: NodeRow, remote: RemoteNode, body: unknown): Promise<{ id: string; seq: number }> {
    const { db } = this.deps;
    try {
      return await remote.client.json(engineUpdate, {
        method: "POST",
        path: `${LINK_PREFIX}/update`,
        body,
        timeoutMs: START_TIMEOUT_MS,
      });
    } catch (error) {
      if (error instanceof LinkError) {
        throw unreachable(row.name);
      }
      if (!(error instanceof LinkRefusal)) {
        throw error;
      }
      if (error.status === CONFLICT) {
        // Something else is under way there. It is asked again once that is over.
        updateNodeRow(db, row.id, NOTHING_TRIED);
        throw conflict(
          "node_busy",
          `${row.name} is at something else. Update it once that is done.`,
          undefined,
          { node: row.name },
        );
      }
      updateNodeRow(db, row.id, { updateError: error.message });
      throw new AppError(
        503,
        "node_update_refused",
        `${row.name} could not start the update: ${error.message}`,
        undefined,
        undefined,
        { node: row.name, reason: error.message },
      );
    }
  }

  /** A person does not wait for the node's turn, or tries one again. */
  async request(row: NodeRow, by: string): Promise<ActionRow> {
    const standing = updateOf(this.deps, row);
    if (standing === null) {
      throw conflict("node_current", `${row.name} already runs the version of this panel.`, undefined, {
        node: row.name,
      });
    }
    if (standing.state === "ahead") {
      throw conflict(
        "node_ahead",
        `${row.name} runs ${row.version}, which is newer than this panel. Update the panel, or take the node back to the version it had.`,
        undefined,
        { node: row.name, version: row.version ?? "" },
      );
    }
    const underWay = row.updateAction === null ? undefined : findAction(this.deps.db, row.updateAction);
    return standing.state === "running" && underWay !== undefined ? underWay : this.start(row, by);
  }
}

const instances = new WeakMap<AppDeps, NodeUpdates>();

export function nodeUpdates(deps: AppDeps): NodeUpdates {
  const known = instances.get(deps) ?? new NodeUpdates(deps);
  instances.set(deps, known);
  return known;
}
