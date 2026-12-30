import { createHash } from "node:crypto";
import { isIPv6 } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { isValidHostname, isValidRoutePath, type NodeVisitors, type VisitorsPath } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import type { ServiceRoute } from "../../core/db/schema";
import {
  ASKED_THERE_PREFIX,
  BAD_GATEWAY_MIDDLEWARE,
  DEFAULT_PANEL_UPSTREAM_URL,
  REDIRECT_HTTPS_MIDDLEWARE,
  SERVICE_AUTH_PREFIX,
  serviceFileName,
} from "../../core/proxy";
import { dnsAccountsOf } from "../dns/accounts";
import { justMoved, LINGER_MS, sentAway } from "../dns/repo";
import { findNodeService } from "../nodes/directory";
import { nodesOf } from "../nodes/manager";
import { SharedRun } from "../nodes/shared-run";
import { movingOn } from "../project-move/repo";
import { isReservedForPanel } from "../server/panel-host";
import { localRoutes, routesOverlap, sameRoute } from "../service-tabs/domains/repo";
import { qualifiedName } from "../services/compile";
import {
  CERT_RESOLVER,
  type ProxyRouter,
  routeRule,
  sendOnMiddleware,
  wildcardPriority,
} from "../services/compile/domains";
import { exceptionConditions, exceptionRouters } from "../services/compile/exceptions";
import { REGISTRY_ROOT, registryRouteName, registryRule } from "../services/compile/registry";
import { findService } from "../services/repo";
import { getSystemInfo } from "../system/service";
import { soundUsers } from "./basic-auth";
import { type Resolve, resolveHost } from "./dns";
import { LINK_DOOR_PORT, LinkDoor } from "./door";
import { relayIdentity, relayName } from "./identity";
import { askRelay, isRouted, type RelayAnswer } from "./probe";
import {
  listRelayNodes,
  listRoutedServices,
  listSiteRelays,
  noteRelayWay,
  type RelayedService,
  type RelayNode,
  type RelayWay,
  replaceSiteRelays,
  routeKey,
  type SiteRelayRow,
} from "./repo";

/** How this server's proxy reaches each node, in one file of the panel's own. */
const TRANSPORTS_FILE = "_relays.yaml";
const TRANSPORT_PREFIX = "opsifier-relay-";
/**
 * While the panel starts again, or its link to a node does, the visitors it takes there wait for it instead
 * of being told that nothing answers. Traefik only tries again what it could not hand to anybody, so nothing
 * is ever sent twice, and gives up after about ten seconds.
 */
const WAIT_MIDDLEWARE = `${TRANSPORT_PREFIX}wait`;
const WAIT = { retry: { attempts: 10, initialInterval: "800ms" } };
/** A name starts or stops leading here without anybody telling this panel. */
const LOOK_EVERY_MS = 5 * 60_000;
/** When a name is looked up again, after a first time nobody could say anything about it. */
const AGAIN_AT_MS = [5_000, 15_000, 40_000, 90_000];
/** A port is opened or closed, or taken by another program, without anybody telling this panel. */
const ASK_EVERY_MS = 60_000;
/** When a node that let nobody through is asked again, such as one that has just connected. */
const ASK_AGAIN_AT_MS = [2_000, 5_000, 15_000, 30_000];
/** The proxy takes up a new file by itself, a few seconds after it was written. */
const TAKEN_UP = { limitMs: 15_000, askEveryMs: 250 };
/** Names asked at once. */
const LOOKUPS = 10;

const transportName = (nodeId: string): string =>
  `${TRANSPORT_PREFIX}${createHash("sha256").update(nodeId).digest("hex").slice(0, 16)}`;

/** Every direct subdomain of a wildcard's host leads to the same place, so any of them says where. */
const askedName = ({ host, wildcard }: Pick<ServiceRoute, "host" | "wildcard">): string =>
  wildcard ? `opsifier-relay.${host}` : host;

/** As DNS has it. */
const recordOf = ({ host, wildcard }: Pick<ServiceRoute, "host" | "wildcard">): string =>
  `${wildcard ? "*." : ""}${host}`;

/** A node is not asked to check what it sends: this ends up in a rule of this server's proxy. */
const isRoutable = ({ host, path }: ServiceRoute): boolean => isValidHostname(host) && isValidRoutePath(path);

/** Where a name leads. */
interface Lead {
  /** Also while some still come with an answer from before. */
  here: boolean;
  /** Nodes it leads to by itself. */
  nodes: ReadonlySet<string>;
  /** Whether nothing was left unanswered, so that what isn't there is known not to be. */
  complete: boolean;
}

/** Where a node lets visitors in, and which of the two ways leads there. */
interface Entry {
  url: string;
  way: RelayWay;
}

/**
 * The routes of one service of a node, on this server: its visitors go on to the node's own proxy. Those
 * of a name that sends them on to another are sent there from here, before this server's password. The
 * service's own password is asked there. What is said of it here is for this server's gate, which would
 * otherwise only know its own: whom to let through, and which requests need no password of the service's.
 */
export function relayConfig(
  service: RelayedService,
  relays: readonly SiteRelayRow[],
  { url, way }: Entry,
): object {
  const name = qualifiedName(service.project, service.service);
  const routers: Record<string, ProxyRouter> = {};
  const middlewares: Record<string, unknown> = {};
  relays.forEach((relay, index) => {
    const { host, path, wildcard, https } = relay;
    const { redirectTo = null, basicAuth = null } =
      service.routes.find((own) => routeKey(own) === routeKey(relay)) ?? {};
    const sendOn =
      redirectTo !== null && isValidHostname(redirectTo)
        ? sendOnMiddleware(`${name}-${index}`, redirectTo, service.routes)
        : null;
    if (sendOn !== null) {
      middlewares[sendOn.name] = sendOn.definition;
    }
    const chain = [
      ...(sendOn === null ? [] : [sendOn.name]),
      BAD_GATEWAY_MIDDLEWARE,
      ...(way === "link" ? [WAIT_MIDDLEWARE] : []),
    ];
    const routeName = service.isRegistry ? registryRouteName(`${name}-${index}`) : `${name}-${index}`;
    const route = {
      rule: service.isRegistry ? registryRule(host) : routeRule(host, path, wildcard),
      service: name,
      ...(wildcard ? { priority: wildcardPriority(path) } : {}),
    };
    // A registry asks for accesses of its own, which this server's gate leaves to it.
    const users = service.isRegistry ? [] : soundUsers(basicAuth);
    const spared = basicAuth?.spared === true;
    const conditions = users.length === 0 || spared ? [] : exceptionConditions(basicAuth?.exceptions ?? []);
    if (users.length > 0 && (spared || conditions.length > 0)) {
      middlewares[`${SERVICE_AUTH_PREFIX}${name}`] = { basicAuth: { users } };
    }
    const add = (routerName: string, router: ProxyRouter) => {
      routers[routerName] = router;
      if (users.length > 0 && !spared) {
        middlewares[`${ASKED_THERE_PREFIX}${routerName}`] = { basicAuth: { users } };
        Object.assign(routers, exceptionRouters(routerName, router, router.middlewares ?? [], conditions));
      }
    };
    add(`http-${routeName}`, {
      ...route,
      entryPoints: ["web"],
      middlewares: [...(https ? [REDIRECT_HTTPS_MIDDLEWARE] : []), ...chain],
    });
    if (https) {
      add(`https-${routeName}`, {
        ...route,
        entryPoints: ["websecure"],
        middlewares: chain,
        tls: {
          certResolver: relay.certificateResolver ?? CERT_RESOLVER,
          domains: [{ main: wildcard ? `*.${host}` : host }],
        },
      });
    }
  });
  return {
    http: {
      routers,
      ...(Object.keys(middlewares).length > 0 ? { middlewares } : {}),
      services: {
        [name]: {
          loadBalancer: {
            passHostHeader: true,
            serversTransport: transportName(service.nodeId),
            servers: [{ url }],
          },
        },
      },
    },
  };
}

/** Whether a routing file is one of the above, for those found at start. */
export function isRelayConfig(config: unknown): boolean {
  const { http } = (config ?? {}) as { http?: { services?: Record<string, unknown> } };
  return Object.values(http?.services ?? {}).some((service) => {
    const { loadBalancer } = (service ?? {}) as { loadBalancer?: { serversTransport?: unknown } };
    const transport = loadBalancer?.serversTransport;
    return typeof transport === "string" && transport.startsWith(TRANSPORT_PREFIX);
  });
}

/**
 * Passes on to their node the visitors of sites whose names lead to this server: a site keeps its
 * addresses when it moves to another server, and one made on a node can be given a name that leads here.
 * They go from this server's proxy to the node's, each showing the other its certificate. They don't go
 * through the panel, unless its own link is the only way to that node.
 */
export class SiteRelays {
  /** All of these are replaced in tests. */
  resolve: Resolve = resolveHost;
  atSource = (): Resolve => dnsAccountsOf(this.deps).atSource();
  ask = (node: RelayNode, way: RelayWay): Promise<RelayAnswer> => this.goBy(way, node);
  /** Whether this server's proxy knows a route by now. Null when it can't be asked. */
  isRouted = (route: Pick<ServiceRoute, "host" | "wildcard" | "path" | "https">): Promise<boolean | null> =>
    isRouted({ host: askedName(route), path: route.path, https: route.https });
  door: LinkDoor;
  againAtMs: readonly number[] = AGAIN_AT_MS;
  askAgainAtMs: readonly number[] = ASK_AGAIN_AT_MS;
  private readonly looking = new SharedRun(() => this.look());
  private readonly asking = new SharedRun(() => this.askNodes());
  /** What the last answers came to, for each node asked since this process started. */
  private readonly ways = new Map<string, RelayWay | null>();
  private asker: NodeJS.Timeout | undefined;
  private askAgain: NodeJS.Timeout | undefined;
  private unanswering = 0;
  /** What the file of each relayed service last held. Null until the ones on disk were looked at. */
  private written: Map<string, string> | null = null;
  private timer: NodeJS.Timeout | undefined;
  /** Names nothing is known of yet, and since when DNS has had no answer about them. */
  private unanswered: ReadonlyMap<string, number> = new Map();
  private again: NodeJS.Timeout | undefined;
  private stopped = false;
  private unsubscribe: Array<() => void> = [];
  /** Where each name led when they were last asked about. */
  private leads: ReadonlyMap<string, Lead | null> = new Map();
  /** Names about to lead here, with how many wait for each: their visitors are passed on from now on. */
  private readonly expected = new Map<string, number>();

  constructor(private readonly deps: AppDeps) {
    this.door = new LinkDoor(deps);
  }

  boot(): void {
    if (this.deps.docker.kind === "fake") {
      // Nothing simulated has a name that leads anywhere, and nobody is asked about it.
      this.resolve = async () => ({ addresses: [], complete: true });
      this.atSource = () => async () => null;
      this.ask = async () => "ready";
      this.isRouted = async () => null;
    }
    if (listRelayNodes(this.deps.db).some(({ way }) => way === "link")) {
      // Visitors don't wait for the ways to be tried again. What keeps it shut shows when they are.
      this.door.open().catch(() => {});
    }
    const nodes = nodesOf(this.deps);
    this.unsubscribe = [nodes.onRoutes(this.lookNow), nodes.onConnected(this.askNow)];
    this.timer = setInterval(this.lookNow, LOOK_EVERY_MS);
    this.timer.unref();
    this.asker = setInterval(this.askNow, ASK_EVERY_MS);
    this.asker.unref();
    this.lookNow();
    this.askNow();
  }

  /** Goes to a node as its visitors would, the one way or the other. */
  async goBy(way: RelayWay, node: RelayNode): Promise<RelayAnswer> {
    if (way === "direct") {
      return askRelay(this.deps, node);
    }
    await this.door.open();
    const { host, port } = this.door.place;
    return askRelay(this.deps, { ...node, address: host }, port);
  }

  /** Tries again how visitors get to each node. Resolves once that is known. */
  tryWays(): Promise<void> {
    return this.asking.run();
  }

  private readonly askNow = (): void => {
    this.unanswering = 0;
    this.askNodesNow();
  };

  private readonly askNodesNow = (): void => {
    this.tryWays().catch((error: unknown) => {
      this.deps.logger.warn({ err: error }, "Could not try the ways to the nodes");
    });
  };

  /** Asks every node how visitors get to it. One that has just connected may not know this panel yet. */
  private async askNodes(): Promise<void> {
    const nodes = listRelayNodes(this.deps.db);
    const ways = await Promise.all(nodes.map((node) => this.wayTo(node)));
    clearTimeout(this.askAgain);
    const silent = nodes.some(
      ({ id }, index) => ways[index] === null && nodesOf(this.deps).find(id)?.connectedNow === true,
    );
    const wait = silent ? this.askAgainAtMs[this.unanswering] : undefined;
    if (wait !== undefined && !this.stopped) {
      this.unanswering += 1;
      this.askAgain = setTimeout(this.askNodesNow, wait);
      this.askAgain.unref();
    }
  }

  private async works(node: RelayNode, way: RelayWay): Promise<boolean> {
    try {
      return (await this.ask(node, way)) === "ready";
    } catch (error) {
      this.deps.logger.warn({ err: error, node: node.id, way }, "Could not try a way to a node");
      return false;
    }
  }

  /**
   * How visitors get to a node from here, for somebody who waits for the answer: what worked last is enough
   * when it still does. Null when nothing does.
   */
  async wayNow(node: RelayNode): Promise<RelayWay | null> {
    const last = node.way ?? "direct";
    return (await this.works(node, last)) ? last : this.wayTo(node);
  }

  /**
   * The best way to a node, tried now: straight, or else through the panel's link to it. When neither works
   * nothing changes, since what worked last is what is most likely to work again.
   */
  private async wayTo(node: RelayNode): Promise<RelayWay | null> {
    const way = (await this.works(node, "direct"))
      ? "direct"
      : (await this.works(node, "link"))
        ? "link"
        : null;
    if (this.stopped) {
      return way;
    }
    this.ways.set(node.id, way);
    const before = listRelayNodes(this.deps.db).find(({ id }) => id === node.id);
    if (way !== null && before !== undefined && before.way !== way) {
      noteRelayWay(this.deps.db, node.id, way);
      if (way === "link" || before.way !== null) {
        this.deps.logger.info({ node: node.id, way }, "Visitors get to a node another way");
        this.lookNow();
      }
    }
    return way;
  }

  /** What the last try came to, for whoever looks at the server. Null before the first one. */
  visitorsTo(nodeId: string): NodeVisitors | null {
    const way = this.ways.get(nodeId);
    return way === undefined ? null : (way ?? "none");
  }

  /** Where this server's proxy brings the visitors of a node. */
  private entryOf({ address, way }: RelayNode): Entry {
    if (way === "link") {
      const { hostname } = new URL(this.deps.config.panelUpstream ?? DEFAULT_PANEL_UPSTREAM_URL);
      return { url: `https://${hostname}:${LINK_DOOR_PORT}`, way };
    }
    return { url: `https://${isIPv6(address) ? `[${address}]` : address}:443`, way: "direct" };
  }

  private readonly lookNow = (): void => {
    this.refresh().catch((error: unknown) => {
      this.deps.logger.warn({ err: error }, "Could not look at which sites of nodes lead here");
    });
  };

  async shutdown(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.asker);
    clearTimeout(this.again);
    clearTimeout(this.askAgain);
    for (const unsubscribe of this.unsubscribe) {
      unsubscribe();
    }
    await this.door.close();
  }

  /** Looks again at where names lead and brings the proxy in line. Resolves once that is done. */
  refresh(): Promise<void> {
    return this.looking.run();
  }

  /** The way the visitors of a name of a node take, as of the last look. */
  pathOf(nodeId: string, route: Pick<ServiceRoute, "host" | "wildcard">): VisitorsPath {
    const lead = this.leads.get(askedName(route)) ?? null;
    if (lead === null) {
      return "unknown";
    }
    const isThere = lead.nodes.has(nodeId);
    return isThere ? (lead.here ? "changing" : "direct") : lead.here ? "panel" : "elsewhere";
  }

  /**
   * Passes on the visitors of names that are about to lead here, so that the first of them finds something.
   * They are held for until the returned function is called: from then on, only where they lead counts.
   */
  async expect(names: readonly string[]): Promise<() => void> {
    const count = (by: number) => {
      for (const name of names) {
        const left = (this.expected.get(name) ?? 0) + by;
        if (left > 0) {
          this.expected.set(name, left);
        } else {
          this.expected.delete(name);
        }
      }
    };
    count(1);
    try {
      await this.refresh();
      await this.takenUp(new Set(names));
    } catch (error) {
      count(-1);
      throw error;
    }
    return () => count(-1);
  }

  /** Until the proxy passes on the visitors of these names, or it takes longer than it ever should. */
  private async takenUp(names: ReadonlySet<string>): Promise<void> {
    const { db } = this.deps;
    const deadline = performance.now() + TAKEN_UP.limitMs;
    const registries = new Set(
      listRoutedServices(db).flatMap(({ isRegistry, serviceId }) => (isRegistry ? [serviceId] : [])),
    );
    let left = listSiteRelays(db)
      .filter((route) => names.has(recordOf(route)))
      // A registry has no route for anything else.
      .map((route) => (registries.has(route.serviceId) ? { ...route, path: REGISTRY_ROOT } : route));
    while (left.length > 0 && !this.stopped) {
      const known = await Promise.all(left.map((route) => this.isRouted(route)));
      left = left.filter((_, index) => known[index] === false);
      if (left.length === 0 || performance.now() >= deadline) {
        break;
      }
      await sleep(TAKEN_UP.askEveryMs);
    }
    if (left.length > 0) {
      this.deps.logger.warn({ names: left.map(recordOf) }, "The proxy has not taken up where names lead");
    }
  }

  /** The same, when files may have changed without this having written them. */
  rewrite(): Promise<void> {
    this.written = null;
    return this.refresh();
  }

  private async look(): Promise<void> {
    const { db } = this.deps;
    const leads = await this.askDns(listRoutedServices(db));
    this.leads = leads;
    const changed = db.transaction((tx) => replaceSiteRelays(tx, this.choose(tx, leads)));
    if (changed) {
      // A node that hears of a visitor's site before the visitor comes has an answer for them.
      await Promise.all(
        nodesOf(this.deps)
          .connected()
          .map((remote) =>
            remote.sync().catch((error: unknown) => {
              this.deps.logger.warn({ err: error, node: remote.id }, "Could not tell a node what changed");
            }),
          ),
      );
    }
    await this.write();
    this.lookAgainSoon(leads);
  }

  /**
   * The first lookup of a new name can take longer than it is waited for. Until the name is known to lead
   * here, its visitors find nothing, so it does not wait for the next round. One that has no answer for good
   * is left to those rounds after a while.
   */
  private lookAgainSoon(leads: ReadonlyMap<string, Lead | null>): void {
    const now = performance.now();
    const known = new Set(listSiteRelays(this.deps.db).map(askedName));
    this.unanswered = new Map(
      [...leads]
        .filter(([name, lead]) => lead === null && !known.has(name))
        .map(([name]) => [name, this.unanswered.get(name) ?? now]),
    );
    const waits = [...this.unanswered.values()].flatMap((since) => {
      const next = this.againAtMs.find((at) => at > now - since);
      return next === undefined ? [] : [next - (now - since)];
    });
    clearTimeout(this.again);
    if (waits.length > 0 && !this.stopped) {
      this.again = setTimeout(this.lookNow, Math.min(...waits));
      this.again.unref();
    }
  }

  private async askDns(services: readonly RelayedService[]): Promise<Map<string, Lead | null>> {
    const { serverIp } = getSystemInfo(this.deps);
    const places = await Promise.all(
      listRelayNodes(this.deps.db).map(async ({ id, address, serverIp: own }) => {
        const found = (await this.resolve(address))?.addresses ?? [];
        const addresses = new Set([...found, ...(own === null ? [] : [own])]);
        // Two servers can share one address, whose web ports are this one's.
        addresses.delete(serverIp ?? "");
        return { id, addresses };
      }),
    );
    const moved = justMoved(this.deps.db, new Date(this.deps.now()));
    const atSource = this.atSource();
    const routes = services.flatMap((service) => service.routes.filter(isRoutable));
    const names = new Map(routes.map((route) => [askedName(route), recordOf(route)])).entries();
    const leads = new Map<string, Lead | null>();
    const askNext = async (): Promise<void> => {
      for (const [name, record] of names) {
        const { to = null, from = [] } = moved.get(record) ?? {};
        // What this server is told can be an answer from before. So can what brings visitors here.
        const [told, source] = await Promise.all([
          this.resolve(name),
          to === null ? atSource(name) : { addresses: to, complete: true },
        ]);
        const found = (source ?? told)?.addresses ?? [];
        const complete = told?.complete === true && source?.complete !== false;
        const here = serverIp !== null && [...found, ...from, ...(told?.addresses ?? [])].includes(serverIp);
        // Half an answer can say that a name leads here, never that it doesn't.
        const unknown = !here && !complete;
        const nodes = places.filter(({ addresses }) => found.some((one) => addresses.has(one)));
        leads.set(name, unknown ? null : { here, nodes: new Set(nodes.map(({ id }) => id)), complete });
      }
    };
    await Promise.all(Array.from({ length: LOOKUPS }, askNext));
    return leads;
  }

  /**
   * The addresses to pass on. One this server answers itself is never among them, and between two services
   * that claim the same one, whoever has it keeps it.
   */
  private choose(db: DbHandle, leads: ReadonlyMap<string, Lead | null>): SiteRelayRow[] {
    const known = new Map(listSiteRelays(db).map((row) => [`${row.serviceId}|${routeKey(row)}`, row]));
    const claims = listRoutedServices(db).flatMap((service) =>
      service.routes.filter(isRoutable).map((route) => ({
        service,
        route,
        row: known.get(`${service.serviceId}|${routeKey(route)}`),
      })),
    );
    const rank = ({ row }: { row?: SiteRelayRow }) => (row === undefined ? 2 : row.moved ? 0 : 1);
    claims.sort((a, b) => rank(a) - rank(b));

    // A service that is only on its way to this server leaves its addresses where they are.
    const { passing } = movingOn(db, null);
    const taken: Array<Omit<ServiceRoute, "https"> & { project: string | null }> = localRoutes(db).filter(
      ({ project, service }) => !passing.has(`${project}/${service}`),
    );
    const { serverIp } = getSystemInfo(this.deps);
    const since = new Date(this.deps.now() - LINGER_MS);
    const away = serverIp === null ? new Set<string>() : sentAway(db, serverIp, since);
    const chosen: SiteRelayRow[] = [];
    for (const { service, route, row } of claims) {
      const record = recordOf(route);
      // While nobody can say where a name leads, what was so stays so.
      const lead = leads.get(askedName(route)) ?? null;
      // One that came here with its service is kept, whatever is said of it, until it surely leads to its own
      // server and to no other. One with a resolver of its own has it written nowhere else.
      const isGone =
        lead?.complete === true &&
        !lead.here &&
        lead.nodes.size === 1 &&
        lead.nodes.has(service.nodeId) &&
        row?.certificateResolver == null;
      const here =
        this.expected.has(record) ||
        (row !== undefined && away.has(record) && lead?.nodes.has(service.nodeId) === true) ||
        (row?.moved === true && !isGone) ||
        (lead === null ? row !== undefined : lead.here);
      const isTaken = taken.some(
        (held) => routesOverlap(held, route) && (sameRoute(held, route) || held.project !== service.project),
      );
      if (!here || isTaken || isReservedForPanel(this.deps, route.host, route.wildcard)) {
        continue;
      }
      taken.push({ ...route, project: service.project });
      const { host, path, wildcard, https } = route;
      chosen.push({
        host,
        path,
        wildcard,
        https,
        serviceId: service.serviceId,
        certificateResolver: row?.certificateResolver ?? null,
        moved: row?.moved ?? false,
        direct: lead?.nodes.has(service.nodeId) === true || (lead?.complete !== true && row?.direct === true),
        createdAt: row?.createdAt ?? new Date(this.deps.now()),
      });
    }
    return chosen;
  }

  /** Brings the routing files in line with the addresses to pass on. */
  private async write(): Promise<void> {
    const { db, proxy } = this.deps;
    const nodes = listRelayNodes(db);
    const written = this.written ?? (await this.onDisk());
    this.written = written;
    await this.writeTransports(nodes, written);

    const relays = listSiteRelays(db);
    const wanted = new Set<string>();
    for (const service of listRoutedServices(db)) {
      const own = relays.filter(({ serviceId }) => serviceId === service.serviceId);
      const node = nodes.find(({ id }) => id === service.nodeId);
      if (own.length === 0 || node === undefined) {
        continue;
      }
      const file = serviceFileName(service.project, service.service);
      const config = relayConfig(service, own, this.entryOf(node));
      const text = JSON.stringify(config);
      wanted.add(file);
      // It may have come back to this server since it was read, and its file with it.
      if (written.get(file) !== text && this.isStillThere(service)) {
        await proxy.writeService(service.project, service.service, config);
        written.set(file, text);
      }
    }
    for (const file of [...written.keys()]) {
      if (file !== TRANSPORTS_FILE && !wanted.has(file)) {
        await this.drop(file);
        written.delete(file);
      }
    }
  }

  private isStillThere({ project, service, serviceId }: RelayedService): boolean {
    const { db } = this.deps;
    return (
      findNodeService(db, project, service)?.serviceId === serviceId &&
      (findService(db, project, service) === undefined ||
        movingOn(db, null).passing.has(`${project}/${service}`))
    );
  }

  /** A service that is nowhere any more also loses what was exempted for it from the server's password. */
  private async drop(file: string): Promise<void> {
    const { db, proxy } = this.deps;
    await proxy.discardWhen(file, isRelayConfig);
    const [project = "", service = ""] = file.replace(/\.yaml$/, "").split("__");
    if (
      findNodeService(db, project, service) === undefined &&
      findService(db, project, service) === undefined
    ) {
      await proxy.removeService(project, service);
    }
  }

  private async writeTransports(
    nodes: ReturnType<typeof listRelayNodes>,
    written: Map<string, string>,
  ): Promise<void> {
    const { proxy } = this.deps;
    if (nodes.length === 0) {
      await proxy.removeOwnFile(TRANSPORTS_FILE);
      written.delete(TRANSPORTS_FILE);
      return;
    }
    const own = relayIdentity(this.deps);
    const config = {
      http: {
        serversTransports: Object.fromEntries(
          nodes.map(({ id, certificate }) => [
            transportName(id),
            {
              serverName: relayName(id),
              rootCAs: [certificate],
              certificates: [{ certFile: own.certificate, keyFile: own.key }],
              // What a site upgrades to, such as a WebSocket, does not go over HTTP/2.
              disableHTTP2: true,
            },
          ]),
        ),
        // Here whether or not a route takes it today: Traefik drops a route that names one it doesn't know.
        middlewares: { [WAIT_MIDDLEWARE]: WAIT },
      },
    };
    const text = JSON.stringify(config);
    if (written.get(TRANSPORTS_FILE) !== text) {
      await proxy.writeOwnFile(TRANSPORTS_FILE, config);
      written.set(TRANSPORTS_FILE, text);
    }
  }

  private async onDisk(): Promise<Map<string, string>> {
    const files = await this.deps.proxy.readAll();
    return new Map(files.filter(({ config }) => isRelayConfig(config)).map(({ file }) => [file, ""]));
  }
}

const relays = new WeakMap<AppDeps, SiteRelays>();

export function siteRelaysOf(deps: AppDeps): SiteRelays {
  const known = relays.get(deps) ?? new SiteRelays(deps);
  relays.set(deps, known);
  return known;
}
