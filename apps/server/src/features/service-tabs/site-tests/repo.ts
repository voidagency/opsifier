import {
  defaultSiteTestSettings,
  KEPT_TEST_RUNS,
  type SiteTestSettings,
  siteTestSettings,
  type TestRun,
  type TestRunDetail,
} from "@opsifier/contract";
import { and, desc, eq, getTableColumns, gte, notInArray, type SQL, sql } from "drizzle-orm";
import type { Db, DbHandle } from "../../../core/db";
import { checkedDeploys, siteTestSettings as settingsTable, testRuns } from "../../../core/db/schema";
import type { ServiceTarget } from "../../services/service";

export type TestRunRow = typeof testRuns.$inferSelect;
export type NewTestRun = typeof testRuns.$inferInsert;
/** A run without what it found, which can be long. */
export type TestRunHeading = Omit<TestRunRow, "findings">;

const { findings: _findings, ...headingColumns } = getTableColumns(testRuns);

const isService = ({ projectName, serviceName }: ServiceTarget): SQL | undefined =>
  and(eq(testRuns.projectName, projectName), eq(testRuns.serviceName, serviceName));

/** The one kept last comes first when two began at the same moment. */
const newestFirst = [desc(testRuns.startedAt), sql`rowid desc`];

/** Keeps a run, and lets the oldest go past KEPT_TEST_RUNS. Their files go with {@link listRunIds}. */
export function insertTestRun(db: Db, run: NewTestRun): void {
  const target = { projectName: run.projectName, serviceName: run.serviceName };
  db.transaction((tx) => {
    tx.insert(testRuns).values(run).run();
    const kept = tx
      .select({ id: testRuns.id })
      .from(testRuns)
      .where(isService(target))
      .orderBy(...newestFirst)
      .limit(KEPT_TEST_RUNS)
      .all()
      .map((row) => row.id);
    tx.delete(testRuns)
      .where(and(isService(target), notInArray(testRuns.id, kept)))
      .run();
  });
}

/** Newest first, without what they found. */
export const listTestRuns = (db: DbHandle, target: ServiceTarget): TestRunHeading[] =>
  db
    .select(headingColumns)
    .from(testRuns)
    .where(isService(target))
    .orderBy(...newestFirst)
    .all();

export const findTestRun = (db: DbHandle, target: ServiceTarget, id: string): TestRunRow | undefined =>
  db
    .select()
    .from(testRuns)
    .where(and(isService(target), eq(testRuns.id, id)))
    .get();

/** The run stays, without the report that was too heavy to keep beside newer ones. */
export function forgetReport(db: DbHandle, id: string): void {
  db.update(testRuns).set({ reportBytes: null }).where(eq(testRuns.id, id)).run();
}

/**
 * Every run the panel knows, whichever service it is of, and every deployment that checked itself: the only
 * ones whose files are worth keeping.
 */
export const listRunIds = (db: DbHandle): Set<string> =>
  new Set(
    [
      ...db.select({ id: testRuns.id }).from(testRuns).all(),
      ...db.select({ id: checkedDeploys.id }).from(checkedDeploys).all(),
    ].map((row) => row.id),
  );

export function readSettings(db: DbHandle, { projectName, serviceName }: ServiceTarget): SiteTestSettings {
  const row = db
    .select({ settings: settingsTable.settings })
    .from(settingsTable)
    .where(and(eq(settingsTable.projectName, projectName), eq(settingsTable.serviceName, serviceName)))
    .get();
  return siteTestSettings.catch(defaultSiteTestSettings).parse(row?.settings ?? defaultSiteTestSettings);
}

/** Whether some service has its pages checked after each of its deployments. */
const checksFollowDeployments = (db: DbHandle): boolean =>
  db
    .select({ settings: settingsTable.settings })
    .from(settingsTable)
    .all()
    .some(({ settings }) => settings.afterDeploy);

/** A project that is worked on is tested more often than this. */
const BROWSER_KEPT_MS = 30 * 24 * 60 * 60_000;

/**
 * What this server still needs browsers for: the versions of Playwright its tests ran with in the last
 * month, and whether it opens pages at deployments, which it does with the newest it has.
 */
export function browsersInUse(db: DbHandle, now: number): { versions: Set<string>; newest: boolean } {
  const since = new Date(now - BROWSER_KEPT_MS);
  const runs = db
    .select({ version: testRuns.playwright })
    .from(testRuns)
    .where(gte(testRuns.startedAt, since))
    .all();
  const checked = db
    .select({ id: checkedDeploys.id })
    .from(checkedDeploys)
    .where(gte(checkedDeploys.startedAt, since))
    .limit(1)
    .get();
  return {
    versions: new Set(runs.map(({ version }) => version)),
    newest: checked !== undefined || checksFollowDeployments(db),
  };
}

export function writeSettings(
  db: DbHandle,
  { projectName, serviceName }: ServiceTarget,
  settings: SiteTestSettings,
): void {
  db.insert(settingsTable)
    .values({ projectName, serviceName, settings })
    .onConflictDoUpdate({
      target: [settingsTable.projectName, settingsTable.serviceName],
      set: { settings },
    })
    .run();
}

/** A copy of a service has the same pages to check as the service it was copied from. Its runs start anew. */
export function copyTestSettings(db: DbHandle, from: ServiceTarget, to: ServiceTarget): void {
  const row = db
    .select({ settings: settingsTable.settings })
    .from(settingsTable)
    .where(
      and(eq(settingsTable.projectName, from.projectName), eq(settingsTable.serviceName, from.serviceName)),
    )
    .get();
  if (row !== undefined) {
    writeSettings(db, to, row.settings);
  }
}

/** Runs are the service's history, and its settings are its own: both follow it to its new name or project. */
export function moveTestRecords(
  db: DbHandle,
  from: { project: string; name: string },
  to: { project: string; name: string },
): void {
  const moved = { projectName: to.project, serviceName: to.name };
  db.update(testRuns)
    .set(moved)
    .where(and(eq(testRuns.projectName, from.project), eq(testRuns.serviceName, from.name)))
    .run();
  db.update(settingsTable)
    .set(moved)
    .where(and(eq(settingsTable.projectName, from.project), eq(settingsTable.serviceName, from.name)))
    .run();
}

export const toTestRun = (row: TestRunHeading): TestRun => ({
  id: row.id,
  actionId: row.actionId,
  kind: row.kind,
  check: row.check,
  status: row.status,
  counts: row.counts,
  warnings: row.warnings,
  startedAt: row.startedAt.toISOString(),
  durationMs: row.durationMs,
  address: row.address,
  folder: row.folder,
  sent: row.sent,
  playwright: row.playwright,
  reportBytes: row.reportBytes,
  simulated: row.simulated,
});

export const toTestRunDetail = (row: TestRunRow): TestRunDetail => ({
  ...toTestRun(row),
  ...row.findings,
  // A run from before the ready-made checks says nothing of them.
  tests: row.findings.tests.map((test) => ({ ...test, ready: test.ready ?? null })),
});
