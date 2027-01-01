import { MAX_OUTSIDE_DELIVERIES } from "@opsifier/contract";
import { and, desc, eq, lt } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { outsideDeliveries, outsidePrograms } from "../../core/db/schema";

export type ProgramRow = typeof outsidePrograms.$inferSelect;
export type DeliveryRow = typeof outsideDeliveries.$inferSelect;

export const findProgram = (db: DbHandle, siteId: string): ProgramRow | undefined =>
  db.select().from(outsidePrograms).where(eq(outsidePrograms.siteId, siteId)).get();

export const findProgramByKey = (db: DbHandle, keyHash: string): ProgramRow | undefined =>
  db.select().from(outsidePrograms).where(eq(outsidePrograms.keyHash, keyHash)).get();

export const addProgram = (db: DbHandle, row: typeof outsidePrograms.$inferInsert): ProgramRow =>
  db.insert(outsidePrograms).values(row).returning().get();

export const changeProgram = (
  db: DbHandle,
  siteId: string,
  changes: Partial<Omit<ProgramRow, "siteId">>,
): ProgramRow | undefined =>
  db.update(outsidePrograms).set(changes).where(eq(outsidePrograms.siteId, siteId)).returning().get();

export const dropProgram = (db: DbHandle, siteId: string): void => {
  db.delete(outsidePrograms).where(eq(outsidePrograms.siteId, siteId)).run();
};

/** Newest first. */
export const listDeliveries = (db: DbHandle, siteId: string, limit: number): DeliveryRow[] =>
  db
    .select()
    .from(outsideDeliveries)
    .where(eq(outsideDeliveries.siteId, siteId))
    .orderBy(desc(outsideDeliveries.at))
    .limit(limit)
    .all();

export const findDelivery = (db: DbHandle, siteId: string, id: string): DeliveryRow | undefined =>
  db
    .select()
    .from(outsideDeliveries)
    .where(and(eq(outsideDeliveries.siteId, siteId), eq(outsideDeliveries.id, id)))
    .get();

/** Those that a panel which stopped left as they were. */
export const runningDeliveries = (db: DbHandle): DeliveryRow[] =>
  db.select().from(outsideDeliveries).where(eq(outsideDeliveries.status, "running")).all();

/** Adds one, and lets go of the oldest once there are more than are kept. */
export function addDelivery(db: DbHandle, row: DeliveryRow): void {
  db.insert(outsideDeliveries).values(row).run();
  const oldest = listDeliveries(db, row.siteId, MAX_OUTSIDE_DELIVERIES)[MAX_OUTSIDE_DELIVERIES - 1];
  if (oldest !== undefined) {
    db.delete(outsideDeliveries)
      .where(and(eq(outsideDeliveries.siteId, row.siteId), lt(outsideDeliveries.at, oldest.at)))
      .run();
  }
}

export const changeDelivery = (
  db: DbHandle,
  id: string,
  changes: Partial<Omit<DeliveryRow, "id" | "siteId">>,
): void => {
  db.update(outsideDeliveries).set(changes).where(eq(outsideDeliveries.id, id)).run();
};
