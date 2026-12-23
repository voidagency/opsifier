import { eq } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { alerts } from "../../core/db/schema";

export type AlertRow = typeof alerts.$inferSelect;

export const listAlerts = (db: DbHandle): AlertRow[] => db.select().from(alerts).all();

export function saveAlert(db: DbHandle, row: AlertRow): void {
  db.insert(alerts)
    .values(row)
    .onConflictDoUpdate({ target: alerts.id, set: { since: row.since, toldAt: row.toldAt } })
    .run();
}

export function deleteAlert(db: DbHandle, id: string): void {
  db.delete(alerts).where(eq(alerts.id, id)).run();
}
