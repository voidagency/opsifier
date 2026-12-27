import { setTimeout as sleep } from "node:timers/promises";
import {
  type DirectServerProblem,
  type DirectVisitorsState,
  directActionTypes,
  isProtectedPurpose,
  moveActionType,
  type SetDirectNameRequest,
  type SetDirectVisitorsRequest,
} from "@opsifier/contract";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { conflict, notFound } from "../../core/errors";
import { LINK_PREFIX, linkGate } from "../../core/link/protocol";
import { serversOf } from "../dns/names";
import { leadsTo } from "../dns/records";
import { findChangeRow, lastChangeOf } from "../dns/repo";
import { hasJoined, nodesOf } from "../nodes/manager";
import { listNodeRows, type NodeRow } from "../nodes/repo";
import { requireNode } from "../nodes/service";
import { SharedRun } from "../nodes/shared-run";
import { readProtection } from "../server-purpose/repo";
import { siteRelaysOf } from "../site-relay/panel";
import { listRelayNodes } from "../site-relay/repo";
import { answersOnHttp, servesCertificate } from "./probe";
import {
  type DirectRow,
  dropDirectRow,
  isAtWork,
  listDirectRows,
  saveDirectRow,
  setDirectServer,
} from "./repo";
import { bringNames, sendNames } from "./run";
import { readSites, type Site } from "./sites";

/** A name starts or stops leading here, and a server lets visitors in or doesn't, without telling anybody. */
const LOOK_EVERY_MS = 5 * 60_000;
/** One that could not go is tried again after this long. Somebody who asks for it doesn't wait. */
const AGAIN_MS = 24 * 60 * 60_000;
/** How many go in one Action: its log stays readable, and a mistake stays small. */
const MAX_TOGETHER = 25;
/** How long what was found of a server is good enough for whoever looks at the page. */
const KNOWN_MS = 30_000;
const GATE_TIMEOUT_MS = 10_000;

/** What is asked of a server from outside. */
export interface Probes {
  /** Whether it answers on port 80 at that address. */
  web(address: string): Promise<boolean>;
  /** Whether it shows a visitor of that host a certificate for it. */
  serves(address: string, host: string): Promise<boolean>;
  timing: { askEveryMs: number; serveLimitMs: number };
}

interface Known {
  at: number;
  problem: DirectServerProblem | null;
}

/** Whether a site goes straight to its server, by what was chosen for it or else for its server. */
const isWanted = (site: Site, node: NodeRow): boolean =>
  site.row?.choice == null ? node.directVisitors : site.row.choice === "direct";

/**
 * Has the visitors of the sites of a node go straight to it, once somebody said so of that node or of a
 * site: this panel points the names there itself, when their DNS is in one of its accounts, and brings them
 * back when that is no longer wanted. A name somebody pointed elsewhere is theirs, and left alone.
 */
export class DirectVisitors {
  /** Replaced in tests. */
  probes: Probes = {
    web: (address) => answersOnHttp(address),
    serves: (address, host) => servesCertificate(address, host),
    timing: { askEveryMs: 2_000, serveLimitMs: 45_000 },
  };
  /** Waits until those who looked a name up before are sent where it leads now. Shortened in tests. */
  rest = (ms: number, signal: AbortSignal): Promise<void> => sleep(ms, undefined, { signal });
  private readonly looking = new SharedRun(() => this.look());
  private readonly known = new Map<string, Known>();
  /** The last Action of each node. */
  private readonly working = new Map<string, string>();
  /** Who asked for what the next look finds to do. */
  private askedBy: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private unsubscribe: Array<() => void> = [];

  constructor(private readonly deps: AppDeps) {}

  boot(): void {
    if (this.deps.docker.kind === "fake") {
      this.probes = { ...this.probes, web: async () => true, serves: async () => true };
    }
    const nodes = nodesOf(this.deps);
    // A site that went to another server takes the way of the others there, or its own again if it stayed.
    const types: ReadonlySet<string> = new Set([
      directActionTypes.send,
      directActionTypes.bring,
      moveActionType,
    ]);
    this.unsubscribe = [
      nodes.onRoutes(this.lookNow),
      nodes.onConnected(this.lookNow),
      this.deps.actions.onFinished((row) => {
        if (types.has(row.type)) {
          this.lookNow();
        }
      }),
    ];
    this.timer = setInterval(this.lookNow, LOOK_EVERY_MS);
    this.timer.unref();
    this.lookNow();
  }

  async shutdown(): Promise<void> {
    clearInterval(this.timer);
    for (const unsubscribe of this.unsubscribe) {
      unsubscribe();
    }
    await this.looking.idle();
  }

  readonly lookNow = (): void => {
    this.refresh().catch((error: unknown) => {
      this.deps.logger.warn({ err: error }, "Could not look at which sites of nodes to send there");
    });
  };

  /** Brings the names in line with what was decided. Resolves once the Actions for it are on their way. */
  refresh(): Promise<void> {
    return this.looking.run();
  }

  private nodes(): NodeRow[] {
    return listNodeRows(this.deps.db).filter(hasJoined);
  }

  /** Why no name can be sent to a server now. */
  private async problemOf(node: NodeRow, isFresh: boolean): Promise<DirectServerProblem | null> {
    const known = this.known.get(node.id);
    if (!isFresh && known !== undefined && this.deps.now() - known.at < KNOWN_MS) {
      return known.problem;
    }
    const problem = await this.findProblem(node);
    this.known.set(node.id, { at: this.deps.now(), problem });
    return problem;
  }

  private async findProblem(node: NodeRow): Promise<DirectServerProblem | null> {
    if (nodesOf(this.deps).find(node.id)?.connectedNow !== true) {
      return "away";
    }
    if (node.version !== this.deps.config.version) {
      return "outdated";
    }
    const address = serversOf(this.deps).find((server) => server.node === node.name)?.address;
    const relay = listRelayNodes(this.deps.db).find(({ id }) => id === node.id);
    if (address === undefined || relay === undefined) {
      return "no_address";
    }
    const [https, web] = await Promise.all([
      siteRelaysOf(this.deps)
        .ask({ ...relay, address }, "direct")
        .catch(() => "closed" as const),
      this.probes.web(address),
    ]);
    return https !== "ready" ? "https_closed" : web ? null : "http_closed";
  }

  private async passwordOf(node: NodeRow): Promise<DirectVisitorsState["servers"][number]["password"]> {
    const asksHere = isProtectedPurpose(readProtection(this.deps.db).purpose);
    const remote = nodesOf(this.deps).find(node.id);
    if (remote?.connectedNow !== true) {
      return null;
    }
    try {
      const gate = await remote.client.json(linkGate, {
        method: "GET",
        path: `${LINK_PREFIX}/gate`,
        timeoutMs: GATE_TIMEOUT_MS,
      });
      return gate.protected ? (asksHere ? "same" : "own") : asksHere ? "lost" : "none";
    } catch {
      // Too old to say, or gone meanwhile: nothing goes there for now either way.
      return null;
    }
  }

  /** Where every node stands, for the page. */
  async state(): Promise<DirectVisitorsState> {
    const nodes = this.nodes();
    const sites = await this.sitesOf(nodes);
    return {
      servers: await Promise.all(
        nodes.map(async (node) => {
          const [problem, password] = await Promise.all([this.problemOf(node, false), this.passwordOf(node)]);
          const actionId = this.actionOf(node.id);
          return {
            node: node.name,
            on: node.directVisitors,
            address: serversOf(this.deps).find((server) => server.node === node.name)?.address ?? null,
            problem,
            password,
            sites: sites
              .filter((site) => site.node === node.name)
              .map(({ name, services, path, obstacle, row }) => ({
                name,
                services,
                path,
                choice: row?.choice ?? null,
                obstacle,
                problem: row?.problem ?? null,
              }))
              .sort((a, b) => a.name.localeCompare(b.name)),
            actionId,
          };
        }),
      ),
    };
  }

  private sitesOf(nodes: readonly NodeRow[]): Promise<Site[]> {
    return readSites(this.deps, new Map(nodes.map(({ id, name }) => [name, id])));
  }

  private actionOf(nodeId: string): string | null {
    const id = this.working.get(nodeId);
    return id !== undefined && isAtWork(this.deps.db, id) ? id : null;
  }

  /** Decides for all the sites of a server, those to come included. */
  async setServer(
    name: string,
    { on, withoutPassword = false }: SetDirectVisitorsRequest,
    actorEmail: string,
  ): Promise<DirectVisitorsState> {
    const node = this.joined(name);
    if (on) {
      await this.assertPasswordStays(node, withoutPassword);
    }
    const { db, actions } = this.deps;
    setDirectServer(db, node.id, on, new Date(this.deps.now()));
    actions.record({
      type: directActionTypes.setting,
      title: on
        ? `Have the visitors of ${name} go straight to it`
        : `Have the visitors of ${name} come through this panel's server`,
      actorEmail,
    });
    return this.follow(actorEmail);
  }

  /** Decides for one name. What its server does no longer counts for it, unless it comes to the same. */
  async setName(
    nodeName: string,
    name: string,
    { direct, withoutPassword = false }: SetDirectNameRequest,
    actorEmail: string,
  ): Promise<DirectVisitorsState> {
    const node = this.joined(nodeName);
    const site = (await this.sitesOf([node])).find((one) => one.name === name);
    if (site === undefined) {
      throw notFound(`Nothing on ${nodeName} answers on this name.`);
    }
    if (direct) {
      if (site.obstacle !== null) {
        throw conflict(
          "direct_not_possible",
          `${name} can't be sent straight to ${nodeName} from here.`,
          undefined,
          { name, node: nodeName, reason: site.obstacle },
        );
      }
      await this.assertPasswordStays(node, withoutPassword);
    }
    const choice = direct === node.directVisitors ? null : direct ? "direct" : "panel";
    const { db, actions } = this.deps;
    const now = new Date(this.deps.now());
    if (choice === null && site.row?.changeId == null) {
      dropDirectRow(db, name);
    } else {
      saveDirectRow(db, { name, nodeId: node.id }, { choice, problem: null, triedAt: null }, now);
    }
    actions.record({
      type: directActionTypes.setting,
      title: direct
        ? `Have the visitors of ${name} go straight to ${nodeName}`
        : `Have the visitors of ${name} come through this panel's server`,
      actorEmail,
    });
    return this.follow(actorEmail);
  }

  private joined(name: string): NodeRow {
    const node = requireNode(this.deps, name);
    if (!hasJoined(node)) {
      throw conflict("node_waiting", `${name} has not joined this panel yet.`, undefined, { node: name });
    }
    return node;
  }

  /** A site that asks for a password today never opens to everybody by surprise. */
  private async assertPasswordStays(node: NodeRow, isAccepted: boolean): Promise<void> {
    const password = await this.passwordOf(node);
    if (password === null) {
      throw conflict(
        "direct_password_unknown",
        `${node.name} can't say whether it asks for a password. Try again once it is connected and up to date.`,
        undefined,
        { node: node.name },
      );
    }
    if (password === "lost" && !isAccepted) {
      throw conflict(
        "direct_password_lost",
        `${node.name} is in production: its sites would open without the password this panel's server asks for.`,
        undefined,
        { node: node.name },
      );
    }
  }

  private async follow(actorEmail: string): Promise<DirectVisitorsState> {
    this.known.clear();
    this.askedBy = actorEmail;
    nodesOf(this.deps).changed();
    await this.refresh();
    return this.state();
  }

  private async look(): Promise<void> {
    const { db } = this.deps;
    const actorEmail = this.askedBy;
    this.askedBy = undefined;
    const nodes = this.nodes();
    if (listDirectRows(db).length === 0 && !nodes.some(({ directVisitors }) => directVisitors)) {
      return;
    }
    // What they say of a name has to be what is so now, not what was so when the panel last looked.
    await siteRelaysOf(this.deps).refresh();
    this.forget(await this.sitesOf(nodes));
    this.heedOthers(await this.sitesOf(nodes));
    const sites = await this.sitesOf(nodes);
    const rows = listDirectRows(db);
    for (const node of nodes) {
      if (this.actionOf(node.id) !== null) {
        continue;
      }
      const own = sites.filter((site) => site.node === node.name);
      const back = this.toBring(node, own, rows);
      const go = back.length > 0 ? [] : own.filter((site) => this.isToSend(site, node));
      if (back.length > 0) {
        this.start(node, "bring", back, actorEmail);
      } else if (go.length > 0 && (await this.problemOf(node, true)) === null) {
        this.start(
          node,
          "send",
          go.map(({ name }) => name),
          actorEmail,
        );
      }
    }
  }

  /** What was chosen for a name goes with the last thing that answered on it there. */
  private forget(sites: readonly Site[]): void {
    const { db } = this.deps;
    for (const { name, changeId } of listDirectRows(db)) {
      if (changeId === null && !sites.some(({ row }) => row?.name === name)) {
        dropDirectRow(db, name);
      }
    }
  }

  /**
   * Somebody changed a name after this panel had sent it to its server: from then on it is up to them. One
   * they pointed there again is taken over as it is, so that it can still be brought back.
   */
  private heedOthers(sites: readonly Site[]): void {
    const { db } = this.deps;
    const now = new Date(this.deps.now());
    for (const row of listDirectRows(db)) {
      if (row.changeId === null) {
        continue;
      }
      const change = findChangeRow(db, row.changeId);
      const last = lastChangeOf(db, row.name);
      const site = sites.find(({ row: own }) => own?.name === row.name);
      if (change === undefined || change.undoneAt !== null || last?.id !== change.id) {
        const address = serversOf(this.deps).find(({ node }) => node === site?.node)?.address;
        const isBackThere =
          last !== undefined &&
          last.undoneAt === null &&
          address !== undefined &&
          leadsTo(last.after).includes(address);
        saveDirectRow(
          db,
          row,
          isBackThere ? { changeId: last.id } : { changeId: null, choice: "panel", problem: null },
          now,
        );
      } else if (site?.path === "panel" && (change.settledAt?.getTime() ?? 0) <= this.deps.now()) {
        // Changed at the provider's, where this panel sees nothing of it but where the name leads.
        saveDirectRow(db, row, { changeId: null, choice: "panel", problem: null }, now);
      }
    }
  }

  private isLateEnough({ triedAt, problem }: Pick<DirectRow, "triedAt" | "problem">): boolean {
    return problem === null || this.deps.now() - (triedAt?.getTime() ?? 0) >= AGAIN_MS;
  }

  private isToSend(site: Site, node: NodeRow): boolean {
    return (
      isWanted(site, node) &&
      site.obstacle === null &&
      site.path === "panel" &&
      // One that was sent is on its way: resolvers go on saying where it led for a while.
      (site.row === undefined || (site.row.changeId === null && this.isLateEnough(site.row)))
    );
  }

  /** Those this panel sent there and nobody wants there any more, or that nothing there answers on. */
  private toBring(node: NodeRow, sites: readonly Site[], rows: readonly DirectRow[]): string[] {
    return rows
      .filter((row) => row.nodeId === node.id && row.changeId !== null && this.isLateEnough(row))
      .filter(({ name }) => {
        const site = sites.find((one) => one.name === name);
        // A move brings back what it takes along, in its own time.
        return site === undefined || (site.obstacle !== "moving" && !isWanted(site, node));
      })
      .map(({ name }) => name);
  }

  private start(
    node: NodeRow,
    what: "send" | "bring",
    names: readonly string[],
    actorEmail: string | undefined,
  ): void {
    const some = names.slice(0, MAX_TOGETHER);
    const label = some.length === 1 ? (some[0] ?? "") : `${some.length} names`;
    const { id } = this.deps.actions.enqueue({
      type: directActionTypes[what],
      title:
        what === "send"
          ? `Send ${label} straight to ${node.name}`
          : `Bring ${label} back from ${node.name} to this panel's server`,
      actorEmail,
      run: async (ctx: ActionContext) => {
        const asked = { node, names: some, actorEmail: actorEmail ?? null };
        if (what === "send") {
          await sendNames(this.deps, asked, this.probes, ctx);
        } else {
          await bringNames(this.deps, asked, ctx);
        }
      },
    });
    this.working.set(node.id, id);
  }

  /** The names that lead straight to a node because this panel sent them there, among those of services. */
  async sentAmong(node: NodeRow, isAsked: (site: Site) => boolean): Promise<string[]> {
    const sites = await this.sitesOf([node]);
    return sites
      .filter((site) => site.node === node.name && site.row?.changeId != null && isAsked(site))
      .map(({ name }) => name);
  }

  /**
   * Before what answers on these names leaves its server: they lead to this one again, and nobody is sent
   * to the other any more by the time this resolves. Nothing is away meanwhile.
   */
  async bringBack(
    node: NodeRow,
    names: readonly string[],
    actorEmail: string | null,
    ctx: ActionContext,
  ): Promise<void> {
    const until = await bringNames(
      this.deps,
      { node, names, actorEmail },
      {
        id: ctx.id,
        log: (line) => ctx.log(line),
        signal: ctx.signal,
        // These are steps of a move here, which goes on after them and can still be called off.
        phase: () => {},
        commit: () => {},
      },
    );
    const ms = (until?.getTime() ?? 0) - this.deps.now();
    if (ms > 0) {
      ctx.log(
        `Waiting ${Math.ceil(ms / 60_000)} min until nobody is sent straight to ${node.name} any more. The sites go on answering.`,
      );
      await this.rest(ms, ctx.signal);
    }
  }
}

const visitors = new WeakMap<AppDeps, DirectVisitors>();

export function directVisitorsOf(deps: AppDeps): DirectVisitors {
  const known = visitors.get(deps) ?? new DirectVisitors(deps);
  visitors.set(deps, known);
  return known;
}
