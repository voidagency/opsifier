import type { FileComparison, FileCopy, FileSourceSettings } from "@opsifier/contract";
import { and, asc, eq, type SQL } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { fileSources } from "../../core/db/schema";
import type { ServiceTarget } from "../services/service";

export type FileSourceRow = typeof fileSources.$inferSelect;
export type KeyPair = Pick<FileSourceRow, "publicKey" | "sealedPrivateKey">;

const isOf = ({ projectName, serviceName }: ServiceTarget): SQL | undefined =>
  and(eq(fileSources.projectName, projectName), eq(fileSources.serviceName, serviceName));

export const listFileSources = (db: DbHandle, target: ServiceTarget): FileSourceRow[] =>
  db.select().from(fileSources).where(isOf(target)).orderBy(asc(fileSources.createdAt)).all();

export const findFileSource = (db: DbHandle, target: ServiceTarget, id: string): FileSourceRow | undefined =>
  db
    .select()
    .from(fileSources)
    .where(and(isOf(target), eq(fileSources.id, id)))
    .get();

export function insertFileSource(db: DbHandle, row: FileSourceRow): void {
  db.insert(fileSources).values(row).run();
}

/** What was compared and copied before says nothing of the new place. */
export function changeFileSource(
  db: DbHandle,
  id: string,
  changed: { settings: FileSourceSettings } & Partial<KeyPair>,
): void {
  db.update(fileSources)
    .set({ ...changed, lastComparison: null, lastCopy: null })
    .where(eq(fileSources.id, id))
    .run();
}

export function deleteFileSource(db: DbHandle, id: string): void {
  db.delete(fileSources).where(eq(fileSources.id, id)).run();
}

export function saveComparison(db: DbHandle, id: string, lastComparison: FileComparison): void {
  db.update(fileSources).set({ lastComparison }).where(eq(fileSources.id, id)).run();
}

export function saveCopy(db: DbHandle, id: string, lastCopy: FileCopy): void {
  db.update(fileSources).set({ lastCopy }).where(eq(fileSources.id, id)).run();
}

/** A service's sources follow it to its new name. */
export function moveFileSources(
  db: DbHandle,
  from: { project: string; name: string },
  to: { project: string; name: string },
): void {
  db.update(fileSources)
    .set({ projectName: to.project, serviceName: to.name })
    .where(isOf({ projectName: from.project, serviceName: from.name }))
    .run();
}
