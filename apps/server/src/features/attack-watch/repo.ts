import { asc, desc, gte, lt, max } from "drizzle-orm";
import type { Db, DbHandle } from "../../core/db";
import { attackAlerts } from "../../core/db/schema";
import { getSetting, putSetting } from "../system/repo";
import type { SeenAlert } from "./alerts";

const SETTING = "attack_watch";
/** A server under a storm keeps the newest of what it saw, and a page that still opens. */
const MAX_ALERTS = 20_000;

/** Since when attacks are watched for on this server. Null while they are not, which is how it starts. */
export function watchedSince(db: DbHandle): Date | null {
  const stored = getSetting(db, SETTING) as { since?: unknown } | null | undefined;
  const at = typeof stored?.since === "string" ? Date.parse(stored.since) : Number.NaN;
  return Number.isNaN(at) ? null : new Date(at);
}

export function setWatched(db: DbHandle, since: Date | null, now: Date): void {
  putSetting(db, SETTING, { since: since?.toISOString() ?? null }, now);
}

export function addAlerts(db: Db, alerts: readonly SeenAlert[], keepFrom: Date): void {
  db.transaction((tx) => {
    for (const alert of alerts) {
      tx.insert(attackAlerts).values(alert).onConflictDoNothing().run();
    }
    tx.delete(attackAlerts).where(lt(attackAlerts.at, keepFrom)).run();
    const oldest = tx
      .select({ id: attackAlerts.id })
      .from(attackAlerts)
      .orderBy(desc(attackAlerts.id))
      .limit(1)
      .offset(MAX_ALERTS - 1)
      .get();
    if (oldest !== undefined) {
      tx.delete(attackAlerts).where(lt(attackAlerts.id, oldest.id)).run();
    }
  });
}

export const newestAlertAt = (db: DbHandle): Date | null =>
  db
    .select({ at: max(attackAlerts.at) })
    .from(attackAlerts)
    .get()?.at ?? null;

/** What was seen since then, oldest first. */
export const listAlerts = (db: DbHandle, from: Date): SeenAlert[] =>
  db.select().from(attackAlerts).where(gte(attackAlerts.at, from)).orderBy(asc(attackAlerts.at)).all();

export const forgetAlerts = (db: DbHandle): void => {
  db.delete(attackAlerts).run();
};
