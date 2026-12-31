import { and, asc, eq } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { retainedVolumes } from "../../core/db/schema";
import { type KnowingDeps, keptFromPrograms } from "../pipeline/known";

export type RetainedVolumeRow = typeof retainedVolumes.$inferSelect;

/**
 * A service with the same name can have kept this volume before, so the newer record wins. What programs were kept
 * from once stays out of their reach until somebody deletes it: nobody can say later what it was the data of.
 */
export function saveRetainedVolume(deps: KnowingDeps, row: Omit<RetainedVolumeRow, "peopleOnly">): void {
  const { db } = deps;
  const peopleOnly =
    keptFromPrograms(deps, row.projectName)?.has(row.serviceName) === true ||
    findRetainedVolume(db, row.name)?.peopleOnly === true;
  db.insert(retainedVolumes)
    .values({ ...row, peopleOnly })
    .onConflictDoUpdate({
      target: retainedVolumes.name,
      set: {
        projectName: row.projectName,
        serviceName: row.serviceName,
        kind: row.kind,
        retainedAt: row.retainedAt,
        peopleOnly,
      },
    })
    .run();
}

export function listRetainedVolumes(db: DbHandle): RetainedVolumeRow[] {
  return db.select().from(retainedVolumes).orderBy(asc(retainedVolumes.name)).all();
}

export function findRetainedVolume(db: DbHandle, name: string): RetainedVolumeRow | undefined {
  return db.select().from(retainedVolumes).where(eq(retainedVolumes.name, name)).get();
}

/** Whether a service of this name left behind something that programs are kept from. */
export const isKeptForPeople = (
  db: DbHandle,
  { projectName, serviceName }: { projectName: string; serviceName: string },
): boolean =>
  db
    .select({ name: retainedVolumes.name })
    .from(retainedVolumes)
    .where(
      and(
        eq(retainedVolumes.projectName, projectName),
        eq(retainedVolumes.serviceName, serviceName),
        eq(retainedVolumes.peopleOnly, true),
      ),
    )
    .limit(1)
    .get() !== undefined;

export function deleteRetainedVolume(db: DbHandle, name: string): void {
  db.delete(retainedVolumes).where(eq(retainedVolumes.name, name)).run();
}
