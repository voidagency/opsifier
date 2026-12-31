import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { StrayService } from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { AppError } from "../../core/errors";
import {
  LINK_PREFIX,
  type LinkAction,
  type LinkEvent,
  type LinkInfo,
  linkServices,
  linkSystem,
  MAX_OPEN_ACTIONS,
  type ReachedAt,
} from "../../core/link/protocol";
import { findAction } from "../actions/repo";
import { isKeyTaken } from "../private-network/plan";
import { readRelayCertificate } from "../site-relay/certificate";
import { type LinkClient, LinkError, type LinkRequest } from "./client";
import { dropReservations, recordServices, subjectOf } from "./directory";
import {
  blockNode,
  concludeLost,
  findNode,
  isUnfinished,
  listUnfinished,
  type NodeRow,
  updateNodeRow,
} from "./repo";
import { SharedRun } from "./shared-run";
import { buildState } from "./state";
import { type Endpoint, type LinkState, type LinkTiming, NodeLink } from "./tunnel";

const DEFAULT_SSH_PORT = 22;
const STATE_TIMEOUT_MS = 60_000;
const SERVICES_LIMITS = { maxBytes: 4 * 1024 * 1024, timeoutMs: 10_000 };
const ADDRESS_LIMITS = { maxBytes: 64 * 1024, timeoutMs: 10_000 };
/** However much ends on a node, its services are read again this often at most for it. */
const READ_EVERY_MS = 1000;
/** How many of the services left out are named in this panel's own log. */
const NAMED_STRAYS = 5;
/** How long whoever changed something waits for this panel to have heard of it too. */
const MIRROR_WAIT_MS = 2000;
/** How old a list of services may be when somebody looks at it, and how long they wait for a newer one. */
const FRESH_MS = 2000;
const FRESH_WAIT_MS = 800;
const SEEN_EVERY_MS = 60_000;
const FORGOTTEN = "The server this ran on no longer knows how it ended.";

export const unreachable = (name: string): AppError =>
  new AppError(
    503,
    "node_unreachable",
    `${name} can't be reached from here right now. What runs on it goes on running.`,
    undefined,
    undefined,
    { node: name },
  );

/** What a node lets the panel know of. */
export interface RemoteListener {
  linked(state: LinkState): void;
  /** Services came to this node or left it: with them, projects it has to know of or to forget. */
  servicesChanged(): void;
  /** Its services answer on other addresses than before, or its proxy goes by another certificate. */
  routesChanged(): void;
}

/**
 * One node as this panel works with it: the link to its engine, what that engine was told of what is
 * decided here, and what this panel copied from it.
 */
export class RemoteNode {
  readonly id: string;
  private readonly link: NodeLink;
  /** The state the engine holds, and how many changes this database had seen when that was last checked. */
  private held: string | null = null;
  private checkedAt = -1;
  private readonly syncing = new SharedRun(() => this.syncOnce());
  private readonly reading = new SharedRun(() => this.readServices());
  private seq: number;
  /** Unfinished here when the link came back, and not spoken of again since. */
  private unheard = new Set<string>();
  /** Whether it has said, since the link came back, all that it did meanwhile. */
  private toldAll = false;
  private readonly waiting = new Set<() => void>();
  private seenAt = 0;
  /** When the last reading of its services began, and the last one that came through. */
  private askedAt = Number.NEGATIVE_INFINITY;
  private readAt = Number.NEGATIVE_INFINITY;
  private readingLater: NodeJS.Timeout | undefined;
  private left: readonly StrayService[] = [];

  constructor(
    private readonly deps: AppDeps,
    row: NodeRow,
    timing: LinkTiming,
    private readonly listener: RemoteListener,
  ) {
    this.id = row.id;
    this.seq = row.actionsSeq;
    this.link = new NodeLink(
      deps,
      {
        id: row.id,
        settled: row.address !== null,
        endpoints: (row.address === null ? row.candidates : [{ address: row.address, port: row.port }]).map(
          ({ address, port }) => ({ address, port: port ?? DEFAULT_SSH_PORT }),
        ),
        hostKeys: row.hostKeys,
        blocked: row.blocked,
      },
      timing,
      {
        connected: (info, at) => this.connected(info, at),
        event: (event) => this.hear(event),
        cursor: () => {
          const open = listUnfinished(deps.db, this.row.name);
          this.unheard = new Set(open);
          this.toldAll = false;
          return { after: this.seq, open };
        },
        changed: (state) => this.changed(state),
      },
    );
  }

  get state(): LinkState {
    return this.link.state;
  }

  /** What it said it runs, the last time it was asked, and this panel could not take in. */
  get strays(): readonly StrayService[] {
    return this.left;
  }

  get client(): LinkClient {
    return this.link.client;
  }

  get connectedNow(): boolean {
    return this.link.state.status === "connected";
  }

  /** Whether everything it did is known here: what is not in the activity by then was never done. */
  get hasToldAll(): boolean {
    return this.connectedNow && this.toldAll;
  }

  private get row(): NodeRow {
    const row = findNode(this.deps.db, this.id);
    if (row === undefined) {
      throw new Error("This node was removed.");
    }
    return row;
  }

  start(): void {
    this.link.start();
  }

  async stop(): Promise<void> {
    await this.link.stop();
    clearTimeout(this.readingLater);
  }

  retry(): void {
    this.link.retry();
  }

  /** Sends something to the engine. A link that is down, or goes meanwhile, says so in one way. */
  async send(request: LinkRequest): Promise<IncomingMessage> {
    if (!this.connectedNow) {
      throw unreachable(this.row.name);
    }
    try {
      return await this.client.send(request);
    } catch (error) {
      throw error instanceof LinkError ? unreachable(this.row.name) : error;
    }
  }

  private async connected(info: LinkInfo, at: Endpoint): Promise<void> {
    const now = new Date(this.deps.now());
    const { name, address, joinUsedAt, relayCertificate: before, networkKey: keyBefore } = this.row;
    const relayCertificate = readRelayCertificate(info.relayCertificate);
    const networkKey = this.ownKey(info.networkKey);
    this.held = info.state;
    this.checkedAt = -1;
    updateNodeRow(this.deps.db, this.id, {
      ...at,
      blocked: null,
      joinUsedAt: joinUsedAt ?? now,
      version: info.version,
      system: info.system,
      relayCertificate,
      networkKey,
      lastSeenAt: now,
      updatedAt: now,
    });
    if (relayCertificate !== before || address !== at.address) {
      this.listener.routesChanged();
    }
    if (networkKey !== keyBefore || address !== at.address) {
      // The others look for it by that key, at that address.
      this.listener.servicesChanged();
    }
    if (address === null) {
      if (this.seq === 0) {
        // What this server did before it was a node here is not this panel's activity.
        this.setSeq(info.seq);
      }
      this.deps.actions.record({ type: "node.connect", title: `The server ${at.address} joined as ${name}` });
      await this.tellAddress(at.address).catch((error: unknown) => {
        this.deps.logger.warn({ err: error, node: this.id }, "Could not tell a node where it is reached");
      });
    }
    // Nothing is being created there while there was no link: these were given up on when it went.
    dropReservations(this.deps.db, this.id);
    // Neither keeps the node away: it can still be looked at, and each is tried again when needed.
    await this.sync().catch((error: unknown) => {
      this.deps.logger.warn({ err: error, node: this.id }, "Could not tell a node what it has to know");
    });
    await this.refresh().catch((error: unknown) => {
      this.deps.logger.warn({ err: error, node: this.id }, "Could not read the services of a node");
    });
  }

  /** The key the others will know it by on the private network. None when it shows somebody else's. */
  private ownKey(shown: string | null): string | null {
    if (shown === null || !isKeyTaken(this.deps, this.id, shown)) {
      return shown;
    }
    this.deps.logger.warn({ node: this.id }, "A node shows another server's key: it stays off the network");
    return null;
  }

  /**
   * Behind NAT a server only sees a private address, and names made from that one lead nowhere. It is told
   * where it was just reached, once: what is said of its address there later on is not this panel's to undo.
   */
  private async tellAddress(host: string): Promise<void> {
    const ip = isIP(host) === 0 ? (await lookup(host)).address : host;
    const system = await this.client.json(linkSystem, {
      method: "POST",
      path: `${LINK_PREFIX}/address`,
      body: { ip } satisfies ReachedAt,
      ...ADDRESS_LIMITS,
    });
    updateNodeRow(this.deps.db, this.id, { system });
  }

  private changed(state: LinkState): void {
    const now = new Date(this.deps.now());
    if (state.status === "blocked") {
      blockNode(this.deps.db, this.id, state.problem, now);
    }
    if (state.status !== "connected") {
      this.release();
    }
    this.listener.linked(state);
  }

  /**
   * Makes sure the engine knows everything decided on this panel up to now. Costs one look at a counter
   * when nothing was written since the last time.
   */
  sync(): Promise<void> {
    return this.syncing.run();
  }

  private async syncOnce(): Promise<void> {
    const changes = this.deps.db.$client.prepare("SELECT total_changes()").pluck().get() as number;
    if (this.held !== null && changes === this.checkedAt) {
      return;
    }
    const state = buildState(this.deps, this.id);
    if (state.id !== this.held) {
      await this.client.json(z.unknown(), {
        method: "PUT",
        path: `${LINK_PREFIX}/state`,
        body: state,
        timeoutMs: STATE_TIMEOUT_MS,
      });
      this.held = state.id;
    }
    this.checkedAt = changes;
  }

  /** Reads the engine's services again. Resolves once a reading that began after this call is in. */
  refresh(): Promise<void> {
    return this.reading.run();
  }

  /** Reads them again when that was a while ago. A node slow to answer is shown as last known. */
  async freshen(): Promise<void> {
    if (this.connectedNow && performance.now() - this.readAt > FRESH_MS) {
      await Promise.race([this.refresh().catch(() => {}), sleep(FRESH_WAIT_MS, undefined, { ref: false })]);
    }
  }

  /** Reads them again because something ended there, now or as soon as that may be done again. */
  private refreshSoon(): void {
    this.readingLater ??= setTimeout(
      () => {
        this.readingLater = undefined;
        this.refresh().catch(() => {});
      },
      Math.max(0, this.askedAt + READ_EVERY_MS - performance.now()),
    );
    this.readingLater.unref();
  }

  private async readServices(): Promise<void> {
    const startedAt = performance.now();
    this.askedAt = startedAt;
    const { services } = await this.client.json(linkServices, {
      path: `${LINK_PREFIX}/services`,
      ...SERVICES_LIMITS,
    });
    const { strays, changed, routed } = recordServices(
      this.deps.db,
      this.id,
      services,
      new Date(this.deps.now()),
    );
    this.readAt = startedAt;
    if (strays.length > 0 && JSON.stringify(strays) !== JSON.stringify(this.left)) {
      const some = strays.slice(0, NAMED_STRAYS).map(({ projectName, name }) => `${projectName}/${name}`);
      this.deps.logger.warn(
        { node: this.id, count: strays.length, some },
        "A node has services this panel can't show",
      );
    }
    this.left = strays;
    if (changed) {
      this.listener.servicesChanged();
    }
    if (routed) {
      this.listener.routesChanged();
    }
  }

  private hear(event: LinkEvent): void {
    this.noteSeen();
    if (event.t === "beat") {
      // Everything the engine had to say about what was under way has been said by its first beat.
      if (this.unheard.size > 0) {
        concludeLost(this.deps.db, this.row.name, [...this.unheard], FORGOTTEN, new Date(this.deps.now()));
        this.unheard.clear();
      }
      this.toldAll = true;
      this.setSeq(event.seq);
      return;
    }
    const { seq, ...action } = event.action;
    this.unheard.delete(action.id);
    this.copy(action);
    if (seq > this.seq) {
      this.setSeq(seq);
    }
    if (action.serviceName !== null && !isUnfinished(action)) {
      this.refreshSoon();
    }
    this.release();
  }

  private copy({ createdAt, startedAt, finishedAt, ...action }: Omit<LinkAction, "seq">): void {
    const { db, actions } = this.deps;
    const node = this.row.name;
    const known = findAction(db, action.id);
    const unfinished = isUnfinished(action);
    if (unfinished && known === undefined && listUnfinished(db, node).length >= MAX_OPEN_ACTIONS) {
      return;
    }
    const subject = subjectOf(db, this.id, action);
    // One followed since before its project went from here ends under the name it had.
    const { projectName, serviceName } =
      subject.projectName === null && known !== undefined ? known : subject;
    // Its clock may be wrong. Nothing it did happened later than now.
    const now = this.deps.now();
    const at = (ms: number) => new Date(Math.min(Math.max(ms, 0), now));
    actions.mirror(node, {
      ...action,
      projectName,
      serviceName,
      createdAt: at(createdAt),
      startedAt: startedAt === null ? null : at(startedAt),
      finishedAt: unfinished ? null : at(finishedAt ?? now),
    });
  }

  private setSeq(seq: number): void {
    if (seq !== this.seq) {
      this.seq = seq;
      updateNodeRow(this.deps.db, this.id, { actionsSeq: seq });
    }
    this.release();
  }

  private noteSeen(): void {
    const now = this.deps.now();
    if (now - this.seenAt >= SEEN_EVERY_MS) {
      this.seenAt = now;
      updateNodeRow(this.deps.db, this.id, { lastSeenAt: new Date(now) });
    }
  }

  private release(): void {
    for (const resolve of [...this.waiting]) {
      resolve();
    }
  }

  /** Waits until this panel has copied that Action too. */
  heard(seq: number): Promise<void> {
    return this.hearing(() => this.seq >= seq, performance.now() + MIRROR_WAIT_MS);
  }

  /**
   * Waits until what came of an Action that has ended there shows here too: this panel has heard of its
   * end, and has read the services again since.
   */
  async concluded(id: string): Promise<void> {
    const deadline = performance.now() + MIRROR_WAIT_MS;
    await this.hearing(() => findAction(this.deps.db, id)?.finishedAt != null, deadline);
    if (this.connectedNow) {
      const left = Math.max(0, deadline - performance.now());
      await Promise.race([this.refresh().catch(() => {}), sleep(left, undefined, { ref: false })]);
    }
  }

  /** Until enough was heard, or for as long as anybody would put up with. */
  private async hearing(enough: () => boolean, deadline: number): Promise<void> {
    while (!enough() && this.connectedNow && performance.now() < deadline) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waiting.delete(done);
          resolve();
        };
        const timer = setTimeout(done, deadline - performance.now());
        this.waiting.add(done);
      });
    }
  }
}
