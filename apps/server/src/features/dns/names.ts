import { isIP } from "node:net";
import { type DnsName, type DnsNameDetail, type DnsNameList, MAIN_NODE } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { customDomains } from "../../core/db/schema";
import { listNodeRows } from "../nodes/repo";
import { readPanelDomain } from "../server/panel-host";
import { type RouteClaim, routesByService } from "../service-tabs/domains/repo";
import { siteRelaysOf } from "../site-relay/panel";
import { listRoutedServices } from "../site-relay/repo";
import { getSystemInfo } from "../system/service";
import { dnsAccountsOf, saidByProvider } from "./accounts";
import { DnsError } from "./provider";
import {
  addressesOf,
  fingerprint,
  followedBy,
  keptFor,
  leadsTo,
  lockOf,
  type OpenZone,
  zoneOf,
} from "./records";
import { type AccountRow, listAccountRows } from "./repo";

export interface Server {
  /** `main`, or the name of a node. */
  node: string;
  address: string;
}

/** Something this panel answers on a name with. */
export interface Answering {
  /** Null for a custom destination, or for the panel's own address. */
  project: string | null;
  service: string | null;
  /** Null for the panel's own server. */
  node: string | null;
}

export const recordNameOf = ({ host, wildcard }: Pick<RouteClaim, "host" | "wildcard">): string =>
  `${wildcard ? "*." : ""}${host}`;

/** The servers of this panel a name can lead to. One that shares the panel's address is reached through it. */
export function serversOf(deps: AppDeps): Server[] {
  const { serverIp } = getSystemInfo(deps);
  return [
    ...(serverIp === null ? [] : [{ node: MAIN_NODE, address: serverIp }]),
    ...listNodeRows(deps.db).flatMap(({ name, system }) => {
      const address = system?.serverIp ?? null;
      return address === null || address === serverIp ? [] : [{ node: name, address }];
    }),
  ];
}

/** Every name something here answers on, over HTTPS or not, with what does. */
export function answeredNames(db: DbHandle): Map<string, { by: Answering[]; https: boolean }> {
  const nodes = new Map(listNodeRows(db).map(({ id, name }) => [id, name]));
  const found = new Map<string, { by: Answering[]; https: boolean }>();
  const add = (route: Pick<RouteClaim, "host" | "wildcard">, https: boolean, one: Answering) => {
    const name = recordNameOf(route);
    const known = found.get(name) ?? { by: [], https: false };
    known.https ||= https;
    if (!known.by.some(({ project, service }) => project === one.project && service === one.service)) {
      known.by.push(one);
    }
    found.set(name, known);
  };
  const { customDomain } = readPanelDomain(db);
  if (customDomain !== null) {
    add({ host: customDomain, wildcard: false }, true, { project: null, service: null, node: null });
  }
  for (const { https, ...route } of db.select().from(customDomains).all()) {
    add(route, https, { project: null, service: null, node: null });
  }
  for (const [key, routes] of routesByService(db)) {
    const [project = "", service = ""] = key.split("/");
    for (const route of routes) {
      add(route, route.https, { project, service, node: null });
    }
  }
  for (const { project, service, nodeId, routes } of listRoutedServices(db)) {
    for (const route of routes) {
      add(route, route.https, { project, service, node: nodes.get(nodeId) ?? null });
    }
  }
  return found;
}

/** Where DNS says a name leads, for one no account holds. Null when that is not known. */
export const asker =
  (deps: AppDeps) =>
  async (name: string): Promise<string[] | null> => {
    const answer = await siteRelaysOf(deps).resolve(name);
    return answer === null || (answer.addresses.length === 0 && !answer.complete) ? null : answer.addresses;
  };

export interface Place {
  deps: AppDeps;
  zones: readonly OpenZone[];
  answered: ReturnType<typeof answeredNames>;
  servers: readonly Server[];
}

/** How many names in a row can each take after the next. */
const MAX_FOLLOWED = 8;

/** Whether a name takes after another, by one CNAME or alias after the other. */
function takesAfter(name: string, other: string, zones: readonly OpenZone[], depth = 0): boolean {
  const open = zoneOf(name, zones);
  if (open === null || depth === MAX_FOLLOWED) {
    return false;
  }
  return leadsTo(followedBy(name, open).sets).some(
    (target) => isIP(target) === 0 && (target === other || takesAfter(target, other, zones, depth + 1)),
  );
}

/**
 * Those that go wherever this name goes, among the names something here answers on: they take after it by a
 * CNAME or an alias, or it is the wildcard whose record answers for them.
 */
export const followersOf = (
  name: string,
  open: OpenZone,
  answered: Place["answered"],
  zones: readonly OpenZone[] = [open],
): string[] =>
  [...answered.keys()]
    .filter(
      (one) =>
        one !== name &&
        ((name.startsWith("*.") &&
          one.endsWith(name.slice(1)) &&
          zoneOf(one, [open]) !== null &&
          followedBy(one, open).follows === name) ||
          takesAfter(one, name, zones)),
    )
    .sort();

export async function describeName(
  { deps, zones, answered, servers }: Place,
  name: string,
  open: OpenZone,
): Promise<DnsName> {
  const followed = followedBy(name, open);
  const by = answered.get(name)?.by ?? [];
  const lock = lockOf(name, open);
  // A zone the domain doesn't use says nothing of where it leads.
  const addresses =
    lock === "not_in_charge"
      ? await asker(deps)(name.startsWith("*.") ? `opsifier.${name.slice(2)}` : name)
      : await addressesOf(followed.sets, zones, asker(deps));
  const reached = (addresses ?? []).map((address) => servers.find((one) => one.address === address)?.node);
  const [server = null] = new Set(reached).size === 1 ? reached : [];
  const isServed =
    server === MAIN_NODE ? by.length > 0 : server !== null && by.some(({ node }) => node === server);
  return {
    name,
    zone: open.zone.name,
    account: open.accountId,
    state:
      addresses === null ? "unknown" : addresses.length === 0 ? "nowhere" : isServed ? "here" : "elsewhere",
    leadsTo: lock === "not_in_charge" ? (addresses ?? []) : leadsTo(followed.sets),
    server,
    follows: followed.follows,
    answered: by.length > 0,
    services: by.flatMap(({ project, service, node }) =>
      project === null || service === null ? [] : [{ project, service, node }],
    ),
    locked: lock,
    seen: fingerprint(name, followed),
  };
}

const openZone = async (
  deps: AppDeps,
  row: AccountRow,
  zone: OpenZone["zone"],
  fresh: boolean,
): Promise<OpenZone> => ({
  accountId: row.id,
  zone,
  records: await dnsAccountsOf(deps).records(row, zone.id, fresh),
});

/** Every zone the accounts hold, and those that could not be read. */
export async function readZones(
  deps: AppDeps,
): Promise<{ zones: OpenZone[]; problems: DnsNameList["problems"] }> {
  const problems: DnsNameList["problems"] = [];
  const read = await Promise.all(
    listAccountRows(deps.db).flatMap((row) =>
      row.zones.map(async (zone) => {
        try {
          return await openZone(deps, row, zone, false);
        } catch (error) {
          if (!(error instanceof DnsError)) {
            throw error;
          }
          problems.push({ account: row.id, zone: zone.name, message: error.message });
          return null;
        }
      }),
    ),
  );
  return { zones: read.filter((zone) => zone !== null), problems };
}

export async function listNames(deps: AppDeps): Promise<DnsNameList> {
  const { zones, problems } = await readZones(deps);
  const place: Place = { deps, zones, answered: answeredNames(deps.db), servers: serversOf(deps) };
  const names = await Promise.all(
    [...place.answered.keys()].flatMap((name) => {
      const open = zoneOf(name, zones);
      return open === null ? [] : [describeName(place, name, open)];
    }),
  );
  return {
    names: names.sort((a, b) => a.name.localeCompare(b.name)),
    servers: [...place.servers],
    problems,
  };
}

export interface LookedAt {
  row: AccountRow;
  open: OpenZone;
  place: Place;
  name: DnsName;
}

/** One name as its zone holds it at this moment. Null when no account holds a zone for it. */
export async function lookAt(deps: AppDeps, name: string): Promise<LookedAt | null> {
  const held = zoneOf(
    name,
    listAccountRows(deps.db).flatMap((row) => row.zones.map((zone) => ({ row, zone }))),
  );
  if (held === null) {
    return null;
  }
  // Its domain may have gone to other name servers, or come from them, since the account was last checked.
  const zone = await dnsAccountsOf(deps).whoIsInCharge(held.row, held.zone);
  const open = await saidByProvider(() => openZone(deps, held.row, zone, true));
  const place: Place = { deps, zones: [open], answered: answeredNames(deps.db), servers: serversOf(deps) };
  return { row: held.row, open, place, name: await describeName(place, name, open) };
}

export const toDetail = ({ name, open, place }: LookedAt): DnsNameDetail => ({
  ...name,
  servers: [...place.servers],
  keptFor: keptFor(followedBy(name.name, open).sets, open),
  followers: followersOf(name.name, open, place.answered),
});
