import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { emit } from "../events/outbox";
import { emitEvent, type PanelEvent } from "../notifications/service";
import { CHECK_ACTION_TYPE } from "../service-tabs/box-dependencies/service";
import { listDueSchedules } from "../service-tabs/scripts/repo";
import { SCRIPT_ACTION_TYPE } from "../service-tabs/scripts/run";
import { SCAN_ACTION_TYPE } from "../service-tabs/vulnerabilities/service";
import { atLeast, exceptionKey, type FoundVulnerability } from "./keys";
import type { Recorded } from "./record";
import {
  type ExceptionRow,
  exceptionsInForce,
  exceptionsToAnnounce,
  markAnnounced,
  openFindings,
  readWatchSettings,
} from "./repo";

/** What an event lists, at most. The rest is counted. */
const LISTED = 15;
/** A schedule due this long before the panel came back was missed, not just late. */
export const MISSED_AFTER_MS = 5 * 60_000;

type Listed = Pick<
  FoundVulnerability,
  "severity" | "advisory" | "packageName" | "installedVersion" | "fixedVersion"
>;

function lines(items: readonly Listed[]): string {
  const shown = items.slice(0, LISTED).map((item) => {
    const fix = item.fixedVersion === null ? "" : `, fixed in ${item.fixedVersion}`;
    return `${item.severity} ${item.advisory}: ${item.packageName} ${item.installedVersion}${fix}`;
  });
  const rest = items.length - shown.length;
  return [...shown, ...(rest > 0 ? [`and ${rest} more.`] : [])].join("\n");
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const ORDER = ["critical", "high", "medium", "low", "unknown"];
const worstFirst = <T extends Listed>(items: readonly T[]): T[] =>
  [...items].sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity));

/**
 * The gap a result made, to the channels that asked for it: what is new at the watch's severity or
 * worse, apart from what an exception covers, and what is gone. The total never alerts by itself.
 */
export function announceRecorded(deps: AppDeps, recorded: Recorded): void {
  const { result, added, removed } = recorded;
  // The first result of a service has nothing to be compared with: it is where the watch starts from,
  // and the gap alerts, never the total. What it found shows on the Security page.
  if (!recorded.hadBefore) {
    return;
  }
  const where = `${result.projectName}/${result.serviceName}`;
  const what = result.source === "image" ? "image" : "packages";
  const settings = readWatchSettings(deps.db);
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
  const fresh = worstFirst(
    added.filter((item) => !excepted.has(item.key) && atLeast(item.severity, settings.alertSeverity)),
  );
  if (fresh.length > 0) {
    emitEvent(deps, {
      id: `watch-new:${result.id}`,
      name: "vulnerabilityNew",
      title: `${plural(fresh.length, "new vulnerability", "new vulnerabilities")} in the ${what} of ${where}`,
      body: lines(fresh),
    });
  }
  if (removed.length > 0) {
    emitEvent(deps, {
      id: `watch-fixed:${result.id}`,
      name: "vulnerabilityFixed",
      title: `${plural(removed.length, "vulnerability", "vulnerabilities")} no longer found in the ${what} of ${where}`,
      body: lines(worstFirst(removed)),
    });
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
      body: lines([finding]),
    });
  }
}

const FAILURES: Readonly<Record<string, PanelEvent["name"]>> = {
  [SCAN_ACTION_TYPE]: "scanFailed",
  [CHECK_ACTION_TYPE]: "depsCheckFailed",
  [SCRIPT_ACTION_TYPE]: "scriptFailed",
};

/** Started with nobody to watch it end: by the panel itself, a deployment trigger or a push. */
const UNWATCHED = new Set(["system", "trigger", "webhook"]);

/** Rows from before origins were recorded: a person if one was named, otherwise the panel. */
const nobodyWatching = (row: ActionRow): boolean =>
  UNWATCHED.has(row.origin ?? (row.actorEmail === null ? "system" : "session"));

/**
 * A scan, a check or a script that failed with nobody watching. One that a person started, or a
 * program through an API key, fails in front of whoever asked.
 */
export function failureEventOf(row: ActionRow): PanelEvent | null {
  const name = FAILURES[row.type];
  if (name === undefined || row.status !== "failed" || !nobodyWatching(row)) {
    return null;
  }
  return { id: `action:${row.id}`, name, title: `${row.title}: failed`, body: row.error ?? "" };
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
  emitEvent(deps, {
    id: `survey-missed:${project}:${day}`,
    name: "scheduleMissed",
    title: `The security survey of ${project} did not run on ${day}`,
    body: reason,
  });
}
