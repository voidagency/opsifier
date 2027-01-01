import { MAX_OUTSIDE_READINGS } from "@opsifier/contract";
import { and, asc, count, desc, eq, inArray, lt, lte, max } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { outsidePrograms, outsideReadings, outsideSites } from "../../core/db/schema";

export type SiteRow = typeof outsideSites.$inferSelect;
export type ReadingRow = typeof outsideReadings.$inferSelect;

export const listSites = (db: DbHandle): SiteRow[] =>
  db.select().from(outsideSites).orderBy(asc(outsideSites.name)).all();

export const countSites = (db: DbHandle): number =>
  db.select({ sites: count() }).from(outsideSites).get()?.sites ?? 0;

export const findSite = (db: DbHandle, id: string): SiteRow | undefined =>
  db.select().from(outsideSites).where(eq(outsideSites.id, id)).get();

export const findSiteNamed = (db: DbHandle, name: string): SiteRow | undefined =>
  db.select().from(outsideSites).where(eq(outsideSites.name, name)).get();

/** The one that has waited longest for its turn. */
export const nextDueSite = (db: DbHandle, now: Date): SiteRow | undefined =>
  db
    .select()
    .from(outsideSites)
    .where(lte(outsideSites.nextAt, now))
    .orderBy(asc(outsideSites.nextAt), asc(outsideSites.id))
    .limit(1)
    .get();

/** Whether something on its own server puts new versions of it online. */
export const hasProgram = (db: DbHandle, id: string): boolean =>
  db
    .select({ id: outsidePrograms.siteId })
    .from(outsidePrograms)
    .where(eq(outsidePrograms.siteId, id))
    .get() !== undefined;

export const addSite = (db: DbHandle, row: SiteRow): SiteRow =>
  db.insert(outsideSites).values(row).returning().get();

export const changeSite = (db: DbHandle, id: string, changes: Partial<Omit<SiteRow, "id">>): void => {
  db.update(outsideSites).set(changes).where(eq(outsideSites.id, id)).run();
};

export const dropSite = (db: DbHandle, id: string): void => {
  db.delete(outsideSites).where(eq(outsideSites.id, id)).run();
};

export const lastReading = (db: DbHandle, siteId: string): ReadingRow | undefined =>
  listReadings(db, siteId, { limit: 1 })[0];

/** The last of each site, by the site's id. */
export function lastReadings(db: DbHandle): Map<string, ReadingRow> {
  const newest = db
    .select({ id: max(outsideReadings.id) })
    .from(outsideReadings)
    .groupBy(outsideReadings.siteId);
  const rows = db.select().from(outsideReadings).where(inArray(outsideReadings.id, newest)).all();
  return new Map(rows.map((row) => [row.siteId, row]));
}

/** Newest first, from before one of them when `before` says which. */
export const listReadings = (
  db: DbHandle,
  siteId: string,
  { limit, before }: { limit: number; before?: number | undefined },
): ReadingRow[] =>
  db
    .select()
    .from(outsideReadings)
    .where(
      and(
        eq(outsideReadings.siteId, siteId),
        before === undefined ? undefined : lt(outsideReadings.id, before),
      ),
    )
    .orderBy(desc(outsideReadings.id))
    .limit(limit)
    .all();

/** Adds what was found, and lets go of the oldest once there is more than is kept. */
export function addReading(db: DbHandle, row: typeof outsideReadings.$inferInsert): ReadingRow {
  const added = db.insert(outsideReadings).values(row).returning().get();
  const oldest = db
    .select({ id: outsideReadings.id })
    .from(outsideReadings)
    .where(eq(outsideReadings.siteId, row.siteId))
    .orderBy(desc(outsideReadings.id))
    .limit(1)
    .offset(MAX_OUTSIDE_READINGS - 1)
    .get();
  if (oldest !== undefined) {
    db.delete(outsideReadings)
      .where(and(eq(outsideReadings.siteId, row.siteId), lt(outsideReadings.id, oldest.id)))
      .run();
  }
  return added;
}

export const changeReading = (
  db: DbHandle,
  id: number,
  changes: Partial<Omit<ReadingRow, "id" | "siteId">>,
): ReadingRow => db.update(outsideReadings).set(changes).where(eq(outsideReadings.id, id)).returning().get();

/** Those of another address prove nothing of this one. */
export const forgetReadings = (db: DbHandle, siteId: string): void => {
  db.delete(outsideReadings).where(eq(outsideReadings.siteId, siteId)).run();
};
