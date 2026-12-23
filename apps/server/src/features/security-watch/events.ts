import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { emit } from "../events/outbox";
import { emitEvent } from "../notifications/service";
import { CHECK_ACTION_TYPE } from "../service-tabs/box-dependencies/service";
import { listDueSchedules } from "../service-tabs/scripts/repo";
import { SCRIPT_ACTION_TYPE } from "../service-tabs/scripts/run";
import { SCAN_ACTION_TYPE } from "../service-tabs/vulnerabilities/service";
import { atLeast, exceptionKey, type FoundVulnerability } from "./keys";
import { noteNews, toNews } from "./news";
import type { Recorded } from "./record";
import {
  type ExceptionRow,
  exceptionsInForce,
  exceptionsToAnnounce,
  markAnnounced,
  openFindings,
  readWatchSettings,
} from "./repo";

/** A schedule due this long before the panel came back was missed, not just late. */
export const MISSED_AFTER_MS = 5 * 60_000;

/**
 * The gap a result made, for the watch's next message: what is new at the watch's severity or worse,
 * apart from what an exception covers, and what is gone. The total never alerts by itself.
 */
export function announceRecorded(deps: AppDeps, recorded: Recorded): void {
  const { result, added, removed } = recorded;
  // The first result of a service has nothing to be compared with: it is where the watch starts from,
  // and the gap alerts, never the total. What it found shows on the Security page.
  if (!recorded.hadBefore) {
    return;
  }
  const place = `${result.projectName}/${result.serviceName}`;
  const { alertSeverity } = readWatchSettings(deps.db);
  const excepted = new Set(
    exceptionsInForce(deps.db, result.createdAt)
      .filter((row) => row.projectName === result.projectName && row.serviceName === result.serviceName)
      .map((row) => row.key),
  );
  for (const f of added)
    if (!excepted.has(f.key))
      emit(
        deps,
        "vulnerability.new",
        result.projectName,
        result.serviceName,
        { reference: result.id, advisory: f.advisory, package: f.packageName, version: f.installedVersion },
        f.severity,
      );
  for (const f of removed)
    emit(
      deps,
      "vulnerability.fixed",
      result.projectName,
      result.serviceName,
      { reference: result.id, advisory: f.advisory, package: f.packageName, version: f.installedVersion },
      f.severity,
    );
  const counts = (item: FoundVulnerability) =>
    !excepted.has(item.key) && atLeast(item.severity, alertSeverity);
  const [fresh, gone] = [added.filter(counts), removed.filter(counts)];
  const { projectName } = result;
  if (fresh.length > 0) {
    noteNews(deps, { kind: "new", projectName, place, findings: fresh.map(toNews) });
  }
  if (gone.length > 0) {
    noteNews(deps, { kind: "fixed", projectName, place, findings: gone.map(toNews) });
  }
}

/**
 * An exception that reached its end, or that somebody ended, makes its vulnerability count again: if
 * it is still there, it is announced as new, once.
 */
export function announceEndedExceptions(deps: AppDeps, now: Date): void {
  const due = exceptionsToAnnounce(deps.db, now);
  if (due.length === 0) {
    return;
  }
  const settings = readWatchSettings(deps.db);
  const keyOf = (row: ExceptionRow) => exceptionKey(row.projectName, row.serviceName, row.key);
  const end = (row: ExceptionRow) => (row.endedAt ?? row.endsAt).getTime();
  const covered = new Set(exceptionsInForce(deps.db, now).map(keyOf));
  // A renewal can overlap the old exception. Consume every expiry, but announce only the last
  // one per service and finding, with a stable choice when several ended together.
  const latest = new Map<string, ExceptionRow>();
  for (const row of due) {
    const key = keyOf(row);
    const last = latest.get(key);
    if (!last || end(row) > end(last) || (end(row) === end(last) && row.id > last.id)) {
      latest.set(key, row);
    }
  }
  deps.db.transaction((tx) => {
    for (const row of due) {
      markAnnounced(tx, row.id, now);
    }
  });
  for (const [key, exception] of latest) {
    if (covered.has(key)) {
      continue;
    }
    const target = { projectName: exception.projectName, serviceName: exception.serviceName };
    const finding = openFindings(deps.db, target, exception.source).find((row) => row.key === exception.key);
    if (finding)
      emit(
        deps,
        "vulnerability.new",
        target.projectName,
        target.serviceName,
        {
          reference: exception.id,
          advisory: finding.advisory,
          package: finding.packageName,
          version: finding.installedVersion,
        },
        finding.severity,
      );
    if (finding === undefined || !atLeast(finding.severity, settings.alertSeverity)) {
      continue;
    }
    emitEvent(deps, {
      id: `exception-end:${exception.id}`,
      name: "vulnerabilityNew",
      title: `${finding.advisory} counts again in ${target.projectName}/${target.serviceName}: its exception ended`,
      body: `${finding.severity} ${finding.advisory}: ${finding.packageName} ${finding.installedVersion}${
        finding.fixedVersion === null ? "" : `, fixed in ${finding.fixedVersion}`
      }`,
    });
  }
}

/** Started with nobody to watch it end: by the panel itself, a deployment trigger or a push. */
const UNWATCHED = new Set(["system", "trigger", "webhook"]);

/** Rows from before origins were recorded: a person if one was named, otherwise the panel. */
const nobodyWatching = (row: ActionRow): boolean =>
  UNWATCHED.has(row.origin ?? (row.actorEmail === null ? "system" : "session"));

/**
 * A scan, a check or a script that failed with nobody watching. One that a person started, or a
 * program through an API key, fails in front of whoever asked. The first two are for the watch's next
 * message: a night when the scanner is broken fails on every service.
 */
export function announceFailure(deps: AppDeps, row: ActionRow): void {
  if (row.status !== "failed" || !nobodyWatching(row)) {
    return;
  }
  if (row.type === SCRIPT_ACTION_TYPE) {
    emitEvent(deps, {
      id: `action:${row.id}`,
      name: "scriptFailed",
      title: `${row.title}: failed`,
      body: row.error ?? "",
    });
  } else if (row.type === SCAN_ACTION_TYPE || row.type === CHECK_ACTION_TYPE) {
    noteNews(deps, {
      kind: row.type === SCAN_ACTION_TYPE ? "scan_failed" : "check_failed",
      projectName: row.projectName ?? "",
      place: `${row.projectName}/${row.serviceName}`,
      reason: row.error,
    });
  }
}

/** Scripts whose time came while the panel was not running. They run once now, as their schedule says. */
export function announceMissedSchedules(deps: AppDeps, bootAt: number): void {
  for (const schedule of listDueSchedules(deps.db, new Date(bootAt - MISSED_AFTER_MS))) {
    const where = `${schedule.projectName}/${schedule.serviceName}`;
    const due = schedule.nextRunAt.toISOString();
    emit(deps, "schedule.missed", schedule.projectName, schedule.serviceName, {
      reference: due,
      source: schedule.scriptName,
    });
    emitEvent(deps, {
      id: `schedule-missed:${where}/${schedule.scriptName}:${due}`,
      name: "scheduleMissed",
      title: `The script ${schedule.scriptName} of ${where} did not run at ${due}`,
      body: "The panel was not running then. The script runs once now, then keeps to its schedule.",
    });
  }
}

export function announceMissedSurvey(deps: AppDeps, project: string, day: string, reason: string): void {
  emit(deps, "schedule.missed", project, null, { reference: day });
  noteNews(deps, { kind: "missed", projectName: project, reason, windowDay: day });
}
