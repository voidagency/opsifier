import { resolveNs } from "node:dns/promises";
import {
  type CreateDnsAccountFields,
  type DnsAccount,
  type DnsAccountList,
  type DnsZone,
  dnsActionTypes,
  type UpdateDnsAccountFields,
} from "@opsifier/contract";
import { nanoid } from "nanoid";
import type { AppDeps } from "../../core/context";
import { AppError, badRequest, conflict, notFound } from "../../core/errors";
import type { Resolve } from "../site-relay/dns";
import { DnsError, type DnsErrorKind, type DnsProvider, type Zone } from "./provider";
import { byName, type OpenZone, zoneOf } from "./records";
import {
  type AccountRow,
  deleteAccountRow,
  findAccountByName,
  findAccountRow,
  insertAccount,
  listAccountRows,
  saveReading,
  updateAccountRow,
} from "./repo";
import { Route53 } from "./route53";
import { atServers, delegatedTo } from "./source";

/** Long enough for a page and what it asks next to read a zone once. A change always reads it again. */
const READING_KEPT_MS = 20_000;
const SEAL_CONTEXT = "dns-account";

const sealContext = (id: string): string => `${SEAL_CONTEXT}:${id}`;

/** What an account's key opens, and who answers for a domain. Replaced in tests. */
export interface DnsAccess {
  open(account: { accessKeyId: string; secretAccessKey: string; zoneIds: readonly string[] }): DnsProvider;
  /** The name servers a domain uses. Null when nobody could say. */
  nameServers(domain: string): Promise<string[] | null>;
  /** Asks these servers themselves where names lead. */
  atServers(nameServers: readonly string[]): Resolve;
}

const NO_SERVERS = new Set(["ENOTFOUND", "ENODATA"]);

/** As whoever looks names up for this server remembers it: for a network that lets nobody ask further. */
async function rememberedServers(domain: string): Promise<string[] | null> {
  try {
    return (await resolveNs(domain)).map((server) => server.replace(/\.$/, "").toLowerCase()).sort();
  } catch (error) {
    return NO_SERVERS.has((error as NodeJS.ErrnoException).code ?? "") ? [] : null;
  }
}

const realAccess: DnsAccess = {
  open: ({ zoneIds, ...key }) => new Route53({ key, zoneIds }),
  nameServers: async (domain) => (await delegatedTo(domain)) ?? (await rememberedServers(domain)),
  atServers,
};

export interface DnsTiming {
  /** Between two looks at whether something has come through. */
  askEveryMs: number;
  /** How long the provider's own servers are waited for. */
  spreadLimitMs: number;
  /** When certificates are asked for, once a name leads here. */
  certificateAskedAtMs: readonly number[];
  certificateLimitMs: number;
}

interface Kept {
  at: number;
  records: Promise<OpenZone["records"]>;
}

/** The accounts of one panel, and what was just read of their zones. */
export class DnsAccounts {
  access: DnsAccess = realAccess;
  /** Shorter in tests. */
  timing: DnsTiming = {
    askEveryMs: 3000,
    spreadLimitMs: 3 * 60_000,
    certificateAskedAtMs: [0, 60_000, 120_000],
    certificateLimitMs: 170_000,
  };
  private readonly kept = new Map<string, Kept>();

  constructor(private readonly deps: AppDeps) {}

  providerOf(row: AccountRow): DnsProvider {
    return this.access.open({
      accessKeyId: row.accessKeyId,
      secretAccessKey: this.deps.secrets.unseal(row.sealedSecret, sealContext(row.id)),
      zoneIds: row.zoneIds,
    });
  }

  /** Reads the records of a zone, or gives those read a moment ago when that will do. */
  async records(row: AccountRow, zoneId: string, fresh = false): Promise<OpenZone["records"]> {
    const key = `${row.id}|${zoneId}`;
    const known = this.kept.get(key);
    if (!fresh && known !== undefined && performance.now() - known.at < READING_KEPT_MS) {
      return known.records;
    }
    const reading: Kept = {
      at: performance.now(),
      records: this.providerOf(row).records(zoneId).then(byName),
    };
    this.kept.set(key, reading);
    reading.records.catch(() => {
      if (this.kept.get(key) === reading) {
        this.kept.delete(key);
      }
    });
    return reading.records;
  }

  /** Once an account changed, or something was written with it. */
  forget(accountId: string): void {
    for (const key of this.kept.keys()) {
      if (key.startsWith(`${accountId}|`)) {
        this.kept.delete(key);
      }
    }
  }

  /** The zones a key reaches, each with whether the domain uses it. Its records are read as well: that is a right of its own. */
  async survey(provider: DnsProvider): Promise<DnsZone[]> {
    const zones = await provider.zones();
    if (zones.length === 0) {
      throw new DnsError("not_found", "This key reaches no public zone.");
    }
    const [first] = zones as [Zone];
    await provider.records(first.id);
    return Promise.all(zones.map((zone) => this.describe(zone)));
  }

  /** Asks again whether the domain of a zone uses it, and keeps the answer. */
  async whoIsInCharge(row: AccountRow, zone: DnsZone): Promise<DnsZone> {
    const now = await this.describe(zone);
    if (JSON.stringify(now) !== JSON.stringify(zone)) {
      const { db } = this.deps;
      const zones = findAccountRow(db, row.id)?.zones ?? [];
      updateAccountRow(db, row.id, { zones: zones.map((one) => (one.id === now.id ? now : one)) });
    }
    return now;
  }

  /**
   * Where names lead according to the servers of their own zone, for one round of questions: which zones
   * are in charge is only asked once. Null for a name no account holds, or when they don't say.
   */
  atSource(): Resolve {
    const zones = listAccountRows(this.deps.db).flatMap((row) => row.zones.map((zone) => ({ row, zone })));
    const asked = new Map<string, Promise<Resolve | null>>();
    const open = async (row: AccountRow, zone: DnsZone): Promise<Resolve | null> => {
      const { inCharge, nameServers } = await this.whoIsInCharge(row, zone);
      return inCharge === true ? this.access.atServers(nameServers) : null;
    };
    return async (host) => {
      const held = zoneOf(host, zones);
      if (held === null) {
        return null;
      }
      const servers = asked.get(held.zone.id) ?? open(held.row, held.zone);
      asked.set(held.zone.id, servers);
      return (await servers)?.(host) ?? null;
    };
  }

  private async describe({ id, name, nameServers }: Zone): Promise<DnsZone> {
    const used = await this.access.nameServers(name);
    const others = (used ?? []).filter((server) => !nameServers.includes(server));
    return {
      id,
      name,
      nameServers,
      inCharge: used === null ? null : used.length > 0 && others.length === 0,
      otherNameServers: others,
    };
  }
}

const known = new WeakMap<AppDeps, DnsAccounts>();

export function dnsAccountsOf(deps: AppDeps): DnsAccounts {
  const accounts = known.get(deps) ?? new DnsAccounts(deps);
  known.set(deps, accounts);
  return accounts;
}

const API_CODES: Record<DnsErrorKind, { status: 400 | 409 | 503; code: string }> = {
  key: { status: 400, code: "dns_key_refused" },
  denied: { status: 409, code: "dns_denied" },
  not_found: { status: 409, code: "dns_no_such_zone" },
  changed: { status: 409, code: "dns_records_changed" },
  too_many: { status: 409, code: "dns_too_many" },
  unreachable: { status: 503, code: "dns_unreachable" },
  failed: { status: 409, code: "dns_failed" },
};

/** What a provider answered, as the API says it. Anything else goes on as it is. */
export function toApiError(error: unknown): unknown {
  if (!(error instanceof DnsError)) {
    return error;
  }
  const { status, code } = API_CODES[error.kind];
  return new AppError(status, code, error.message, undefined, undefined, { said: error.message });
}

export async function saidByProvider<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toApiError(error);
  }
}

function toAccount(row: AccountRow): DnsAccount {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    accessKeyId: row.accessKeyId,
    zoneIds: row.zoneIds,
    zones: row.zones,
    lastCheckAt: row.lastCheckAt?.toISOString() ?? null,
    lastCheckError: row.lastCheckError,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const listAccounts = (deps: AppDeps): DnsAccountList => ({
  accounts: listAccountRows(deps.db).map(toAccount),
});

function requireAccount(deps: AppDeps, id: string): AccountRow {
  const row = findAccountRow(deps.db, id);
  if (row === undefined) {
    throw notFound("This DNS account does not exist.");
  }
  return row;
}

function assertNameFree(deps: AppDeps, name: string, ownId?: string): void {
  const holder = findAccountByName(deps.db, name);
  if (holder !== undefined && holder.id !== ownId) {
    throw conflict("name_taken", "Another DNS account has this name.", { name: "Already taken" });
  }
}

/** Two accounts over one zone would each keep their own idea of what it holds. */
function assertZonesFree(deps: AppDeps, zones: readonly DnsZone[], ownId?: string): void {
  for (const row of listAccountRows(deps.db)) {
    const shared =
      row.id === ownId ? undefined : zones.find(({ id }) => row.zones.some((zone) => zone.id === id));
    if (shared !== undefined) {
      throw conflict(
        "dns_zone_taken",
        `The account ${row.name} already holds the zone ${shared.name}.`,
        undefined,
        { account: row.name, zone: shared.name },
      );
    }
  }
}

const record = (deps: AppDeps, title: string, actorEmail: string): void => {
  deps.actions.record({ type: dnsActionTypes.account, title, actorEmail });
};

/** Nothing is kept of a key that doesn't work. */
export async function createAccount(
  deps: AppDeps,
  { secretAccessKey, ...fields }: CreateDnsAccountFields,
  actorEmail: string,
): Promise<DnsAccount> {
  assertNameFree(deps, fields.name);
  const accounts = dnsAccountsOf(deps);
  const zones = await saidByProvider(() =>
    accounts.survey(accounts.access.open({ ...fields, secretAccessKey })),
  );
  assertNameFree(deps, fields.name);
  assertZonesFree(deps, zones);
  const id = nanoid();
  const now = new Date(deps.now());
  const row = insertAccount(deps.db, {
    id,
    ...fields,
    sealedSecret: deps.secrets.seal(secretAccessKey, sealContext(id)),
    zones,
    lastCheckAt: now,
    lastCheckError: null,
    createdAt: now,
    updatedAt: now,
  });
  record(deps, `Connect the DNS account ${row.name}`, actorEmail);
  return toAccount(row);
}

/** The same holds for one that takes another's place: until it works, the one before stays. */
export async function updateAccount(
  deps: AppDeps,
  id: string,
  { secretAccessKey, ...fields }: UpdateDnsAccountFields,
  actorEmail: string,
): Promise<DnsAccount> {
  const row = requireAccount(deps, id);
  assertNameFree(deps, fields.name, id);
  if (secretAccessKey === undefined && fields.accessKeyId !== row.accessKeyId) {
    throw badRequest("validation_failed", "Some fields need attention.", {
      secretAccessKey: "Another access key has a secret of its own",
    });
  }
  const accounts = dnsAccountsOf(deps);
  const secret = secretAccessKey ?? deps.secrets.unseal(row.sealedSecret, sealContext(id));
  const zones = await saidByProvider(() =>
    accounts.survey(accounts.access.open({ ...fields, secretAccessKey: secret })),
  );
  assertNameFree(deps, fields.name, id);
  assertZonesFree(deps, zones, id);
  const now = new Date(deps.now());
  const updated = updateAccountRow(deps.db, id, {
    ...fields,
    sealedSecret: deps.secrets.seal(secret, sealContext(id)),
    zones,
    lastCheckAt: now,
    lastCheckError: null,
    updatedAt: now,
  });
  accounts.forget(id);
  record(deps, `Change the DNS account ${fields.name}`, actorEmail);
  return toAccount(updated ?? requireAccount(deps, id));
}

/** Reads its zones again. What goes wrong is kept with it, for whoever looks next. */
export async function checkAccount(deps: AppDeps, id: string): Promise<DnsAccount> {
  const row = requireAccount(deps, id);
  const accounts = dnsAccountsOf(deps);
  accounts.forget(id);
  const lastCheckAt = new Date(deps.now());
  try {
    const zones = await accounts.survey(accounts.providerOf(row));
    return toAccount(saveReading(deps.db, id, { zones, lastCheckAt, lastCheckError: null }) ?? row);
  } catch (error) {
    if (!(error instanceof DnsError)) {
      throw error;
    }
    return toAccount(saveReading(deps.db, id, { lastCheckAt, lastCheckError: error.message }) ?? row);
  }
}

/** The records it wrote stay as they are, and can no longer be put back from here. */
export function removeAccount(deps: AppDeps, id: string, actorEmail: string): void {
  const row = requireAccount(deps, id);
  deleteAccountRow(deps.db, id);
  dnsAccountsOf(deps).forget(id);
  record(deps, `Remove the DNS account ${row.name}`, actorEmail);
}
