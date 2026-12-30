import { REGISTRY_TYPE } from "@opsifier/contract";
import { and, eq, inArray } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { domains, nodeServices, nodes, type ServiceRoute, siteRelays } from "../../core/db/schema";
import type { LinkRelay } from "../../core/link/protocol";
import { listOpenMoves } from "../project-move/repo";
import { listSwitches, passingBy } from "../registry/copies/switches";

export type SiteRelayRow = typeof siteRelays.$inferSelect;

export const listSiteRelays = (db: DbHandle): SiteRelayRow[] => db.select().from(siteRelays).all();

export const routeKey = ({ host, path, wildcard }: Omit<ServiceRoute, "https">): string =>
  `${wildcard ? "*." : ""}${host}${path}`;

/** A service of a node that answers on addresses, and where that node is. */
export interface RelayedService {
  nodeId: string;
  serviceId: string;
  project: string;
  service: string;
  /** What the node says it is. An image registry's route only lets through what Docker asks one. */
  isRegistry: boolean;
  routes: ServiceRoute[];
}

export function listRoutedServices(db: DbHandle): RelayedService[] {
  return db
    .select({
      nodeId: nodeServices.nodeId,
      serviceId: nodeServices.serviceId,
      project: nodeServices.projectName,
      service: nodeServices.name,
      summary: nodeServices.summary,
      routes: nodeServices.routes,
    })
    .from(nodeServices)
    .orderBy(nodeServices.projectName, nodeServices.name)
    .all()
    .flatMap(({ serviceId, summary, ...row }) =>
      serviceId === null || row.routes.length === 0
        ? []
        : [{ ...row, serviceId, isRegistry: summary?.type === REGISTRY_TYPE }],
    );
}

type RelayedHost = LinkRelay["hosts"][number];

/** What one node has to know of the visitors this server passes on to it. */
export function relayedHosts(db: DbHandle, nodeId: string): RelayedHost[] {
  const rows = db
    .select({ host: siteRelays.host, wildcard: siteRelays.wildcard, direct: siteRelays.direct })
    .from(siteRelays)
    .innerJoin(nodeServices, eq(siteRelays.serviceId, nodeServices.serviceId))
    .where(eq(nodeServices.nodeId, nodeId))
    .orderBy(siteRelays.host, siteRelays.wildcard)
    .all();
  const hosts = new Map<string, RelayedHost>();
  for (const row of [...rows, ...hostsOnTheirWay(db, nodeId), ...hostsOfSwitches(db, nodeId)]) {
    const key = `${row.wildcard}|${row.host}`;
    hosts.set(key, { ...row, direct: row.direct || hosts.get(key)?.direct === true });
  }
  return [...hosts.values()];
}

/**
 * Those of the services being moved to a node. It hears of them before it starts anything, so that it
 * never asks for a certificate for a name that still leads to this server.
 */
function hostsOnTheirWay(db: DbHandle, nodeId: string): RelayedHost[] {
  const columns = <T extends typeof domains | typeof siteRelays>({ host, wildcard }: T) => ({
    host,
    wildcard,
  });
  return listOpenMoves(db)
    .filter(({ step, toNode }) => step === "copy" && toNode === nodeId)
    .flatMap(({ projectName, fromNode, services }) =>
      fromNode === null
        ? db
            .select(columns(domains))
            .from(domains)
            .where(
              and(
                eq(domains.projectName, projectName),
                inArray(
                  domains.serviceName,
                  services.map(({ name }) => name),
                ),
              ),
            )
            .all()
        : db
            .select(columns(siteRelays))
            .from(siteRelays)
            .where(
              inArray(
                siteRelays.serviceId,
                services.map(({ id }) => id),
              ),
            )
            .all(),
    )
    .map(({ host, wildcard }) => ({ host, wildcard, direct: false }));
}

/** Those of a registry whose place goes to a copy of it on another server: the same goes for both. */
function hostsOfSwitches(db: DbHandle, nodeId: string): RelayedHost[] {
  const switches = listSwitches(db);
  if (switches.length === 0) {
    return [];
  }
  const nodeOf = new Map(
    db
      .select({ id: nodeServices.serviceId, nodeId: nodeServices.nodeId })
      .from(nodeServices)
      .all()
      .map((row) => [row.id, row.nodeId]),
  );
  return switches
    .filter(
      (one) =>
        // On one server with both of them, a name goes on leading where it led.
        nodeOf.get(one.from.id) !== nodeOf.get(one.to.id) &&
        passingBy(one).some(({ id }) => nodeOf.get(id) === nodeId),
    )
    .flatMap(({ addresses }) => addresses.map(({ host }) => ({ host, wildcard: false, direct: false })));
}

/** A node this server's proxy can pass visitors on to. */
export interface RelayNode {
  id: string;
  /** Where this panel reaches it. */
  address: string;
  /** Where the node says it is, for whoever comes from outside. */
  serverIp: string | null;
  certificate: string;
  /** What was last seen to work. Null for a node whose visitors were never passed on. */
  way: RelayWay | null;
}

/** Straight to its port 443, or through the panel's own link to it. */
export type RelayWay = "direct" | "link";

/** Those that said what they show, and of which it is known where they are. */
export function listRelayNodes(db: DbHandle): RelayNode[] {
  return db
    .select()
    .from(nodes)
    .orderBy(nodes.id)
    .all()
    .flatMap(({ id, address, system, relayCertificate, relayWay }) =>
      address === null || relayCertificate === null
        ? []
        : [
            {
              id,
              address,
              serverIp: system?.serverIp ?? null,
              certificate: relayCertificate,
              way: relayWay,
            },
          ],
    );
}

export function noteRelayWay(db: DbHandle, nodeId: string, way: RelayWay): void {
  db.update(nodes).set({ relayWay: way }).where(eq(nodes.id, nodeId)).run();
}

/** Makes `wanted` the whole list. Says whether that changed anything. */
export function replaceSiteRelays(db: DbHandle, wanted: readonly SiteRelayRow[]): boolean {
  const known = new Map(listSiteRelays(db).map((row) => [routeKey(row), row]));
  const kept = new Set(wanted.map(routeKey));
  let changed = false;
  for (const [key, row] of known) {
    if (!kept.has(key)) {
      changed = true;
      removeSiteRelay(db, row);
    }
  }
  for (const row of wanted) {
    const before = known.get(routeKey(row));
    if (before !== undefined && JSON.stringify(before) === JSON.stringify(row)) {
      continue;
    }
    changed = true;
    saveSiteRelay(db, row);
  }
  return changed;
}

export function saveSiteRelay(db: DbHandle, row: SiteRelayRow): void {
  db.insert(siteRelays)
    .values(row)
    .onConflictDoUpdate({ target: [siteRelays.host, siteRelays.path, siteRelays.wildcard], set: row })
    .run();
}

const removeSiteRelay = (db: DbHandle, { host, path, wildcard }: SiteRelayRow): void => {
  db.delete(siteRelays)
    .where(and(eq(siteRelays.host, host), eq(siteRelays.path, path), eq(siteRelays.wildcard, wildcard)))
    .run();
};

/** Forgets the addresses of services that no longer are on a node: they came back, or are gone. */
export function dropSiteRelaysOf(db: DbHandle, serviceIds: readonly string[]): void {
  if (serviceIds.length > 0) {
    db.delete(siteRelays)
      .where(inArray(siteRelays.serviceId, [...serviceIds]))
      .run();
  }
}
