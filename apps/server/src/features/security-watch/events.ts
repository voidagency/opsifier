import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import type { NewsFinding } from "../../core/db/schema";
import { emit } from "../events/outbox";
import { emitEvent } from "../notifications/service";
import { CHECK_ACTION_TYPE } from "../service-tabs/box-dependencies/service";
import { listDueSchedules } from "../service-tabs/scripts/repo";
import { SCRIPT_ACTION_TYPE } from "../service-tabs/scripts/run";
import { SCAN_ACTION_TYPE } from "../service-tabs/vulnerabilities/service";
import { atLeast, exceptionKey } from "./keys";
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

/** What came or went in the vulnerabilities of one service, wherever it runs, or counts again there. */
export interface Change {
  kind: "new" | "fixed" | "counts_again";
  projectName: string;
  serviceName: string;
  /** What tells this change from any other: the result that made it. */
  reference: string;
  findings: readonly NewsFinding[];
}

/**
 * Tells the programs that follow the project, and keeps what is at the watch's severity or worse for its next
 * message, apart from what an exception covers. A node passes all of it on: its panel knows whom to tell.
 */
export function tellChange(deps: AppDeps, change: Change): void {
  const { kind, projectName, serviceName, reference, findings } = change;
  if (findings.length === 0) {
    return;
  }
  const place = `${projectName}/${serviceName}`;
  if (deps.config.link !== null) {
    noteNews(deps, { kind, projectName, place, findings: [...findings] });
    return;
  }
  for (const { advisory, packageName, installedVersion, severity, excepted } of findings) {
    if (kind === "fixed" || excepted !== true) {
      emit(
        deps,
        kind === "fixed" ? "vulnerability.fixed" : "vulnerability.new",
        projectName,
        serviceName,
        { reference, advisory, package: packageName, version: installedVersion },
        severity,
      );
    }
  }
  const { alertSeverity } = readWatchSettings(deps.db);
  const told = findings.filter(
    ({ severity, excepted }) => excepted !== true && atLeast(severity, alertSeverity),
  );
  if (told.length > 0) {
    noteNews(deps, { kind, projectName, place, findings: told });
  }
}

/** The gap a result made: what is new, and what is gone. The total never alerts by itself. */
export function announceRecorded(deps: AppDeps, recorded: Recorded): void {
  const { result, added, removed } = recorded;
  // The first result of a service has nothing to be compared with: it is where the watch starts from,
  // and the gap alerts, never the total. What it found shows on the Security page.
  if (!recorded.hadBefore) {
    return;
  }
  const { projectName, serviceName } = result;
  const excepted = new Set(
    exceptionsInForce(deps.db, result.createdAt)
      .filter((row) => row.projectName === projectName && row.serviceName === serviceName)
      .map((row) => row.key),
  );
  const news = (found: Parameters<typeof toNews>[0]) => ({
    ...toNews(found),
    ...(excepted.has(found.key) ? { excepted: true as const } : {}),
  });
  const about = { projectName, serviceName, reference: result.id };
  tellChange(deps, { ...about, kind: "new", findings: added.map(news) });
  tellChange(deps, { ...about, kind: "fixed", findings: removed.map(news) });
}

/** A vulnerability whose exception ended, and that is still there: it is announced as new, once. */
export function tellCountsAgain(
  deps: AppDeps,
  {
    projectName,
    serviceName,
    reference,
    finding,
  }: { projectName: string; serviceName: string; reference: string; finding: NewsFinding },
): void {
  const place = `${projectName}/${serviceName}`;
  if (deps.config.link !== null) {
    noteNews(deps, { kind: "counts_again", projectName, place, findings: [finding] });
    return;
  }
  const { advisory, packageName, installedVersion, fixedVersion, severity } = finding;
  emit(
    deps,
    "vulnerability.new",
    projectName,
    serviceName,
    { reference, advisory, package: packageName, version: installedVersion },
    severity,
  );
  if (atLeast(severity, readWatchSettings(deps.db).alertSeverity)) {
    emitEvent(deps, {
      id: `exception-end:${reference}`,
      name: "vulnerabilityNew",
      title: `${advisory} counts again in ${place}: its exception ended`,
      body: `${severity} ${advisory}: ${packageName} ${installedVersion}${
        fixedVersion === null ? "" : `, fixed in ${fixedVersion}`
      }`,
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
    if (finding !== undefined) {
      tellCountsAgain(deps, { ...target, reference: exception.id, finding: toNews(finding) });
    }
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

/** A service that a survey nobody was watching could not look at, and that no scan of its own speaks for. */
export function announceUnread(
  deps: AppDeps,
  { projectName, serviceName }: { projectName: string; serviceName: string },
  windowDay: string | null,
  reason: string,
): void {
  noteNews(deps, { kind: "missed", projectName, place: `${projectName}/${serviceName}`, reason, windowDay });
}

export function announceMissedSurvey(deps: AppDeps, project: string, day: string, reason: string): void {
  emit(deps, "schedule.missed", project, null, { reference: day });
  noteNews(deps, { kind: "missed", projectName: project, reason, windowDay: day });
}
