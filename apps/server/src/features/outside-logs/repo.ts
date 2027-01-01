import { KEPT_OUTSIDE_LOG_COUNTS } from "@opsifier/contract";
import { and, desc, eq, lt } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { outsideLogCounts } from "../../core/db/schema";

export type CountRow = typeof outsideLogCounts.$inferSelect;

/** Newest first. */
export const listCounts = (db: DbHandle, siteId: string, limit: number): CountRow[] =>
  db
    .select()
    .from(outsideLogCounts)
    .where(eq(outsideLogCounts.siteId, siteId))
    .orderBy(desc(outsideLogCounts.at))
    .limit(limit)
    .all();

/** Those that a panel which stopped left as they were. */
export const runningCounts = (db: DbHandle): CountRow[] =>
  db.select().from(outsideLogCounts).where(eq(outsideLogCounts.status, "running")).all();

/** Adds one, and lets go of the oldest once there are more than are kept. */
export function addCount(db: DbHandle, row: CountRow): void {
  db.insert(outsideLogCounts).values(row).run();
  const oldest = listCounts(db, row.siteId, KEPT_OUTSIDE_LOG_COUNTS)[KEPT_OUTSIDE_LOG_COUNTS - 1];
  if (oldest !== undefined) {
    db.delete(outsideLogCounts)
      .where(and(eq(outsideLogCounts.siteId, row.siteId), lt(outsideLogCounts.at, oldest.at)))
      .run();
  }
}

export const changeCount = (
  db: DbHandle,
  id: string,
  changes: Partial<Omit<CountRow, "id" | "siteId">>,
): void => {
  db.update(outsideLogCounts).set(changes).where(eq(outsideLogCounts.id, id)).run();
};
