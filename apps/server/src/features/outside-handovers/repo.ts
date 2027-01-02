import { and, asc, count, desc, eq, isNotNull } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { outsideHandovers } from "../../core/db/schema";

export type HandoverRow = typeof outsideHandovers.$inferSelect;

/** Those still being written first, then the last handed over. */
export const listHandovers = (db: DbHandle, siteId: string): HandoverRow[] =>
  db
    .select()
    .from(outsideHandovers)
    .where(eq(outsideHandovers.siteId, siteId))
    .orderBy(
      asc(isNotNull(outsideHandovers.handedAt)),
      desc(outsideHandovers.handedAt),
      desc(outsideHandovers.changedAt),
    )
    .all();

/** Of every site, the longest ago first. */
export const listGiven = (db: DbHandle): HandoverRow[] =>
  db
    .select()
    .from(outsideHandovers)
    .where(isNotNull(outsideHandovers.handedAt))
    .orderBy(asc(outsideHandovers.handedAt), asc(outsideHandovers.id))
    .all();

export const findHandover = (db: DbHandle, siteId: string, id: string): HandoverRow | undefined =>
  db
    .select()
    .from(outsideHandovers)
    .where(and(eq(outsideHandovers.siteId, siteId), eq(outsideHandovers.id, id)))
    .get();

export const findHandoverOf = (db: DbHandle, siteId: string, version: string): HandoverRow | undefined =>
  db
    .select()
    .from(outsideHandovers)
    .where(and(eq(outsideHandovers.siteId, siteId), eq(outsideHandovers.version, version)))
    .get();

export const countHandovers = (db: DbHandle, siteId: string): number =>
  db.select({ all: count() }).from(outsideHandovers).where(eq(outsideHandovers.siteId, siteId)).get()?.all ??
  0;

export const addHandover = (db: DbHandle, row: HandoverRow): HandoverRow =>
  db.insert(outsideHandovers).values(row).returning().get();

export const changeHandover = (
  db: DbHandle,
  id: string,
  changes: Partial<Omit<HandoverRow, "id" | "siteId">>,
): HandoverRow | undefined =>
  db.update(outsideHandovers).set(changes).where(eq(outsideHandovers.id, id)).returning().get();

export const dropHandover = (db: DbHandle, id: string): void => {
  db.delete(outsideHandovers).where(eq(outsideHandovers.id, id)).run();
};
