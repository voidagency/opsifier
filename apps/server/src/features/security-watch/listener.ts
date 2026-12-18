import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { emitEvent } from "../notifications/service";
import { findDependencyRecords } from "../service-tabs/box-dependencies/repo";
import { CHECK_ACTION_TYPE } from "../service-tabs/box-dependencies/service";
import { findScan } from "../service-tabs/vulnerabilities/repo";
import { SCAN_ACTION_TYPE } from "../service-tabs/vulnerabilities/service";
import { announceRecorded, failureEventOf } from "./events";
import { fromDependencyReport, fromImageFindings } from "./keys";
import { type Observation, recordObservation } from "./record";
import { SURVEY_ACTION_TYPE, settleInterruptedSurveys } from "./survey";

/** What a finished scan or check left, as the watch reads it. Null when it left nothing to read. */
export function observationOf(deps: Pick<AppDeps, "db">, row: ActionRow): Observation | null {
  if (row.status !== "succeeded" || row.projectName === null || row.serviceName === null) {
    return null;
  }
  const target = { projectName: row.projectName, serviceName: row.serviceName };
  if (row.type === SCAN_ACTION_TYPE) {
    const scan = findScan(deps.db, target, row.id);
    if (scan === undefined) {
      return null;
    }
    return {
      target,
      source: "image",
      actionId: row.id,
      imageId: scan.imageId,
      databaseUpdatedAt: scan.databaseUpdatedAt,
      found: fromImageFindings(scan.findings),
      partial: scan.omitted > 0,
      at: scan.scannedAt,
    };
  }
  if (row.type === CHECK_ACTION_TYPE) {
    const { report } = findDependencyRecords(deps.db, target);
    if (report === null || report.actionId !== row.id) {
      return null;
    }
    const { found, partial } = fromDependencyReport(report);
    const checkedAt = new Date(report.checkedAt);
    return {
      target,
      source: "dependencies",
      actionId: row.id,
      imageId: null,
      // A package manager asks its advisories when it checks: they are as new as the check.
      databaseUpdatedAt: checkedAt,
      found,
      partial,
      at: checkedAt,
    };
  }
  return null;
}

/**
 * Every scan and check that ends well goes into the watch, whoever started it, and each that fails
 * with nobody watching is announced. A failure here never touches the Action it is about.
 */
export function watchFinishedActions(deps: AppDeps): () => void {
  return deps.actions.onFinished((row) => {
    try {
      if (row.type === SURVEY_ACTION_TYPE) {
        settleInterruptedSurveys(deps, row);
        return;
      }
      const failure = failureEventOf(row);
      if (failure !== null) {
        emitEvent(deps, failure);
      }
      const observation = observationOf(deps, row);
      if (observation === null) {
        return;
      }
      const recorded = recordObservation(deps, observation);
      if (recorded !== null) {
        announceRecorded(deps, recorded);
      }
    } catch (error) {
      deps.logger.warn({ err: error, actionId: row.id }, "The security watch could not record a result");
    }
  });
}
