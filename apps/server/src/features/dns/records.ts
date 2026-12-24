import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { type DnsLock, type DnsRecordLine, type DnsZone, dnsLeadingTypes } from "@opsifier/contract";
import type { RecordSet } from "./provider";

/** How long a new record may be kept by whoever looked it up. Short, so that it can be put back. */
export const TTL_SECONDS = 300;
/** What Route 53 answers for a record that takes after one of its own services. */
const ALIAS_TTL_SECONDS = 60;
/** For a zone that doesn't say how long a missing name may be remembered. */
const DEFAULT_ABSENCE_SECONDS = 900;
/** One name taking after another, and that one after a third. */
const MAX_NAMES_FOLLOWED = 8;

/** A zone as it was just read. */
export interface OpenZone {
  accountId: string;
  zone: DnsZone;
  records: ReadonlyMap<string, readonly RecordSet[]>;
}

export function byName(records: readonly RecordSet[]): ReadonlyMap<string, readonly RecordSet[]> {
  const found = new Map<string, RecordSet[]>();
  for (const record of records) {
    const known = found.get(record.name);
    if (known === undefined) {
      found.set(record.name, [record]);
    } else {
      known.push(record);
    }
  }
  return found;
}

const withoutWildcard = (name: string): string => (name.startsWith("*.") ? name.slice(2) : name);

const isIn = (name: string, zone: string): boolean => {
  const host = withoutWildcard(name);
  return host === zone || host.endsWith(`.${zone}`);
};

const isLeading = ({ type }: RecordSet): boolean => dnsLeadingTypes.some((leading) => leading === type);

const rankOf = ({ inCharge }: DnsZone): number => (inCharge === true ? 0 : inCharge === null ? 1 : 2);

/** The zone to change for a name: one the domain uses if there is one, and then the closest. */
export function zoneOf<T extends { zone: DnsZone }>(name: string, zones: readonly T[]): T | null {
  const [first] = zones
    .filter(({ zone }) => isIn(name, zone.name))
    .sort((a, b) => rankOf(a.zone) - rankOf(b.zone) || b.zone.name.length - a.zone.name.length);
  return first ?? null;
}

export interface Followed {
  /** The records that say where the name leads. */
  sets: readonly RecordSet[];
  /** The wildcard they belong to. Null when they are the name's own, or there are none. */
  follows: string | null;
}

/**
 * What answers for a name: its own records, or those of the closest wildcard above it. A name that has
 * any record of its own, were it only for mail, gets nothing from a wildcard.
 */
export function followedBy(name: string, { zone, records }: OpenZone): Followed {
  const own = records.get(name);
  if (own !== undefined) {
    return { sets: own.filter(isLeading), follows: null };
  }
  let parent = withoutWildcard(name);
  while (parent !== zone.name && parent.includes(".")) {
    parent = parent.slice(parent.indexOf(".") + 1);
    const wildcard = `*.${parent}`;
    const above = records.get(wildcard);
    if (above !== undefined) {
      return { sets: above.filter(isLeading), follows: wildcard };
    }
  }
  return { sets: [], follows: null };
}

/** Its own records among those that say where it leads: what a change takes out. */
export const ownRecords = (name: string, { records }: OpenZone): RecordSet[] =>
  (records.get(name) ?? []).filter(isLeading);

/** Addresses, or the names it takes after. */
export const leadsTo = (sets: readonly RecordSet[]): string[] =>
  [
    ...new Set(
      sets.flatMap(({ type, values, alias }) =>
        alias !== null
          ? [alias]
          : type === "CNAME"
            ? values.map((value) => value.replace(/\.$/, "").toLowerCase())
            : values,
      ),
    ),
  ].sort();

/** Whether another set of name servers was given everything under a name of this zone, this one included. */
function isGivenAway(name: string, { zone, records }: OpenZone): boolean {
  let host = withoutWildcard(name);
  while (host !== zone.name && host.includes(".")) {
    if (records.get(host)?.some(({ type }) => type === "NS") === true) {
      return true;
    }
    host = host.slice(host.indexOf(".") + 1);
  }
  return false;
}

/** Why a change of that name would be refused, or would lead nobody anywhere. */
export function lockOf(name: string, open: OpenZone): DnsLock | null {
  if (open.zone.inCharge === false || isGivenAway(name, open)) {
    return "not_in_charge";
  }
  if (open.zone.inCharge === null) {
    return "not_known";
  }
  return ownRecords(name, open).some(({ routed }) => routed) ? "routing_policy" : null;
}

/** How long whoever just asked where a name leads may go on with that answer. */
export function keptFor(sets: readonly RecordSet[], { zone, records }: OpenZone): number {
  if (sets.length > 0) {
    return Math.max(...sets.map(({ ttl }) => ttl ?? ALIAS_TTL_SECONDS));
  }
  const soa = records.get(zone.name)?.find(({ type }) => type === "SOA");
  const minimum = Number(soa?.values[0]?.trim().split(/\s+/)[6]);
  return soa?.ttl == null || !Number.isInteger(minimum)
    ? DEFAULT_ABSENCE_SECONDS
    : Math.min(soa.ttl, minimum);
}

const lineOf = ({ type, ttl, values, alias }: RecordSet): DnsRecordLine => ({
  type,
  values: alias === null ? values : [alias],
  ttl,
});

/** What records say, in an order that doesn't depend on how they were read. */
export const toLines = (sets: readonly RecordSet[]): DnsRecordLine[] =>
  sets
    .map(lineOf)
    .map((line) => ({ ...line, values: [...line.values].sort() }))
    .sort((a, b) => a.type.localeCompare(b.type));

/** Whether they say the same, however each was written. */
export const sameRecords = (a: readonly RecordSet[], b: readonly RecordSet[]): boolean =>
  JSON.stringify(toLines(a)) === JSON.stringify(toLines(b));

/** Stands for where a name led when it was looked at. */
export function fingerprint(name: string, { sets, follows }: Followed): string {
  return createHash("sha256")
    .update(JSON.stringify([name, follows, toLines(sets)]))
    .digest("hex")
    .slice(0, 32);
}

/** The same zone once these are gone and those are there. */
export function afterChange(
  open: OpenZone,
  name: string,
  { remove, create }: { remove: readonly RecordSet[]; create: readonly RecordSet[] },
): OpenZone {
  const kept = (open.records.get(name) ?? []).filter((set) => !remove.includes(set));
  const own = [...kept, ...create];
  const records = new Map(open.records);
  if (own.length === 0) {
    records.delete(name);
  } else {
    records.set(name, own);
  }
  return { ...open, records };
}

/** Where a name ends up, going through the names it takes after. Null when that can't be told. */
export async function addressesOf(
  sets: readonly RecordSet[],
  zones: readonly OpenZone[],
  resolve: (name: string) => Promise<string[] | null>,
  depth = 0,
): Promise<string[] | null> {
  const found = await Promise.all(
    leadsTo(sets).map(async (target) => {
      if (isIP(target) !== 0) {
        return [target];
      }
      const open = zoneOf(target, zones);
      // What the domain really answers is what counts: a zone it doesn't use says nothing of it.
      if (open === null || lockOf(target, open) === "not_in_charge" || depth === MAX_NAMES_FOLLOWED) {
        return resolve(target);
      }
      return addressesOf(followedBy(target, open).sets, zones, resolve, depth + 1);
    }),
  );
  return found.includes(null) ? null : [...new Set(found.flatMap((addresses) => addresses ?? []))].sort();
}
