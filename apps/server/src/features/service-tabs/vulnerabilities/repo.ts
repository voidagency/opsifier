import { type ImageScan, type ImageScanWithFindings, KEPT_IMAGE_SCANS } from "@opsifier/contract";
import { and, desc, eq, getTableColumns, notInArray, type SQL } from "drizzle-orm";
import type { Db, DbHandle } from "../../../core/db";
import { imageScans } from "../../../core/db/schema";
import type { ServiceTarget } from "../../services/service";

export type ImageScanRow = typeof imageScans.$inferSelect;
export type NewImageScan = typeof imageScans.$inferInsert;
/** A scan without its findings, which can run to megabytes. */
export type ImageScanHeading = Omit<ImageScanRow, "findings">;

const { findings: _findings, ...headingColumns } = getTableColumns(imageScans);

const isService = (target: ServiceTarget): SQL | undefined =>
  and(eq(imageScans.projectName, target.projectName), eq(imageScans.serviceName, target.serviceName));

/** Keeps a scan, and lets the oldest go past KEPT_IMAGE_SCANS. */
export function insertScan(db: Db, scan: NewImageScan): void {
  const target = { projectName: scan.projectName, serviceName: scan.serviceName };
  db.transaction((tx) => {
    tx.insert(imageScans).values(scan).run();
    const kept = tx
      .select({ id: imageScans.id })
      .from(imageScans)
      .where(isService(target))
      .orderBy(desc(imageScans.scannedAt), desc(imageScans.id))
      .limit(KEPT_IMAGE_SCANS)
      .all()
      .map((row) => row.id);
    tx.delete(imageScans)
      .where(and(isService(target), notInArray(imageScans.id, kept)))
      .run();
  });
}

/** Newest first, without their findings. */
export function listScans(db: DbHandle, target: ServiceTarget): ImageScanHeading[] {
  return db
    .select(headingColumns)
    .from(imageScans)
    .where(isService(target))
    .orderBy(desc(imageScans.scannedAt), desc(imageScans.id))
    .all();
}

export function findScan(db: DbHandle, target: ServiceTarget, id: string): ImageScanRow | undefined {
  return db
    .select()
    .from(imageScans)
    .where(and(isService(target), eq(imageScans.id, id)))
    .get();
}

/** Scans are the service's history: they follow it to its new name or project. */
export function moveScanRecords(
  db: DbHandle,
  from: { project: string; name: string },
  to: { project: string; name: string },
): void {
  db.update(imageScans)
    .set({ projectName: to.project, serviceName: to.name })
    .where(and(eq(imageScans.projectName, from.project), eq(imageScans.serviceName, from.name)))
    .run();
}

export function toImageScan(row: ImageScanHeading): ImageScan {
  return {
    id: row.id,
    actionId: row.actionId,
    imageId: row.imageId,
    image: row.image,
    scannedAt: row.scannedAt.toISOString(),
    scannerVersion: row.scannerVersion,
    databaseUpdatedAt: row.databaseUpdatedAt?.toISOString() ?? null,
    os: row.os ?? null,
    javaSkipped: row.javaSkipped,
    simulated: row.simulated,
    summary: row.summary,
    omitted: row.omitted,
  };
}

export const toImageScanWithFindings = (row: ImageScanRow): ImageScanWithFindings => ({
  ...toImageScan(row),
  findings: row.findings,
});
