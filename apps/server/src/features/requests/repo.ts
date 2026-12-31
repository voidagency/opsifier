import { and, asc, eq, lt } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { requestKeys } from "../../core/db/schema";

export type RequestKeyRow = typeof requestKeys.$inferSelect;

export const findRequestKey = (db: DbHandle, projectName: string, key: string): RequestKeyRow | undefined =>
  db
    .select()
    .from(requestKeys)
    .where(and(eq(requestKeys.projectName, projectName), eq(requestKeys.key, key)))
    .get();

export function saveRequestKey(db: DbHandle, row: RequestKeyRow): void {
  db.insert(requestKeys).values(row).onConflictDoNothing().run();
}

/** The key an Action or a build was first asked for with. Null when it had none. */
export const keyOf = (db: DbHandle, kind: RequestKeyRow["kind"], subject: string): string | null =>
  db
    .select({ key: requestKeys.key })
    .from(requestKeys)
    .where(and(eq(requestKeys.subject, subject), eq(requestKeys.kind, kind)))
    .orderBy(asc(requestKeys.askedAt), asc(requestKeys.key))
    .limit(1)
    .get()?.key ?? null;

export function pruneRequestKeys(db: DbHandle, before: Date): void {
  db.delete(requestKeys).where(lt(requestKeys.askedAt, before)).run();
}
