import {
  defaultWatchSettings,
  type WatchSettings,
  type WatchSource,
  watchSettings,
} from "@opsifier/contract";
import { and, asc, desc, eq, exists, gt, inArray, isNull, lt, lte, max, or, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import type { DbHandle } from "../../core/db";
import {
  securityExceptions,
  securityFindings,
  securityNews,
  securityResults,
  securitySurveys,
  securityWatchProjects,
} from "../../core/db/schema";
import type { ServiceTarget } from "../services/service";
import { getSetting, putSetting } from "../system/repo";

export type SurveyRow = typeof securitySurveys.$inferSelect;
export type ResultRow = typeof securityResults.$inferSelect;
export type FindingRow = typeof securityFindings.$inferSelect;
export type NewFinding = typeof securityFindings.$inferInsert;
export type ExceptionRow = typeof securityExceptions.$inferSelect;
export type NewsRow = typeof securityNews.$inferSelect;
export type NewNews = typeof securityNews.$inferInsert;

const SETTINGS_KEY = "security_watch";
/** When this panel first ran the watch: a window before that was never the watch's to miss. */
const SINCE_KEY = "security_watch_since";
/** When each scan that fails, or project that is not surveyed, was last told of. */
const TOLD_KEY = "security_watch_told";
/** The last thing this panel heard of each node, by the node's id. */
const HEARD_KEY = "security_watch_heard";
/** The nodes whose services the watch looks at, by id, and since when. */
const NODES_KEY = "security_watch_nodes";

/** A setting this version can't read comes back as the default rather than stopping the watch. */
export function readWatchSettings(db: DbHandle): WatchSettings {
  const parsed = watchSettings.safeParse(getSetting(db, SETTINGS_KEY));
  return parsed.success ? parsed.data : defaultWatchSettings;
}

export function saveWatchSettings(db: DbHandle, settings: WatchSettings, now: Date): void {
  putSetting(db, SETTINGS_KEY, settings, now);
}

const watchedSince = z.record(z.string(), z.number().int());

/** None until somebody says so: a scan takes room and memory on the server it runs on. */
export function readWatchedNodes(db: DbHandle): Record<string, number> {
  const parsed = watchedSince.safeParse(getSetting(db, NODES_KEY));
  return parsed.success ? parsed.data : {};
}

export function saveWatchedNodes(db: DbHandle, nodes: Record<string, number>, now: Date): void {
  putSetting(db, NODES_KEY, nodes, now);
}

export function watchSince(db: DbHandle, now: Date): number {
  const stored = getSetting(db, SINCE_KEY);
  if (typeof stored === "number") {
    return stored;
  }
  putSetting(db, SINCE_KEY, now.getTime(), now);
  return now.getTime();
}

export function watchedFlags(db: DbHandle): Map<string, boolean> {
  return new Map(
    db
      .select()
      .from(securityWatchProjects)
      .all()
      .map((row) => [row.projectName, row.watched]),
  );
}

export function setProjectWatched(db: DbHandle, project: string, watched: boolean, now: Date): void {
  db.insert(securityWatchProjects)
    .values({ projectName: project, watched, updatedAt: now })
    .onConflictDoUpdate({ target: securityWatchProjects.projectName, set: { watched, updatedAt: now } })
    .run();
}

// Surveys

export function insertSurvey(db: DbHandle, row: typeof securitySurveys.$inferInsert): SurveyRow {
  db.insert(securitySurveys).values(row).run();
  return findSurveyById(db, row.id) as SurveyRow;
}

export function updateSurvey(
  db: DbHandle,
  id: string,
  set: Partial<typeof securitySurveys.$inferInsert>,
): void {
  db.update(securitySurveys).set(set).where(eq(securitySurveys.id, id)).run();
}

export const findSurveyById = (db: DbHandle, id: string): SurveyRow | undefined =>
  db.select().from(securitySurveys).where(eq(securitySurveys.id, id)).get();

export function findSurvey(db: DbHandle, project: string, id: string): SurveyRow | undefined {
  return db
    .select()
    .from(securitySurveys)
    .where(and(eq(securitySurveys.projectName, project), eq(securitySurveys.id, id)))
    .get();
}

export function listSurveys(db: DbHandle, project: string, limit: number, before?: string): SurveyRow[] {
  const cursor = before === undefined ? undefined : findSurvey(db, project, before);
  return db
    .select()
    .from(securitySurveys)
    .where(
      and(
        eq(securitySurveys.projectName, project),
        cursor === undefined
          ? undefined
          : or(
              lt(securitySurveys.startedAt, cursor.startedAt),
              and(eq(securitySurveys.startedAt, cursor.startedAt), lt(securitySurveys.id, cursor.id)),
            ),
      ),
    )
    .orderBy(desc(securitySurveys.startedAt), desc(securitySurveys.id))
    .limit(limit)
    .all();
}

export const runningSurveys = (db: DbHandle): SurveyRow[] =>
  db.select().from(securitySurveys).where(eq(securitySurveys.status, "running")).all();

/** The newest survey of each project, whatever became of it. */
export function latestSurveys(db: DbHandle): Map<string, SurveyRow> {
  const latest = new Map<string, SurveyRow>();
  for (const row of db.select().from(securitySurveys).orderBy(asc(securitySurveys.startedAt)).all()) {
    latest.set(row.projectName, row);
  }
  return latest;
}

/** The newest survey of each project that went through, done or not: a missed one never ran. */
export function latestRanSurveys(db: DbHandle): Map<string, SurveyRow> {
  const latest = new Map<string, SurveyRow>();
  const rows = db
    .select()
    .from(securitySurveys)
    .where(inArray(securitySurveys.status, ["running", "done", "failed", "cancelled"]))
    .orderBy(asc(securitySurveys.startedAt))
    .all();
  for (const row of rows) {
    latest.set(row.projectName, row);
  }
  return latest;
}

export function surveysOfWindow(db: DbHandle, day: string): SurveyRow[] {
  return db.select().from(securitySurveys).where(eq(securitySurveys.windowDay, day)).all();
}

// Results

const isTarget = (target: ServiceTarget, source?: WatchSource): SQL | undefined =>
  and(
    eq(securityResults.projectName, target.projectName),
    eq(securityResults.serviceName, target.serviceName),
    source === undefined ? undefined : eq(securityResults.source, source),
  );

export function lastResult(db: DbHandle, target: ServiceTarget, source: WatchSource): ResultRow | undefined {
  return db
    .select()
    .from(securityResults)
    .where(isTarget(target, source))
    .orderBy(desc(securityResults.seq))
    .limit(1)
    .get();
}

export function resultBefore(db: DbHandle, result: ResultRow): ResultRow | undefined {
  return db
    .select()
    .from(securityResults)
    .where(and(isTarget(result, result.source), lt(securityResults.seq, result.seq)))
    .orderBy(desc(securityResults.seq))
    .limit(1)
    .get();
}

export function findResult(db: DbHandle, target: ServiceTarget, id: string): ResultRow | undefined {
  return db
    .select()
    .from(securityResults)
    .where(and(isTarget(target), eq(securityResults.id, id)))
    .get();
}

export const findResultByAction = (db: DbHandle, actionId: string): ResultRow | undefined =>
  db.select().from(securityResults).where(eq(securityResults.actionId, actionId)).get();

export function listResults(
  db: DbHandle,
  target: ServiceTarget,
  options: { source?: WatchSource; limit: number; before?: string },
): ResultRow[] {
  const cursor = options.before === undefined ? undefined : findResult(db, target, options.before);
  return db
    .select()
    .from(securityResults)
    .where(
      and(
        isTarget(target, options.source),
        cursor === undefined
          ? undefined
          : or(
              lt(securityResults.createdAt, cursor.createdAt),
              and(eq(securityResults.createdAt, cursor.createdAt), lt(securityResults.seq, cursor.seq)),
              and(
                eq(securityResults.createdAt, cursor.createdAt),
                eq(securityResults.seq, cursor.seq),
                lt(securityResults.id, cursor.id),
              ),
            ),
      ),
    )
    .orderBy(desc(securityResults.createdAt), desc(securityResults.seq), desc(securityResults.id))
    .limit(options.limit)
    .all();
}

/** When something was last found out about each service, by {@link readingKey}. */
export function lastReadings(db: DbHandle, projects?: readonly string[]): Map<string, Date> {
  const { projectName, serviceName, source, createdAt } = securityResults;
  return new Map(
    db
      .select({ projectName, serviceName, source, at: max(createdAt) })
      .from(securityResults)
      .where(projects === undefined ? undefined : inArray(projectName, [...projects]))
      .groupBy(projectName, serviceName, source)
      .all()
      .flatMap((row) => (row.at === null ? [] : [[readingKey(row, row.source), row.at] as const])),
  );
}

export const readingKey = (target: ServiceTarget, source: WatchSource): string =>
  `${target.projectName}/${target.serviceName} ${source}`;

export function insertResult(db: DbHandle, row: typeof securityResults.$inferInsert): void {
  db.insert(securityResults).values(row).run();
}

export function linkResultToSurvey(db: DbHandle, resultId: string, surveyId: string): void {
  db.update(securityResults).set({ surveyId }).where(eq(securityResults.id, resultId)).run();
}

export const resultsOfSurvey = (db: DbHandle, surveyId: string): ResultRow[] =>
  db.select().from(securityResults).where(eq(securityResults.surveyId, surveyId)).all();

// Findings

const isFindingTarget = (target: ServiceTarget, source?: WatchSource): SQL | undefined =>
  and(
    eq(securityFindings.projectName, target.projectName),
    eq(securityFindings.serviceName, target.serviceName),
    source === undefined ? undefined : eq(securityFindings.source, source),
  );

export function openFindings(db: DbHandle, target: ServiceTarget, source: WatchSource): FindingRow[] {
  return db
    .select()
    .from(securityFindings)
    .where(and(isFindingTarget(target, source), isNull(securityFindings.goneSeq)))
    .all();
}

/** Every finding of a service there at result `from` or at result `to`, or in between. */
export function findingsAround(
  db: DbHandle,
  target: ServiceTarget,
  source: WatchSource,
  from: number,
  to: number,
): FindingRow[] {
  return db
    .select()
    .from(securityFindings)
    .where(
      and(
        isFindingTarget(target, source),
        lte(securityFindings.firstSeq, to),
        or(isNull(securityFindings.goneSeq), gt(securityFindings.goneSeq, from)),
      ),
    )
    .all();
}

/** Findings there now, of the projects given, or of all of them. */
export function allOpenFindings(db: DbHandle, projects?: readonly string[]): FindingRow[] {
  return db
    .select()
    .from(securityFindings)
    .where(
      and(
        isNull(securityFindings.goneSeq),
        projects === undefined ? undefined : inArray(securityFindings.projectName, [...projects]),
      ),
    )
    .all();
}

export function insertFindings(db: DbHandle, rows: readonly NewFinding[]): void {
  // SQLite takes so many variables per statement: a few hundred rows at a time.
  for (let start = 0; start < rows.length; start += 200) {
    db.insert(securityFindings)
      .values(rows.slice(start, start + 200))
      .run();
  }
}

export function closeFindings(db: DbHandle, ids: readonly number[], goneSeq: number, goneAt: Date): void {
  for (let start = 0; start < ids.length; start += 500) {
    db.update(securityFindings)
      .set({ goneSeq, goneAt })
      .where(inArray(securityFindings.id, ids.slice(start, start + 500)))
      .run();
  }
}

export function refreshFinding(
  db: DbHandle,
  id: number,
  set: Pick<NewFinding, "severity" | "fixedVersion" | "title" | "url">,
): void {
  db.update(securityFindings).set(set).where(eq(securityFindings.id, id)).run();
}

// Exceptions

export function insertException(db: DbHandle, row: typeof securityExceptions.$inferInsert): void {
  db.insert(securityExceptions).values(row).run();
}

export function findException(db: DbHandle, target: ServiceTarget, id: string): ExceptionRow | undefined {
  return db
    .select()
    .from(securityExceptions)
    .where(
      and(
        eq(securityExceptions.projectName, target.projectName),
        eq(securityExceptions.serviceName, target.serviceName),
        eq(securityExceptions.id, id),
      ),
    )
    .get();
}

export function listExceptions(
  db: DbHandle,
  target?: ServiceTarget,
  projects?: readonly string[],
): ExceptionRow[] {
  return db
    .select()
    .from(securityExceptions)
    .where(
      and(
        target === undefined ? undefined : eq(securityExceptions.projectName, target.projectName),
        target === undefined ? undefined : eq(securityExceptions.serviceName, target.serviceName),
        projects === undefined ? undefined : inArray(securityExceptions.projectName, [...projects]),
      ),
    )
    .orderBy(desc(securityExceptions.createdAt), desc(securityExceptions.id))
    .all();
}

/** In force at `at`: made by then, not yet at its end, and not ended early. */
export function exceptionsInForce(db: DbHandle, at: Date): ExceptionRow[] {
  return db
    .select()
    .from(securityExceptions)
    .where(
      and(
        lte(securityExceptions.createdAt, at),
        gt(securityExceptions.endsAt, at),
        or(isNull(securityExceptions.endedAt), gt(securityExceptions.endedAt, at)),
      ),
    )
    .all();
}

export function endException(db: DbHandle, id: string, endedAt: Date): void {
  db.update(securityExceptions).set({ endedAt }).where(eq(securityExceptions.id, id)).run();
}

/** Exceptions past their date whose end nobody announced yet. */
export function exceptionsToAnnounce(db: DbHandle, now: Date): ExceptionRow[] {
  return db
    .select()
    .from(securityExceptions)
    .where(
      and(
        isNull(securityExceptions.announcedAt),
        or(lte(securityExceptions.endsAt, now), lte(securityExceptions.endedAt, now)),
      ),
    )
    .all();
}

export function markAnnounced(db: DbHandle, id: string, at: Date): void {
  db.update(securityExceptions).set({ announcedAt: at }).where(eq(securityExceptions.id, id)).run();
}

// What is still to be told

export function insertNews(db: DbHandle, row: NewNews): void {
  db.insert(securityNews).values(row).run();
}

/** In the order it came. */
export const listNews = (db: DbHandle): NewsRow[] =>
  db.select().from(securityNews).orderBy(asc(securityNews.id)).all();

export function deleteNews(db: DbHandle, upTo: number): void {
  db.delete(securityNews).where(lte(securityNews.id, upTo)).run();
}

export const deleteNewsBefore = (db: DbHandle, before: Date): void => {
  db.delete(securityNews).where(lt(securityNews.createdAt, before)).run();
};

type Heard = Readonly<Record<string, { id: number; at: number }>>;
export const readHeard = (db: DbHandle): Heard => (getSetting(db, HEARD_KEY) ?? {}) as Heard;

export function saveHeard(db: DbHandle, heard: Heard, now: Date): void {
  putSetting(db, HEARD_KEY, heard, now);
}

export const readToldFailures = (db: DbHandle): Record<string, number> =>
  (getSetting(db, TOLD_KEY) ?? {}) as Record<string, number>;

export function saveToldFailures(db: DbHandle, told: Readonly<Record<string, number>>, now: Date): void {
  putSetting(db, TOLD_KEY, told, now);
}

// Upkeep

/**
 * Lets go of what is older than the watch keeps: results and surveys, findings gone before then, and
 * exceptions that ended before then. What is still there now always stays.
 */
export function pruneWatch(db: DbHandle, before: Date): void {
  // Even after a long pause, keep one baseline per target. The sequence numbers on open
  // findings must still refer to the same history when the next observation arrives.
  const newer = alias(securityResults, "newer");
  const superseded = db
    .select({ id: newer.id })
    .from(newer)
    .where(
      and(
        eq(newer.projectName, securityResults.projectName),
        eq(newer.serviceName, securityResults.serviceName),
        eq(newer.source, securityResults.source),
        gt(newer.seq, securityResults.seq),
      ),
    );
  db.delete(securityResults)
    .where(and(lt(securityResults.createdAt, before), exists(superseded)))
    .run();
  db.delete(securitySurveys).where(lt(securitySurveys.startedAt, before)).run();
  db.delete(securityFindings).where(lt(securityFindings.goneAt, before)).run();
  db.delete(securityExceptions)
    .where(or(lt(securityExceptions.endsAt, before), lt(securityExceptions.endedAt, before)))
    .run();
}

/** What the watch knows of a service follows it to its new name or project. */
export function moveWatchRecords(
  db: DbHandle,
  from: { project: string; name: string },
  to: { project: string; name: string },
): void {
  const set = { projectName: to.project, serviceName: to.name };
  db.update(securityResults)
    .set(set)
    .where(and(eq(securityResults.projectName, from.project), eq(securityResults.serviceName, from.name)))
    .run();
  db.update(securityFindings)
    .set(set)
    .where(and(eq(securityFindings.projectName, from.project), eq(securityFindings.serviceName, from.name)))
    .run();
  db.update(securityExceptions)
    .set(set)
    .where(
      and(eq(securityExceptions.projectName, from.project), eq(securityExceptions.serviceName, from.name)),
    )
    .run();
  // What is still to be told of it is told by the name people know it by now.
  db.update(securityNews)
    .set({ projectName: to.project, place: `${to.project}/${to.name}` })
    .where(eq(securityNews.place, `${from.project}/${from.name}`))
    .run();
}
