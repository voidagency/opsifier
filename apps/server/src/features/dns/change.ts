import { setTimeout as sleep } from "node:timers/promises";
import {
  type DnsChange,
  type DnsChangeList,
  type DnsLock,
  type DnsTarget,
  dnsActionTypes,
  MAIN_NODE,
} from "@opsifier/contract";
import { nanoid } from "nanoid";
import type { ActionContext, ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { type AppError, badRequest, conflict, forbidden, notFound } from "../../core/errors";
import { panelNames } from "../server/panel-host";
import { siteRelaysOf } from "../site-relay/panel";
import { dnsAccountsOf } from "./accounts";
import { certificateDesk } from "./certificates";
import { answeredNames, asker, followersOf, type LookedAt, lookAt, type Server, serversOf } from "./names";
import { DnsError, type RecordSet } from "./provider";
import {
  addressesOf,
  afterChange,
  followedBy,
  keptFor,
  leadsTo,
  type OpenZone,
  ownRecords,
  sameRecords,
  TTL_SECONDS,
  toLines,
} from "./records";
import {
  type AccountRow,
  type ChangeRow,
  deleteChange,
  findAccountRow,
  findChangeRow,
  insertChange,
  lastChangeOf,
  listChangeRows,
  updateChange,
} from "./repo";

/** Clocks differ, and whoever keeps an answer rounds. */
const MARGIN_MS = 60_000;

export interface Requester {
  actorEmail: string | undefined;
  /** Whether a person is signed in, rather than a program holding a key. */
  isPerson: boolean;
}

async function requireName(deps: AppDeps, name: string): Promise<LookedAt> {
  const looked = await lookAt(deps, name);
  if (looked === null) {
    throw notFound("No connected DNS account holds a zone for this name.");
  }
  return looked;
}

const changedMeanwhile = (name: string): AppError =>
  conflict(
    "dns_records_changed",
    `The records of ${name} are not what they were when this was asked. Look at them again.`,
    undefined,
    { said: `The records of ${name} are not what they were when this was asked.` },
  );

function refusalOf(lock: DnsLock, { zone }: OpenZone, name: string): AppError {
  switch (lock) {
    case "not_in_charge": {
      const servers = zone.otherNameServers.join(", ");
      return conflict(
        "dns_not_in_charge",
        servers === ""
          ? `Another zone answers for ${name}: a change in ${zone.name} would have no effect.`
          : `${zone.name} uses other name servers (${servers}): a change here would have no effect.`,
        undefined,
        { zone: zone.name, servers: servers === "" ? "—" : servers },
      );
    }
    case "not_known":
      return conflict(
        "dns_not_known",
        `Nobody could say which name servers ${zone.name} uses, so nothing was changed. Try again in a moment.`,
        undefined,
        { zone: zone.name },
      );
    default:
      return conflict(
        "dns_routing_policy",
        `${name} has several records among which Route 53 picks one for each visitor. Change it there.`,
        undefined,
        { name },
      );
  }
}

function assertChangeable({ name, open }: LookedAt, seen?: string): void {
  if (name.locked !== null) {
    throw refusalOf(name.locked, open, name.name);
  }
  if (seen !== undefined && seen !== name.seen) {
    throw changedMeanwhile(name.name);
  }
}

/** Where to, and whether something there answers on that name: a node only has its own sites. */
function targetOf(
  deps: AppDeps,
  { name, open, place }: LookedAt,
  to: DnsTarget,
): Server | { address: string } {
  if ("address" in to) {
    return { address: to.address };
  }
  const server = serversOf(deps).find(({ node }) => node === to.node);
  if (server === undefined) {
    throw badRequest(
      "dns_unknown_server",
      `This panel knows no address for the server ${to.node}.`,
      undefined,
      {
        server: to.node,
      },
    );
  }
  const names = [name.name, ...followersOf(name.name, open, place.answered)];
  const isThere = names.some((one) => place.answered.get(one)?.by.some(({ node }) => node === server.node));
  if (server.node !== MAIN_NODE && !isThere) {
    throw conflict(
      "dns_not_answered_there",
      `Nothing on ${server.node} answers on ${name.name}. The panel's own server passes visitors on to any of them.`,
      undefined,
      { server: server.node, name: name.name },
    );
  }
  return server;
}

/** A key held by a program sends to this panel what this panel answers on, and one name at a time. */
function assertWithinReach({ name }: LookedAt, to: DnsTarget, { isPerson }: Requester): void {
  if (!isPerson && ("address" in to || !name.answered || name.name.startsWith("*."))) {
    throw forbidden(
      "session_required",
      "With an API key, a name can only be sent to this panel's servers, one name at a time, and only when something here answers on it.",
    );
  }
}

/** The panel would no longer be found, and nobody could put the name back from it. */
function assertPanelStays(
  deps: AppDeps,
  after: OpenZone,
  name: string,
  addresses: readonly string[] | null,
): void {
  const main = serversOf(deps).find(({ node }) => node === MAIN_NODE);
  const taken = panelNames(deps).find((own) => own === name || followedBy(own, after).follows === name);
  if (
    taken !== undefined &&
    (addresses === null || main === undefined || !addresses.includes(main.address))
  ) {
    throw conflict(
      "dns_panel_name",
      `${taken} is this panel's own address: it can only lead to its server.`,
      undefined,
      {
        name: taken,
      },
    );
  }
}

interface Wanted {
  type: string;
  title: string;
  /** What the name is to have in place of what it has. */
  records: (looked: LookedAt) => readonly RecordSet[];
  undoes: ChangeRow | null;
}

export async function startPoint(
  deps: AppDeps,
  name: string,
  { to, seen }: { to: DnsTarget; seen?: string },
  by: Requester,
): Promise<ActionRow> {
  const looked = await requireName(deps, name);
  assertWithinReach(looked, to, by);
  assertChangeable(looked, seen);
  const target = targetOf(deps, looked, to);
  const provider = dnsAccountsOf(deps).providerOf(looked.row);
  const label = "node" in target && target.node !== MAIN_NODE ? target.node : "this panel";
  return start(deps, looked, by, {
    type: dnsActionTypes.point,
    title: `Point ${name} to ${"node" in target ? label : target.address}`,
    records: ({ open }) => {
      const ttl = Math.min(TTL_SECONDS, ...ownRecords(name, open).map((set) => set.ttl ?? TTL_SECONDS));
      return [provider.addressRecord(name, target.address, ttl)];
    },
    undoes: null,
  });
}

/** Why a change can't be put back from here. Null when it can, as far as this panel knows. */
function whyKept(deps: AppDeps, row: ChangeRow): AppError | null {
  if (row.undoneAt !== null) {
    return conflict("dns_already_undone", "This change was already put back.");
  }
  if (lastChangeOf(deps.db, row.name)?.id !== row.id) {
    return conflict("dns_changed_later", `${row.name} was changed again since. Put that change back first.`);
  }
  if (row.accountId === null || findAccountRow(deps.db, row.accountId) === undefined) {
    return conflict("dns_account_gone", "The DNS account this was changed with is no longer connected.");
  }
  return null;
}

export async function startUndo(deps: AppDeps, id: string, by: Requester): Promise<ActionRow> {
  const row = findChangeRow(deps.db, id);
  if (row === undefined) {
    throw notFound("This change does not exist.");
  }
  const refusal = whyKept(deps, row);
  if (refusal !== null) {
    throw refusal;
  }
  const looked = await requireName(deps, row.name);
  assertChangeable(looked);
  if (looked.open.zone.id !== row.zoneId || !sameRecords(ownRecords(row.name, looked.open), row.after)) {
    throw changedMeanwhile(row.name);
  }
  return start(deps, looked, by, {
    type: dnsActionTypes.undo,
    title: `Put ${row.name} back to ${row.ledTo.join(", ") || "no record"}`,
    records: () => row.before,
    undoes: row,
  });
}

/** What would come of it, worked out before anything is asked of the provider. */
async function foresee(deps: AppDeps, { name, open, place }: LookedAt, records: readonly RecordSet[]) {
  const remove = ownRecords(name.name, open);
  const after = afterChange(open, name.name, { remove, create: records });
  const before = followedBy(name.name, open).sets;
  const { sets } = followedBy(name.name, after);
  const [addressesBefore, addresses] = await Promise.all([
    addressesOf(before, [open], asker(deps)),
    addressesOf(sets, [after], asker(deps)),
  ]);
  assertPanelStays(deps, after, name.name, addresses);
  const followers = [open, after].flatMap((zone) => followersOf(name.name, zone, place.answered));
  const affected = [...new Set([name.name, ...followers])];
  return { remove, before, sets, addressesBefore, addresses, affected };
}

async function start(deps: AppDeps, looked: LookedAt, by: Requester, wanted: Wanted): Promise<ActionRow> {
  await foresee(deps, looked, wanted.records(looked));
  return deps.actions.enqueue({
    type: wanted.type,
    title: wanted.title,
    actorEmail: by.actorEmail,
    run: (ctx) => perform(deps, ctx, looked, wanted, by.actorEmail ?? null),
  });
}

async function perform(
  deps: AppDeps,
  ctx: ActionContext,
  asked: LookedAt,
  wanted: Wanted,
  actorEmail: string | null,
): Promise<void> {
  const { name } = asked.name;
  ctx.phase("dns-check");
  const looked = await requireName(deps, name);
  // Neither what was agreed to nor what it replaces may have changed while this waited its turn.
  assertChangeable(looked, asked.name.seen);
  const create = wanted.records(looked);
  const foreseen = await foresee(deps, looked, create);
  const from = followedBy(name, looked.open);
  ctx.log(
    from.sets.length === 0
      ? `${name} has no record in ${looked.open.zone.name}.`
      : `${name} leads to ${leadsTo(from.sets).join(", ")}${from.follows === null ? "" : `, like ${from.follows}`}.`,
  );
  if (sameRecords(foreseen.remove, create)) {
    ctx.log("It already has the record asked for: nothing to change there.");
    ctx.commit();
  } else {
    ctx.phase("dns-write");
    ctx.signal.throwIfAborted();
    const told = await write(deps, ctx, looked, { ...foreseen, create, undoes: wanted.undoes, actorEmail });
    ctx.phase("dns-spread");
    await waitForServers(deps, ctx, looked.row, told);
  }
  ctx.phase("dns-serve");
  await serve(deps, ctx, foreseen.affected, foreseen.addresses);
}

/** Answers with what the provider calls the change. Null when it took it and could not say so. */
async function write(
  deps: AppDeps,
  ctx: ActionContext,
  { row, open, name }: LookedAt,
  change: Awaited<ReturnType<typeof foresee>> & {
    create: readonly RecordSet[];
    undoes: ChangeRow | null;
    actorEmail: string | null;
  },
): Promise<string | null> {
  const { db } = deps;
  const accounts = dnsAccountsOf(deps);
  const { remove, create, before } = change;
  const keptMs = keptFor(before, open) * 1000 + MARGIN_MS;
  const id = nanoid();
  const now = new Date(deps.now());
  insertChange(db, {
    id,
    accountId: row.id,
    zoneId: open.zone.id,
    zoneName: open.zone.name,
    name: name.name,
    affected: change.affected,
    before: [...remove],
    after: [...create],
    ledTo: leadsTo(before),
    leadsTo: leadsTo(change.sets),
    addressesBefore: change.addressesBefore,
    addresses: change.addresses,
    settledAt: new Date(now.getTime() + keptMs),
    actionId: ctx.id,
    actorEmail: change.actorEmail,
    createdAt: now,
    appliedAt: null,
    undoneAt: null,
  });
  let told: string | null = null;
  try {
    told = await accounts.providerOf(row).change(open.zone.id, { remove, create });
  } catch (error) {
    const taken = await isTaken(deps, row, open, name.name, create, error);
    if (taken === null) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)} Nobody knows whether it changed the records: look at them again.`,
      );
    }
    if (!taken) {
      deleteChange(db, id);
      throw error;
    }
  } finally {
    accounts.forget(row.id);
  }
  ctx.commit();
  const appliedAt = new Date(deps.now());
  updateChange(db, id, { appliedAt, settledAt: new Date(appliedAt.getTime() + keptMs) });
  if (change.undoes !== null) {
    updateChange(db, change.undoes.id, { undoneAt: appliedAt });
  }
  ctx.log(
    `${name.name} now leads to ${leadsTo(change.sets).join(", ") || "nowhere"}. Whoever looked it up before can be sent where it led for ${Math.ceil((keptMs - MARGIN_MS) / 60_000)} min more.`,
  );
  return told;
}

/** A provider that did not answer may have done what it was asked. Null when that can't be found out. */
async function isTaken(
  deps: AppDeps,
  row: AccountRow,
  open: OpenZone,
  name: string,
  create: readonly RecordSet[],
  error: unknown,
): Promise<boolean | null> {
  if (!(error instanceof DnsError) || error.kind !== "unreachable") {
    return false;
  }
  try {
    const records = await dnsAccountsOf(deps).records(row, open.zone.id, true);
    return sameRecords(ownRecords(name, { ...open, records }), create);
  } catch {
    return null;
  }
}

async function waitForServers(
  deps: AppDeps,
  ctx: ActionContext,
  row: AccountRow,
  told: string | null,
): Promise<void> {
  const accounts = dnsAccountsOf(deps);
  const { askEveryMs, spreadLimitMs } = accounts.timing;
  const provider = accounts.providerOf(row);
  const deadline = performance.now() + spreadLimitMs;
  while (told !== null && performance.now() < deadline) {
    await sleep(askEveryMs, undefined, { signal: ctx.signal });
    if (await provider.settled(told, ctx.signal).catch(() => false)) {
      ctx.log("Every server of the zone answers with it.");
      return;
    }
  }
  ctx.log("Not every server of the zone is known to answer with it yet. That usually takes under a minute.");
}

/** What has to follow here: whose visitors are passed on, and the certificates of the names that came. */
async function serve(
  deps: AppDeps,
  ctx: ActionContext,
  names: readonly string[],
  addresses: readonly string[] | null,
): Promise<void> {
  await siteRelaysOf(deps).refresh();
  const server = serversOf(deps).find(({ address }) => addresses?.includes(address) === true);
  if (server === undefined) {
    ctx.log("It does not lead to a server of this panel: there is nothing more to do here.");
    return;
  }
  const answered = answeredNames(deps.db);
  const hosts = names.filter(
    (name) =>
      !name.startsWith("*.") &&
      answered.get(name)?.https === true &&
      (server.node === MAIN_NODE || answered.get(name)?.by.some(({ node }) => node === server.node) === true),
  );
  if (hosts.length === 0) {
    ctx.log("Nothing here answers on it over HTTPS: no certificate to ask for.");
    return;
  }
  await certificateDesk(deps, server.node).obtain(hosts, ctx);
}

function toChange(deps: AppDeps, row: ChangeRow): DnsChange {
  return {
    id: row.id,
    name: row.name,
    zone: row.zoneName,
    before: toLines(row.before),
    after: toLines(row.after),
    from: row.ledTo,
    to: row.leadsTo,
    changedBy: row.actorEmail,
    changedAt: (row.appliedAt ?? row.createdAt).toISOString(),
    actionId: row.actionId,
    undone: row.undoneAt !== null,
    canUndo: whyKept(deps, row) === null,
  };
}

export const listChanges = (deps: AppDeps): DnsChangeList => ({
  changes: listChangeRows(deps.db).map((row) => toChange(deps, row)),
});
