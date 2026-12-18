import type { WatchSource } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { ServiceTarget } from "../services/service";
import { countBySeverity, diffKeys, type FoundVulnerability, fingerprintOf, watchId } from "./keys";
import {
  closeFindings,
  type FindingRow,
  findResultByAction,
  insertFindings,
  insertResult,
  lastResult,
  openFindings,
  type ResultRow,
  refreshFinding,
} from "./repo";

export interface Observation {
  target: ServiceTarget;
  source: WatchSource;
  /** The Action that scanned or checked. One Action makes one result, however often it is reported. */
  actionId: string | null;
  imageId: string | null;
  databaseUpdatedAt: Date | null;
  found: readonly FoundVulnerability[];
  partial: boolean;
  at: Date;
  surveyId?: string | null;
}

export interface Recorded {
  result: ResultRow;
  /** Whether a result came before it on the service: the first one is where the watch starts. */
  hadBefore: boolean;
  added: FoundVulnerability[];
  removed: FindingRow[];
}

/**
 * Writes down what a scan or a check found and how it differs from the result before it: a finding
 * new to the service opens, one no longer there closes, and the rest stays as it is, with the latest
 * word on its severity and its fix. Null when this Action's result is already written.
 */
export function recordObservation(deps: Pick<AppDeps, "db">, observation: Observation): Recorded | null {
  const { target, source, actionId, at } = observation;
  return deps.db.transaction((tx) => {
    if (actionId !== null && findResultByAction(tx, actionId) !== undefined) {
      return null;
    }
    const previous = lastResult(tx, target, source);
    const open = openFindings(tx, target, source);
    const openByKey = new Map(open.map((row) => [row.key, row]));
    const foundByKey = new Map(observation.found.map((item) => [item.key, item]));
    const diff = diffKeys(new Set(openByKey.keys()), new Set(foundByKey.keys()), observation.partial);
    const seq = (previous?.seq ?? 0) + 1;
    const row: ResultRow = {
      id: watchId(),
      projectName: target.projectName,
      serviceName: target.serviceName,
      source,
      seq,
      surveyId: observation.surveyId ?? null,
      actionId,
      imageId: observation.imageId,
      databaseUpdatedAt: observation.databaseUpdatedAt,
      counts: countBySeverity(observation.found),
      total: observation.found.length,
      newCount: diff.added.length,
      fixedCount: diff.removed.length,
      unchangedCount: diff.kept.length,
      partial: observation.partial,
      fingerprint: fingerprintOf(foundByKey.keys()),
      createdAt: at,
    };
    insertResult(tx, row);

    const added = diff.added.map((key) => foundByKey.get(key) as FoundVulnerability);
    insertFindings(
      tx,
      added.map((item) => ({
        projectName: target.projectName,
        serviceName: target.serviceName,
        source,
        key: item.key,
        advisory: item.advisory,
        packageName: item.packageName,
        installedVersion: item.installedVersion,
        location: item.location,
        severity: item.severity,
        fixedVersion: item.fixedVersion,
        title: item.title,
        url: item.url,
        firstSeq: seq,
        firstSeenAt: at,
      })),
    );
    const removed = diff.removed.map((key) => openByKey.get(key) as FindingRow);
    closeFindings(
      tx,
      removed.map((finding) => finding.id),
      seq,
      at,
    );
    for (const key of diff.kept) {
      const before = openByKey.get(key);
      const now = foundByKey.get(key);
      if (
        before !== undefined &&
        now !== undefined &&
        (before.severity !== now.severity ||
          before.fixedVersion !== now.fixedVersion ||
          before.title !== now.title ||
          before.url !== now.url)
      ) {
        refreshFinding(tx, before.id, {
          severity: now.severity,
          fixedVersion: now.fixedVersion,
          title: now.title,
          url: now.url,
        });
      }
    }
    return { result: row, hadBefore: previous !== undefined, added, removed };
  });
}
