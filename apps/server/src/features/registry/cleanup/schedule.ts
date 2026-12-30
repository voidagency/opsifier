import type { AppDeps } from "../../../core/context";
import { LINK_PREFIX, linkCleanup } from "../../../core/link/protocol";
import { listNodeServices } from "../../nodes/directory";
import { hasJoined, nodesOf } from "../../nodes/manager";
import { listNodeRows, listNodesAt, type NodeRow } from "../../nodes/repo";
import { cleanerOf } from "./cleaner";
import { askEverybody, othersOf, tellNode } from "./others";
import { dayOf, isNight, REGISTRY_CLEANUP_ACTION } from "./settings";

const TICK_MS = 60_000;
/** More often than a node takes what it was told for what is so now. */
const TELL_MS = 10_000;
/** After a restart, the nodes and Docker's tasks have to come back first. */
const BOOT_GRACE_MS = 2 * 60_000;
const ASK_TIMEOUT_MS = 10_000;
/** A server that says nothing is asked again a little later, and then given up on for the day. */
const TRIES = 3;
const BETWEEN_TRIES_MS = 30 * 60_000;

/**
 * Has the registries of every server go by their rules once a night. Only the panel can: it takes what each
 * server runs to tell what nobody needs, and a node knows of no other.
 */
export class CleanupSchedule {
  private timer: NodeJS.Timeout | undefined;
  private teller: NodeJS.Timeout | undefined;
  private ticking = false;
  private telling = false;
  private tries = { day: "", count: 0, nextAt: 0 };
  /** The nodes that have nothing left to clean up on a day. */
  private readonly done = new Map<string, string>();

  constructor(private readonly deps: AppDeps) {}

  start(): void {
    const readyAt = this.deps.now() + BOOT_GRACE_MS;
    this.timer = setInterval(() => {
      if (this.deps.now() >= readyAt) {
        void this.tick();
      }
    }, TICK_MS);
    this.timer.unref();
    this.teller = setInterval(() => void this.tellBusy(), TELL_MS);
    this.teller.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    clearInterval(this.teller);
  }

  /** Tells the nodes that are cleaning up what the others need by now, which they delete nothing without. */
  async tellBusy(): Promise<void> {
    const { deps } = this;
    if (this.telling) {
      return;
    }
    this.telling = true;
    try {
      const nodes = listNodesAt(deps.db, REGISTRY_CLEANUP_ACTION);
      if (nodes.length === 0) {
        return;
      }
      const everybody = await askEverybody(deps, TELL_MS);
      await Promise.all(nodes.map((node) => tellNode(deps, node, everybody, false)));
    } catch (error) {
      deps.logger.warn({ err: error }, "Could not tell a node that cleans up which images the others use");
    } finally {
      this.telling = false;
    }
  }

  async tick(): Promise<void> {
    if (this.ticking || !isNight(this.deps.now())) {
      return;
    }
    this.ticking = true;
    try {
      await this.cleanDue();
    } catch (error) {
      this.deps.logger.warn({ err: error }, "Could not clean up the registries");
    } finally {
      this.ticking = false;
    }
  }

  private async cleanDue(): Promise<void> {
    const { deps } = this;
    const day = dayOf(deps.now());
    const nodes = await this.nodesDue(day);
    if (nodes.length === 0 && !cleanerOf(deps).hasDue()) {
      return;
    }
    if (this.tries.day !== day) {
      this.tries = { day, count: 0, nextAt: 0 };
    }
    if (deps.now() < this.tries.nextAt) {
      return;
    }
    this.tries.count += 1;
    this.tries.nextAt = deps.now() + BETWEEN_TRIES_MS;
    const everybody = await askEverybody(deps);
    if (everybody.said.some(({ uses }) => uses === null) && this.tries.count < TRIES) {
      return;
    }
    await Promise.all([
      cleanerOf(deps).cleanDue(othersOf(everybody, null)),
      ...nodes.map(async (node) => {
        try {
          await tellNode(deps, node, everybody, true);
          this.done.set(node.id, day);
        } catch (error) {
          deps.logger.warn({ err: error, node: node.id }, "A node did not take the order to clean up");
        }
      }),
    ]);
  }

  /** Those with a registry that has yet to go by its rules today. One that can't be asked is left for later. */
  private async nodesDue(day: string): Promise<NodeRow[]> {
    const { deps } = this;
    const asked = await Promise.all(
      listNodeRows(deps.db)
        .filter(
          (node) =>
            hasJoined(node) &&
            this.done.get(node.id) !== day &&
            listNodeServices(deps.db, { nodeId: node.id }).some(({ summary }) => summary.type === "registry"),
        )
        .map(async (node) => {
          const remote = nodesOf(deps).find(node.id);
          if (remote?.connectedNow !== true) {
            return [];
          }
          try {
            const path = `${LINK_PREFIX}/registry-cleanup`;
            const { due } = await remote.client.json(linkCleanup, { path, timeoutMs: ASK_TIMEOUT_MS });
            if (!due) {
              this.done.set(node.id, day);
            }
            return due ? [node] : [];
          } catch (error) {
            deps.logger.debug({ err: error, node: node.id }, "A node did not say whether it is to clean up");
            return [];
          }
        }),
    );
    return asked.flat();
  }
}
