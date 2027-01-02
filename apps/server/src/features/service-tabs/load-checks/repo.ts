import { KEPT_LOAD_CHECKS, type LoadCheck } from "@opsifier/contract";
import { and, desc, eq, ne, notInArray, type SQL, sql } from "drizzle-orm";
import type { Db, DbHandle } from "../../../core/db";
import { loadChecks } from "../../../core/db/schema";
import type { ServiceTarget } from "../../services/service";

export type LoadCheckRow = typeof loadChecks.$inferSelect;

const isService = ({ projectName, serviceName }: ServiceTarget): SQL | undefined =>
  and(eq(loadChecks.projectName, projectName), eq(loadChecks.serviceName, serviceName));

/** The one kept last comes first when two began at the same moment. */
const newestFirst = [desc(loadChecks.startedAt), sql`rowid desc`];

/** Written down before anything of the service changes, and the oldest go past KEPT_LOAD_CHECKS. */
export function insertLoadCheck(db: Db, row: LoadCheckRow): void {
  db.transaction((tx) => {
    tx.insert(loadChecks).values(row).run();
    const kept = tx
      .select({ id: loadChecks.id })
      .from(loadChecks)
      .where(isService(row))
      .orderBy(...newestFirst)
      .limit(KEPT_LOAD_CHECKS)
      .all()
      .map(({ id }) => id);
    tx.delete(loadChecks)
      .where(and(isService(row), ne(loadChecks.status, "running"), notInArray(loadChecks.id, kept)))
      .run();
  });
}

export function updateLoadCheck(
  db: DbHandle,
  id: string,
  changes: Partial<Pick<LoadCheckRow, "status" | "found" | "durationMs">>,
): void {
  db.update(loadChecks).set(changes).where(eq(loadChecks.id, id)).run();
}

export const listLoadChecks = (db: DbHandle, target: ServiceTarget): LoadCheckRow[] =>
  db
    .select()
    .from(loadChecks)
    .where(isService(target))
    .orderBy(...newestFirst)
    .all();

export const findLoadCheck = (db: DbHandle, target: ServiceTarget, id: string): LoadCheckRow | undefined =>
  db
    .select()
    .from(loadChecks)
    .where(and(isService(target), eq(loadChecks.id, id)))
    .get();

/** Those that a panel was in the middle of when it stopped. */
export const listUnfinished = (db: DbHandle): LoadCheckRow[] =>
  db.select().from(loadChecks).where(eq(loadChecks.status, "running")).all();

/** What was measured is the service's history, and follows it to its new name or project. */
export function moveLoadChecks(
  db: DbHandle,
  from: { project: string; name: string },
  to: { project: string; name: string },
): void {
  db.update(loadChecks)
    .set({ projectName: to.project, serviceName: to.name })
    .where(and(eq(loadChecks.projectName, from.project), eq(loadChecks.serviceName, from.name)))
    .run();
}

export const toLoadCheck = (row: LoadCheckRow): LoadCheck => ({
  id: row.id,
  status: row.status,
  startedAt: row.startedAt.toISOString(),
  durationMs: row.durationMs,
  ...row.asked,
  ...row.found,
  simulated: row.simulated,
});
