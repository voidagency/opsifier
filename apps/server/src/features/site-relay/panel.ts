import { createHash } from "node:crypto";
import { isIPv6 } from "node:net";
import { isValidHostname, isValidRoutePath } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import type { ServiceRoute } from "../../core/db/schema";
import { BAD_GATEWAY_MIDDLEWARE, REDIRECT_HTTPS_MIDDLEWARE, serviceFileName } from "../../core/proxy";
import { dnsAccountsOf } from "../dns/accounts";
import { justMoved } from "../dns/repo";
import { findNodeService } from "../nodes/directory";
import { nodesOf } from "../nodes/manager";
import { SharedRun } from "../nodes/shared-run";
import { movingOn } from "../project-move/repo";
import { isReservedForPanel } from "../server/panel-host";
import { localRoutes, routesOverlap, sameRoute } from "../service-tabs/domains/repo";
import { qualifiedName } from "../services/compile";
import { CERT_RESOLVER, routeRule, sendOnMiddleware, wildcardPriority } from "../services/compile/domains";
import { findService } from "../services/repo";
import { getSystemInfo } from "../system/service";
import { type Resolve, resolveHost } from "./dns";
import { relayIdentity, relayName } from "./identity";
import { askRelay, type RelayAnswer } from "./probe";
import {
  listRelayNodes,
  listRoutedServices,
  listSiteRelays,
  type RelayedService,
  type RelayNode,
  replaceSiteRelays,
  routeKey,
  type SiteRelayRow,
} from "./repo";

/** How this server's proxy reaches each node, in one file of the panel's own. */
const TRANSPORTS_FILE = "_relays.yaml";
const TRANSPORT_PREFIX = "opsifier-relay-";
/** A name starts or stops leading here without anybody telling this panel. */
const LOOK_EVERY_MS = 5 * 60_000;
/** When a name is looked up again, after a first time nobody could say anything about it. */
const AGAIN_AT_MS = [5_000, 15_000, 40_000, 90_000];
/** Names asked at once. */
const LOOKUPS = 10;

const transportName = (nodeId: string): string =>
  `${TRANSPORT_PREFIX}${createHash("sha256").update(nodeId).digest("hex").slice(0, 16)}`;

/** Every direct subdomain of a wildcard's host leads to the same place, so any of them says where. */
const askedName = ({ host, wildcard }: Pick<ServiceRoute, "host" | "wildcard">): string =>
  wildcard ? `opsifier-relay.${host}` : host;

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

/**
 * The routes of one service of a node, on this server: its visitors go on to the node's own proxy. Those
 * of a name that sends them on to another are sent there from here, before this server's password.
 */
export function relayConfig(
  service: RelayedService,
  relays: readonly SiteRelayRow[],
  address: string,
): object {
  const name = qualifiedName(service.project, service.service);
  const routers: Record<string, unknown> = {};
  const middlewares: Record<string, unknown> = {};
  relays.forEach((relay, index) => {
    const { host, path, wildcard, https } = relay;
    const { redirectTo = null } = service.routes.find((own) => routeKey(own) === routeKey(relay)) ?? {};
    const sendOn =
      redirectTo !== null && isValidHostname(redirectTo)
        ? sendOnMiddleware(`${name}-${index}`, redirectTo, service.routes)
        : null;
    if (sendOn !== null) {
      middlewares[sendOn.name] = sendOn.definition;
    }
    const chain = [...(sendOn === null ? [] : [sendOn.name]), BAD_GATEWAY_MIDDLEWARE];
    const route = {
      rule: routeRule(host, path, wildcard),
      service: name,
      ...(wildcard ? { priority: wildcardPriority(path) } : {}),
    };
    routers[`http-${name}-${index}`] = {
      ...route,
      entryPoints: ["web"],
      middlewares: [...(https ? [REDIRECT_HTTPS_MIDDLEWARE] : []), ...chain],
    };
    if (https) {
      routers[`https-${name}-${index}`] = {
        ...route,
        entryPoints: ["websecure"],
        middlewares: chain,
        tls: {
          certResolver: relay.certificateResolver ?? CERT_RESOLVER,
          domains: [{ main: wildcard ? `*.${host}` : host }],
        },
      };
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
            servers: [{ url: `https://${isIPv6(address) ? `[${address}]` : address}:443` }],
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
 * They go from this server's proxy to the node's, each showing the other its certificate, and don't go
 * through the panel.
 */
export class SiteRelays {
  /** All four are replaced in tests. */
  resolve: Resolve = resolveHost;
  atSource = (): Resolve => dnsAccountsOf(this.deps).atSource();
  ask = (node: RelayNode): Promise<RelayAnswer> => askRelay(this.deps, node);
  againAtMs: readonly number[] = AGAIN_AT_MS;
  private readonly looking = new SharedRun(() => this.look());
  /** What the file of each relayed service last held. Null until the ones on disk were looked at. */
  private written: Map<string, string> | null = null;
  private timer: NodeJS.Timeout | undefined;
  /** Names nothing is known of yet, and since when DNS has had no answer about them. */
  private unanswered: ReadonlyMap<string, number> = new Map();
  private again: NodeJS.Timeout | undefined;
  private stopped = false;
  private unsubscribe = () => {};

  constructor(private readonly deps: AppDeps) {}

  boot(): void {
    if (this.deps.docker.kind === "fake") {
      // Nothing simulated has a name that leads anywhere, and nobody is asked about it.
      this.resolve = async () => ({ addresses: [], complete: true });
      this.atSource = () => async () => null;
      this.ask = async () => "ready";
    }
    this.unsubscribe = nodesOf(this.deps).onRoutes(this.lookNow);
    this.timer = setInterval(this.lookNow, LOOK_EVERY_MS);
    this.timer.unref();
    this.lookNow();
  }

  private readonly lookNow = (): void => {
    this.refresh().catch((error: unknown) => {
      this.deps.logger.warn({ err: error }, "Could not look at which sites of nodes lead here");
    });
  };

  async shutdown(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.again);
    this.unsubscribe();
  }

  /** Looks again at where names lead and brings the proxy in line. Resolves once that is done. */
  refresh(): Promise<void> {
    return this.looking.run();
  }

  /** The same, when files may have changed without this having written them. */
  rewrite(): Promise<void> {
    this.written = null;
    return this.refresh();
  }

  private async look(): Promise<void> {
    const { db } = this.deps;
    const leads = await this.askDns(listRoutedServices(db));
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
    const names = new Map(
      routes.map((route) => [askedName(route), `${route.wildcard ? "*." : ""}${route.host}`]),
    ).entries();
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
    const chosen: SiteRelayRow[] = [];
    for (const { service, route, row } of claims) {
      // While nobody can say where a name leads, what was so stays so.
      const lead = leads.get(askedName(route)) ?? null;
      const here = row?.moved === true || (lead === null ? row !== undefined : lead.here);
      const isTaken = taken.some(
        (held) => routesOverlap(held, route) && (sameRoute(held, route) || held.project !== service.project),
      );
      if (!here || isTaken || isReservedForPanel(this.deps, route.host, route.wildcard)) {
        continue;
      }
      taken.push({ ...route, project: service.project });
      chosen.push({
        ...route,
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
      const config = relayConfig(service, own, node.address);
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
