import {
  type DependencyReport,
  type DependencyUpdate,
  dependencyReport,
  dependencyUpdate,
} from "@opsifier/contract";
import { and, eq } from "drizzle-orm";
import type { DbHandle } from "../../../core/db";
import { boxDependencyReports, dependencyEvidence } from "../../../core/db/schema";
import type { ServiceTarget } from "../../services/service";

export interface DependencyRecords {
  report: DependencyReport | null;
  lastUpdate: DependencyUpdate | null;
}

export function findDependencyRecords(db: DbHandle, target: ServiceTarget): DependencyRecords {
  const row = db
    .select()
    .from(boxDependencyReports)
    .where(
      and(
        eq(boxDependencyReports.projectName, target.projectName),
        eq(boxDependencyReports.serviceName, target.serviceName),
      ),
    )
    .get();
  // Kept by an earlier version of the panel, they lack what it did not look at yet.
  return {
    report: dependencyReport.nullable().parse(row?.report ?? null),
    lastUpdate: dependencyUpdate.nullable().parse(row?.lastUpdate ?? null),
  };
}

/** Keeps what it is given in place of the last one, and leaves the other alone. */
export function saveDependencyRecords(
  db: DbHandle,
  { projectName, serviceName }: ServiceTarget,
  records: Partial<DependencyRecords>,
): void {
  if (records.report) {
    const report = records.report;
    db.insert(dependencyEvidence)
      .values({
        id: report.actionId,
        projectName,
        serviceName,
        createdAt: new Date(report.checkedAt),
        report,
      })
      .onConflictDoNothing()
      .run();
  }
  db.insert(boxDependencyReports)
    .values({ projectName, serviceName, ...records })
    .onConflictDoUpdate({
      target: [boxDependencyReports.projectName, boxDependencyReports.serviceName],
      set: records,
    })
    .run();
}

/** They say what is in the box's workspace, which follows it to its new name or project. */
export function moveDependencyRecords(
  db: DbHandle,
  from: { project: string; name: string },
  to: { project: string; name: string },
): void {
  db.update(boxDependencyReports)
    .set({ projectName: to.project, serviceName: to.name })
    .where(
      and(
        eq(boxDependencyReports.projectName, from.project),
        eq(boxDependencyReports.serviceName, from.name),
      ),
    )
    .run();
}
