import {
  type CreateWatchExceptionRequest,
  MAX_EXCEPTION_DAYS,
  MAX_PROJECT_FINDINGS,
  type ProjectVulnerabilities,
  type ProjectWatch,
  type SecurityOverview,
  type VulnerabilitySeverity,
  type WatchDiff,
  type WatchException,
  type WatchedService,
  type WatchFinding,
  type WatchHistory,
  type WatchOpen,
  type WatchResult,
  type WatchSettings,
  type WatchSource,
  type WatchSurvey,
  type WatchSurveyList,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { badRequest, notFound } from "../../core/errors";
import { listNodeRows } from "../nodes/repo";
import { requireNode } from "../nodes/service";
import { listProjects } from "../projects/repo";
import { listServiceRecords, type ServiceRecord } from "../services/repo";
import { requireProject, requireService, type ServiceTarget } from "../services/service";
import { atLeast, classify, countBySeverity, exceptionKey, watchId, worstFirst } from "./keys";
import { plannedTargets } from "./look";
import {
  allOpenFindings,
  type ExceptionRow,
  endException,
  exceptionsInForce,
  type FindingRow,
  findException,
  findingsAround,
  findResult,
  findSurvey,
  insertException,
  lastReadings,
  lastResult,
  latestRanSurveys,
  latestSurveys,
  listExceptions,
  listResults,
  listSurveys,
  openFindings,
  type ResultRow,
  readingKey,
  readWatchedNodes,
  readWatchSettings,
  resultBefore,
  runningSurveys,
  type SurveyRow,
  saveWatchedNodes,
  saveWatchSettings,
  setProjectWatched,
  watchedFlags,
} from "./repo";
import { nextSurveyAt, watchSchedulerFor } from "./scheduler";

const DAY_MS = 86_400_000;
const iso = (date: Date) => date.toISOString();
const isoOrNull = (date: Date | null) => (date === null ? null : date.toISOString());

export function toSurvey(row: SurveyRow): WatchSurvey {
  return {
    id: row.id,
    projectName: row.projectName,
    trigger: row.trigger,
    status: row.status,
    actionId: row.actionId,
    reason: row.reason,
    startedAt: iso(row.startedAt),
    finishedAt: isoOrNull(row.finishedAt),
    counts: row.counts,
    new: row.newCount,
    fixed: row.fixedCount,
    targets: row.targets,
  };
}

export function toResult(row: ResultRow): WatchResult {
  return {
    id: row.id,
    projectName: row.projectName,
    serviceName: row.serviceName,
    source: row.source,
    surveyId: row.surveyId,
    actionId: row.actionId,
    imageId: row.imageId,
    databaseUpdatedAt: isoOrNull(row.databaseUpdatedAt),
    counts: row.counts,
    total: row.total,
    new: row.newCount,
    fixed: row.fixedCount,
    unchanged: row.unchangedCount,
    partial: row.partial,
    fingerprint: row.fingerprint,
    at: iso(row.createdAt),
  };
}

const isActive = (row: ExceptionRow, now: number) =>
  row.createdAt.getTime() <= now &&
  row.endsAt.getTime() > now &&
  (row.endedAt === null || row.endedAt.getTime() > now);

export function toException(row: ExceptionRow, now: number): WatchException {
  return {
    id: row.id,
    projectName: row.projectName,
    serviceName: row.serviceName,
    source: row.source,
    key: row.key,
    advisory: row.advisory,
    packageName: row.packageName,
    installedVersion: row.installedVersion,
    location: row.location,
    kind: row.kind,
    reason: row.reason,
    author: row.author,
    createdAt: iso(row.createdAt),
    endsAt: iso(row.endsAt),
    endedAt: isoOrNull(row.endedAt),
    active: isActive(row, now),
  };
}

function toFinding(row: FindingRow, exception: WatchException | undefined): WatchFinding {
  return {
    key: row.key,
    source: row.source,
    advisory: row.advisory,
    packageName: row.packageName,
    installedVersion: row.installedVersion,
    location: row.location,
    severity: row.severity,
    fixedVersion: row.fixedVersion,
    title: row.title,
    url: row.url,
    firstSeenAt: iso(row.firstSeenAt),
    goneAt: isoOrNull(row.goneAt),
    exception: exception ?? null,
  };
}

/** The exceptions in force now, by service and key. */
function exceptionsNow(deps: AppDeps): Map<string, WatchException> {
  const now = deps.now();
  return new Map(
    exceptionsInForce(deps.db, new Date(now)).map((row) => [
      exceptionKey(row.projectName, row.serviceName, row.key),
      toException(row, now),
    ]),
  );
}

/** What still waits for somebody among `findings`, all of them there now. */
function openOf(
  deps: AppDeps,
  findings: readonly FindingRow[],
  inForce: Map<string, WatchException>,
): WatchOpen {
  const now = deps.now();
  const counted = findings.filter(
    (row) => !inForce.has(exceptionKey(row.projectName, row.serviceName, row.key)),
  );
  const oldest = counted.reduce<number | null>(
    (soonest, row) =>
      soonest === null || row.firstSeenAt.getTime() < soonest ? row.firstSeenAt.getTime() : soonest,
    null,
  );
  return {
    counts: countBySeverity(counted),
    total: counted.length,
    newThisWeek: counted.filter((row) => now - row.firstSeenAt.getTime() < 7 * DAY_MS).length,
    oldestSince: oldest === null ? null : new Date(oldest).toISOString(),
    excepted: findings.length - counted.length,
  };
}

const NOT_DEPLOYED = "It was never deployed: there is no image to read.";

/** What the watch knows of each of these services, all of them on this server. */
function watchedServices(
  records: readonly ServiceRecord[],
  readings: ReadonlyMap<string, Date>,
): WatchedService[] {
  return records.flatMap((record) =>
    plannedTargets([record]).map(({ serviceName, source, skip }): WatchedService => {
      const at = readings.get(readingKey({ projectName: record.projectName, serviceName }, source));
      const base = { serviceName, node: null, source };
      const why = skip ?? (source === "image" && record.deployed === null ? NOT_DEPLOYED : null);
      if (why !== null) {
        return { ...base, state: "left_out", readAt: null, reason: why };
      }
      return {
        ...base,
        state: at === undefined ? "never" : "read",
        readAt: isoOrNull(at ?? null),
        reason: null,
      };
    }),
  );
}

function projectWatchOf(
  deps: AppDeps,
  project: { name: string; expiresAt: Date | null },
  context: {
    settings: WatchSettings;
    flags: Map<string, boolean>;
    latest: Map<string, SurveyRow>;
    ran: Map<string, SurveyRow>;
    findings: readonly FindingRow[];
    inForce: Map<string, WatchException>;
    records: readonly ServiceRecord[];
    readings: ReadonlyMap<string, Date>;
  },
): ProjectWatch {
  const watched = context.flags.get(project.name) !== false;
  const ephemeral = project.expiresAt !== null;
  const last = context.latest.get(project.name);
  const ran = context.ran.get(project.name);
  const next = nextSurveyAt(
    deps.now(),
    context.settings,
    ran === undefined ? null : ran.startedAt.getTime(),
    watched && !ephemeral,
  );
  return {
    projectName: project.name,
    watched,
    ephemeral,
    open: openOf(
      deps,
      context.findings.filter((row) => row.projectName === project.name),
      context.inForce,
    ),
    lastSurvey: last === undefined ? null : toSurvey(last),
    surveyedAt: ran === undefined ? null : ran.startedAt.toISOString(),
    nextAt: next === null ? null : new Date(next).toISOString(),
    services: watchedServices(
      context.records.filter((record) => record.projectName === project.name),
      context.readings,
    ),
  };
}

/** Of one project, or of all of them. */
function watchContext(deps: AppDeps, project?: string) {
  const projects = project === undefined ? undefined : [project];
  return {
    records: listServiceRecords(deps.db, project),
    readings: lastReadings(deps.db, projects),
    settings: readWatchSettings(deps.db),
    flags: watchedFlags(deps.db),
    latest: latestSurveys(deps.db),
    ran: latestRanSurveys(deps.db),
    findings: allOpenFindings(deps.db, projects),
    inForce: exceptionsNow(deps),
  };
}

export function readOverview(deps: AppDeps): SecurityOverview {
  const context = watchContext(deps);
  const running = runningSurveys(deps.db)[0];
  return {
    settings: context.settings,
    open: openOf(deps, context.findings, context.inForce),
    running: running === undefined ? null : toSurvey(running),
    heldBack: watchSchedulerFor(deps)?.heldBack ?? null,
    projects: listProjects(deps.db).map((project) => projectWatchOf(deps, project, context)),
  };
}

export function readProjectWatch(deps: AppDeps, projectName: string): ProjectWatch {
  const project = requireProject(deps, projectName);
  return projectWatchOf(deps, project, watchContext(deps, projectName));
}

/** What this server found in its own services of a project and is still there, this severe or worse. */
export function readProjectVulnerabilities(
  deps: AppDeps,
  projectName: string,
  severity: VulnerabilitySeverity,
): ProjectVulnerabilities {
  requireProject(deps, projectName);
  const inForce = exceptionsNow(deps);
  const all = allOpenFindings(deps.db, [projectName])
    .filter((row) => atLeast(row.severity, severity))
    .sort(worstFirst);
  return {
    projectName,
    services: watchedServices(listServiceRecords(deps.db, projectName), lastReadings(deps.db, [projectName])),
    findings: all.slice(0, MAX_PROJECT_FINDINGS).map((row) => ({
      ...toFinding(row, inForce.get(exceptionKey(row.projectName, row.serviceName, row.key))),
      serviceName: row.serviceName,
      node: null,
    })),
    omitted: Math.max(0, all.length - MAX_PROJECT_FINDINGS),
  };
}

export function saveSettings(
  deps: AppDeps,
  settings: WatchSettings,
  actorEmail: string | undefined,
): SecurityOverview {
  saveWatchSettings(deps.db, settings, new Date(deps.now()));
  deps.actions.record({
    type: "security.settings",
    title: settings.enabled
      ? `Survey projects between ${settings.windowStart}:00 and ${settings.windowEnd}:00 UTC, alert from ${settings.alertSeverity}, keep ${settings.retentionDays} days`
      : "Stop surveying projects by themselves",
    actorEmail,
  });
  return readOverview(deps);
}

/**
 * Has the watch look at the services of a node from now on, or stop. What it found there stays there, and what
 * somebody scans by hand is kept there as before.
 */
export function setNodeWatched(
  deps: AppDeps,
  name: string,
  watched: boolean,
  actorEmail: string | undefined,
): SecurityOverview {
  const node = requireNode(deps, name);
  const known = new Set(listNodeRows(deps.db).map(({ id }) => id));
  const others = Object.entries(readWatchedNodes(deps.db)).filter(([id]) => known.has(id) && id !== node.id);
  const since = readWatchedNodes(deps.db)[node.id] ?? deps.now();
  saveWatchedNodes(
    deps.db,
    { ...Object.fromEntries(others), ...(watched ? { [node.id]: since } : {}) },
    new Date(deps.now()),
  );
  deps.actions.record({
    type: "security.node",
    title: watched
      ? `Have the watch look at the services of ${name}`
      : `Stop the watch from looking at the services of ${name}`,
    actorEmail,
  });
  return readOverview(deps);
}

export function setWatched(
  deps: AppDeps,
  projectName: string,
  watched: boolean,
  actorEmail: string | undefined,
): ProjectWatch {
  requireProject(deps, projectName);
  setProjectWatched(deps.db, projectName, watched, new Date(deps.now()));
  deps.actions.record({
    type: "security.project",
    title: watched ? `Survey ${projectName} every night` : `Leave ${projectName} out of the nightly surveys`,
    projectName,
    actorEmail,
  });
  return readProjectWatch(deps, projectName);
}

export function readSurveys(
  deps: AppDeps,
  projectName: string,
  limit: number,
  before?: string,
): WatchSurveyList {
  requireProject(deps, projectName);
  const rows = listSurveys(deps.db, projectName, limit + 1, before);
  const page = rows.slice(0, limit);
  return {
    items: page.map(toSurvey),
    nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
  };
}

export function readSurvey(deps: AppDeps, projectName: string, id: string): WatchSurvey {
  requireProject(deps, projectName);
  const row = findSurvey(deps.db, projectName, id);
  if (row === undefined) {
    throw notFound("This survey does not exist, or is no longer kept.");
  }
  return toSurvey(row);
}

export function readHistory(
  deps: AppDeps,
  target: ServiceTarget,
  query: { source?: WatchSource; limit: number; before?: string },
): WatchHistory {
  requireService(deps, target);
  const rows = listResults(deps.db, target, { ...query, limit: query.limit + 1 });
  const page = rows.slice(0, query.limit);
  return {
    items: page.map(toResult),
    nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
  };
}

function requireResult(deps: AppDeps, target: ServiceTarget, id: string): ResultRow {
  const row = findResult(deps.db, target, id);
  if (row === undefined) {
    throw notFound("This result does not exist, or is no longer kept.");
  }
  return row;
}

/**
 * What changed between two results of a service, by key: by default between its newest and the one
 * before. Each finding comes with the exception it is under now.
 */
export function readDiff(
  deps: AppDeps,
  target: ServiceTarget,
  query: { source?: WatchSource; from?: string; to?: string },
): WatchDiff {
  requireService(deps, target);
  const to =
    query.to === undefined
      ? (lastResult(deps.db, target, query.source ?? "image") ??
        (query.source === undefined ? lastResult(deps.db, target, "dependencies") : undefined))
      : requireResult(deps, target, query.to);
  if (to === undefined) {
    return { from: null, to: null, new: [], fixed: [], unchanged: 0 };
  }
  const from = query.from === undefined ? resultBefore(deps.db, to) : requireResult(deps, target, query.from);
  if (from !== undefined && (from.source !== to.source || from.seq >= to.seq)) {
    throw badRequest("results_out_of_order", "Compare an older result with a newer one, of the same kind.");
  }
  const lower = from?.seq ?? to.seq;
  const intervals = findingsAround(deps.db, target, to.source, lower, to.seq);
  const { added, removed, kept } = classify(intervals, from?.seq ?? null, to.seq);
  const inForce = exceptionsNow(deps);
  const finding = (row: FindingRow) =>
    toFinding(row, inForce.get(exceptionKey(row.projectName, row.serviceName, row.key)));
  return {
    from: from === undefined ? null : toResult(from),
    to: toResult(to),
    new: added.map(finding),
    fixed: removed.map(finding),
    unchanged: kept.length,
  };
}

/** A day alone means the end of that day, in UTC. */
function endOf(value: string): Date {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T23:59:59.999Z`) : new Date(value);
}

/**
 * Exceptions on what the service has now that matches the request: one per vulnerability, each with
 * its reason, its author and an end date within a year.
 */
export function createExceptions(
  deps: AppDeps,
  target: ServiceTarget,
  request: CreateWatchExceptionRequest,
  author: string | undefined,
): WatchException[] {
  requireService(deps, target);
  const now = deps.now();
  const endsAt = endOf(request.endsAt);
  if (endsAt.getTime() <= now) {
    throw badRequest("exception_end_past", "The end date is already past.", {
      endsAt: "Must be in the future",
    });
  }
  if (endsAt.getTime() > now + MAX_EXCEPTION_DAYS * DAY_MS) {
    throw badRequest("exception_too_long", `An exception lasts ${MAX_EXCEPTION_DAYS} days at most.`, {
      endsAt: `At most ${MAX_EXCEPTION_DAYS} days ahead`,
    });
  }
  const matching = [
    ...openFindings(deps.db, target, "image"),
    ...openFindings(deps.db, target, "dependencies"),
  ].filter(
    (row) =>
      row.advisory === request.advisory &&
      (request.packageName === undefined || row.packageName === request.packageName) &&
      (request.installedVersion === undefined || row.installedVersion === request.installedVersion) &&
      (request.location === undefined || row.location === request.location),
  );
  if (matching.length === 0) {
    throw notFound("This service has no such vulnerability now.");
  }
  const created: WatchException[] = [];
  for (const row of matching) {
    const exception: ExceptionRow = {
      id: watchId(),
      projectName: target.projectName,
      serviceName: target.serviceName,
      source: row.source,
      key: row.key,
      advisory: row.advisory,
      packageName: row.packageName,
      installedVersion: row.installedVersion,
      location: row.location,
      kind: request.kind,
      reason: request.reason,
      author: author ?? null,
      createdAt: new Date(now),
      endsAt,
      endedAt: null,
      announcedAt: null,
    };
    insertException(deps.db, exception);
    created.push(toException(exception, now));
  }
  deps.actions.record({
    type: "security.exception",
    title: `${request.kind === "false_positive" ? "Mark" : "Accept"} ${request.advisory} in ${target.projectName}/${target.serviceName}${
      request.kind === "false_positive" ? " as a false positive" : " as a risk"
    } until ${endsAt.toISOString().slice(0, 10)}`,
    ...target,
    actorEmail: author,
  });
  return created;
}

export function endExceptionNow(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
  actorEmail: string | undefined,
): WatchException {
  requireService(deps, target);
  const row = findException(deps.db, target, id);
  if (row === undefined) {
    throw notFound("This exception does not exist, or is no longer kept.");
  }
  const now = deps.now();
  if (isActive(row, now)) {
    endException(deps.db, id, new Date(now));
    deps.actions.record({
      type: "security.exception",
      title: `End the exception on ${row.advisory} in ${target.projectName}/${target.serviceName}`,
      ...target,
      actorEmail,
    });
  }
  return toException(findException(deps.db, target, id) as ExceptionRow, now);
}

export function readServiceExceptions(deps: AppDeps, target: ServiceTarget): WatchException[] {
  requireService(deps, target);
  const now = deps.now();
  return listExceptions(deps.db, target).map((row) => toException(row, now));
}

export function readAllExceptions(deps: AppDeps, state: "active" | "all"): WatchException[] {
  const now = deps.now();
  return listExceptions(deps.db)
    .map((row) => toException(row, now))
    .filter((exception) => state === "all" || exception.active);
}
