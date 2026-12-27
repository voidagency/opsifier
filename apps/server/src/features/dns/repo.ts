import type { DnsZone } from "@opsifier/contract";
import { and, asc, desc, eq, gt, isNotNull } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { dnsAccounts, dnsChanges } from "../../core/db/schema";

export type AccountRow = typeof dnsAccounts.$inferSelect;
export type ChangeRow = typeof dnsChanges.$inferSelect;

/** What the page shows of what was changed. Older ones stay in the database. */
const MAX_LISTED = 200;

export const listAccountRows = (db: DbHandle): AccountRow[] =>
  db.select().from(dnsAccounts).orderBy(asc(dnsAccounts.name)).all();

export const findAccountRow = (db: DbHandle, id: string): AccountRow | undefined =>
  db.select().from(dnsAccounts).where(eq(dnsAccounts.id, id)).get();

export const findAccountByName = (db: DbHandle, name: string): AccountRow | undefined =>
  db.select().from(dnsAccounts).where(eq(dnsAccounts.name, name)).get();

export const insertAccount = (db: DbHandle, row: AccountRow): AccountRow =>
  db.insert(dnsAccounts).values(row).returning().get();

export const updateAccountRow = (
  db: DbHandle,
  id: string,
  change: Partial<Omit<AccountRow, "id">>,
): AccountRow | undefined =>
  db.update(dnsAccounts).set(change).where(eq(dnsAccounts.id, id)).returning().get();

export function deleteAccountRow(db: DbHandle, id: string): void {
  db.delete(dnsAccounts).where(eq(dnsAccounts.id, id)).run();
}

export function saveReading(
  db: DbHandle,
  id: string,
  reading: { zones?: DnsZone[]; lastCheckAt: Date; lastCheckError: string | null },
): AccountRow | undefined {
  return updateAccountRow(db, id, reading);
}

/** Newest first. */
export const listChangeRows = (db: DbHandle): ChangeRow[] =>
  db.select().from(dnsChanges).orderBy(desc(dnsChanges.seq)).limit(MAX_LISTED).all();

export const findChangeRow = (db: DbHandle, id: string): ChangeRow | undefined =>
  db.select().from(dnsChanges).where(eq(dnsChanges.id, id)).get();

/** The last one of a name, which is the only one that can still be put back. */
export const lastChangeOf = (db: DbHandle, name: string): ChangeRow | undefined =>
  db.select().from(dnsChanges).where(eq(dnsChanges.name, name)).orderBy(desc(dnsChanges.seq)).limit(1).get();

export function insertChange(db: DbHandle, row: Omit<ChangeRow, "seq">): void {
  db.insert(dnsChanges).values(row).run();
}

export function updateChange(
  db: DbHandle,
  id: string,
  change: Partial<Pick<ChangeRow, "appliedAt" | "settledAt" | "undoneAt">>,
): void {
  db.update(dnsChanges).set(change).where(eq(dnsChanges.id, id)).run();
}

/** For one the provider did not take. */
export function deleteChange(db: DbHandle, id: string): void {
  db.delete(dnsChanges).where(eq(dnsChanges.id, id)).run();
}

export interface JustMoved {
  /** Where the name leads by now. Null when nobody could say. */
  to: string[] | null;
  /** Where those who looked it up before can still be sent. */
  from: string[];
}

/**
 * For how long a server still sees to the visitors of a name this panel sent to another one. Some of those
 * who look names up for others keep an answer for longer than it says.
 */
export const LINGER_MS = 24 * 60 * 60_000;

/** The names this panel sent away from an address since then, and has not brought back. */
export function sentAway(db: DbHandle, address: string, since: Date): Set<string> {
  const rows = db
    .select({
      affected: dnsChanges.affected,
      addressesBefore: dnsChanges.addressesBefore,
      addresses: dnsChanges.addresses,
    })
    .from(dnsChanges)
    .where(gt(dnsChanges.appliedAt, since))
    .orderBy(asc(dnsChanges.seq))
    .all();
  const names = new Set<string>();
  for (const { affected, addressesBefore, addresses } of rows) {
    for (const name of affected) {
      if (addresses?.includes(address) === true) {
        names.delete(name);
      } else if (addressesBefore?.includes(address) === true) {
        names.add(name);
      }
    }
  }
  return names;
}

/** The names this panel has just sent somewhere, while an answer from before may still be remembered. */
export function justMoved(db: DbHandle, now: Date): Map<string, JustMoved> {
  const rows = db
    .select({
      affected: dnsChanges.affected,
      addressesBefore: dnsChanges.addressesBefore,
      addresses: dnsChanges.addresses,
    })
    .from(dnsChanges)
    .where(and(gt(dnsChanges.settledAt, now), isNotNull(dnsChanges.appliedAt)))
    .orderBy(asc(dnsChanges.seq))
    .all();
  const names = new Map<string, JustMoved>();
  for (const { affected, addressesBefore, addresses } of rows) {
    for (const name of affected) {
      const earlier = names.get(name);
      const from = [...(earlier?.from ?? []), ...(earlier?.to ?? []), ...(addressesBefore ?? [])];
      names.set(name, { to: addresses, from });
    }
  }
  return names;
}
