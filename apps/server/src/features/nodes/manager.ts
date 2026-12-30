import type { NodeProblem, NodeStatus, StrayService } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { dropReservations, isOnNode } from "./directory";
import { RemoteNode, unreachable } from "./remote";
import { findNode, listNodeRows, type NodeRow } from "./repo";
import { defaultLinkTiming, type LinkState, type LinkTiming } from "./tunnel";

/** Where a node stands, whoever asks. */
export interface NodeState {
  status: NodeStatus;
  problem: NodeProblem | null;
  since: Date;
}

/** Long enough for what is saved together to be told together. */
const TELL_AFTER_MS = 300;

/** Whether a server ever answered this node's command: until then there is nowhere to connect to. */
export const hasJoined = (row: Pick<NodeRow, "hostKeys">): boolean => row.hostKeys.length > 0;

/** The links of one panel to its nodes, each kept up for as long as the node is in the list. */
export class NodeManager {
  /** Shortened in tests, before any node is added. */
  timing: LinkTiming = defaultLinkTiming;
  private readonly remotes = new Map<string, RemoteNode>();
  private readonly connectedListeners = new Set<(id: string) => void>();
  private readonly removedListeners = new Set<(tx: DbHandle, node: NodeRow) => void>();
  private readonly routesListeners = new Set<() => void>();
  private readonly changeListeners = new Set<() => void>();
  private telling: NodeJS.Timeout | undefined;

  constructor(private readonly deps: AppDeps) {}

  boot(): void {
    dropReservations(this.deps.db);
    this.deps.actions.onFinished(() => this.changed());
    for (const row of listNodeRows(this.deps.db)) {
      if (hasJoined(row)) {
        this.open(row);
      }
    }
  }

  private open(row: NodeRow): void {
    const remote = new RemoteNode(this.deps, row, this.timing, {
      linked: (state) => this.report(row.id, state),
      servicesChanged: () => this.changed(),
      routesChanged: () => {
        for (const listener of this.routesListeners) {
          listener();
        }
      },
    });
    this.remotes.set(row.id, remote);
    remote.start();
  }

  /** Lets go of a node. Resolves once its `ssh` has ended. */
  async close(id: string): Promise<void> {
    const remote = this.remotes.get(id);
    this.remotes.delete(id);
    await remote?.stop();
  }

  /** Starts over with what the row says now: another address, or a server that joined again. */
  async reopen(id: string): Promise<void> {
    await this.close(id);
    const row = findNode(this.deps.db, id);
    if (row !== undefined && hasJoined(row) && !this.remotes.has(id)) {
      this.open(row);
    }
  }

  async shutdown(): Promise<void> {
    clearTimeout(this.telling);
    await Promise.all([...this.remotes.keys()].map((id) => this.close(id)));
  }

  find(id: string): RemoteNode | undefined {
    return this.remotes.get(id);
  }

  /** The node to work with, or the one answer there is for a node that can't be worked with. */
  reach(row: Pick<NodeRow, "id" | "name">): RemoteNode {
    const remote = this.remotes.get(row.id);
    if (remote === undefined || !remote.connectedNow) {
      throw unreachable(row.name);
    }
    return remote;
  }

  /** Those that can be asked something right now. */
  connected(): RemoteNode[] {
    return [...this.remotes.values()].filter((remote) => remote.connectedNow);
  }

  /** Calls `listener` each time a node can be worked with again. */
  onConnected(listener: (id: string) => void): () => void {
    this.connectedListeners.add(listener);
    return () => this.connectedListeners.delete(listener);
  }

  /** Calls `listener` as a node stops being one of the panel's, in the transaction that removes it. */
  onRemoved(listener: (tx: DbHandle, node: NodeRow) => void): () => void {
    this.removedListeners.add(listener);
    return () => this.removedListeners.delete(listener);
  }

  /** Has everything that counts on a node settle that it goes. */
  leaves(tx: DbHandle, node: NodeRow): void {
    for (const listener of this.removedListeners) {
      listener(tx, node);
    }
  }

  /** Calls `listener` each time the services of a node answer on other addresses than before. */
  onRoutes(listener: () => void): () => void {
    this.routesListeners.add(listener);
    return () => this.routesListeners.delete(listener);
  }

  /** Calls `listener` shortly after something was decided on this panel, as the nodes hear of it. */
  onChanged(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /**
   * Something was decided on this panel. The nodes hear of it shortly, and nobody waits for that: before
   * anything is asked of one, it is brought up to date anyway.
   */
  changed(): void {
    this.telling ??= setTimeout(() => {
      this.telling = undefined;
      for (const remote of this.connected()) {
        remote.sync().catch((error: unknown) => {
          this.deps.logger.warn({ err: error, node: remote.id }, "Could not tell a node what changed");
        });
      }
      for (const listener of this.changeListeners) {
        listener();
      }
    }, TELL_AFTER_MS);
  }

  /**
   * Before somebody looks at the services of a project, or at everything: asks its nodes for theirs, and
   * those that had some for a project of this name when there was none here.
   */
  async freshen(project?: string): Promise<void> {
    const asked = this.connected().filter(
      ({ id, strays }) =>
        project === undefined ||
        isOnNode(this.deps.db, project, id) ||
        strays.some(({ projectName }) => projectName === project),
    );
    await Promise.all(asked.map((remote) => remote.freshen()));
  }

  stateOf(row: NodeRow): NodeState {
    const link = this.remotes.get(row.id)?.state;
    if (link === undefined) {
      const expired = row.joinExpiresAt === null || row.joinExpiresAt.getTime() <= this.deps.now();
      return {
        status: "waiting",
        problem: expired ? { code: "command_expired", detail: null } : null,
        since: row.createdAt,
      };
    }
    // What was going on before this process started is only known from when the node last answered.
    const since =
      link.status === "connected" || link.status === "connecting"
        ? new Date(link.since)
        : (row.lastSeenAt ?? row.createdAt);
    return { status: link.status, problem: link.problem, since };
  }

  /** Services of a node that are not among those of this panel. None for a node it never reached. */
  straysOf(id: string): readonly StrayService[] {
    return this.remotes.get(id)?.strays ?? [];
  }

  private report(id: string, state: LinkState): void {
    const { logger } = this.deps;
    const entry = { node: id, status: state.status, problem: state.problem };
    if (state.status === "blocked" || state.status === "unreachable") {
      logger.warn(entry, "A node can't be reached");
    } else {
      logger.info(entry, "The link to a node changed");
    }
    if (state.status === "connected") {
      for (const listener of this.connectedListeners) {
        listener(id);
      }
    }
  }
}

const managers = new WeakMap<AppDeps, NodeManager>();

/** The nodes of this panel, shared by everything that has to reach one. */
export function nodesOf(deps: AppDeps): NodeManager {
  const known = managers.get(deps) ?? new NodeManager(deps);
  managers.set(deps, known);
  return known;
}
