import {
  type CheckedDeployInternals,
  type CheckedDeployRecord,
  type CheckedDeploySettings,
  type CheckedDeployStatus,
  checkedDeploySettings,
  defaultCheckedDeploySettings,
  KEPT_CHECKED_DEPLOYS,
} from "@opsifier/contract";
import { and, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { DbHandle } from "../../../core/db";
import { checkedDeploys, services, checkedDeploySettings as settingsTable } from "../../../core/db/schema";
import type { ServiceTarget } from "../../services/service";

export type CheckedDeployRow = typeof checkedDeploys.$inferSelect;

const isService = ({ projectName, serviceName }: ServiceTarget): SQL | undefined =>
  and(eq(checkedDeploys.projectName, projectName), eq(checkedDeploys.serviceName, serviceName));

const isSettingsOf = ({ projectName, serviceName }: ServiceTarget): SQL | undefined =>
  and(eq(settingsTable.projectName, projectName), eq(settingsTable.serviceName, serviceName));

export function insertCheckedDeploy(db: DbHandle, row: typeof checkedDeploys.$inferInsert): void {
  db.insert(checkedDeploys).values(row).run();
}

export function updateCheckedDeploy(
  db: DbHandle,
  id: string,
  change: { status?: CheckedDeployStatus; record?: CheckedDeployRecord; finishedAt?: Date | null },
): void {
  db.update(checkedDeploys).set(change).where(eq(checkedDeploys.id, id)).run();
}

/** Newest first. */
export const listCheckedDeploys = (db: DbHandle, target: ServiceTarget): CheckedDeployRow[] =>
  db
    .select()
    .from(checkedDeploys)
    .where(isService(target))
    .orderBy(desc(checkedDeploys.startedAt), sql`rowid desc`)
    .all();

export const findCheckedDeploy = (
  db: DbHandle,
  target: ServiceTarget,
  id: string,
): CheckedDeployRow | undefined =>
  db
    .select()
    .from(checkedDeploys)
    .where(and(isService(target), eq(checkedDeploys.id, id)))
    .get();

/** What is known of one by its id alone, which is that of the Action that made it. */
export const findCheckedStatus = (db: DbHandle, id: string): CheckedDeployStatus | undefined =>
  db.select({ status: checkedDeploys.status }).from(checkedDeploys).where(eq(checkedDeploys.id, id)).get()
    ?.status;

/**
 * Lets the oldest go past KEPT_CHECKED_DEPLOYS, but for those still of use, and answers with them. Their
 * pictures go with the next sweep.
 */
export function pruneCheckedDeploys(
  db: DbHandle,
  target: ServiceTarget,
  isOfUse: (row: CheckedDeployRow) => boolean,
): CheckedDeployRow[] {
  const old = listCheckedDeploys(db, target)
    .slice(KEPT_CHECKED_DEPLOYS)
    .filter((row) => !isOfUse(row));
  if (old.length > 0) {
    db.delete(checkedDeploys)
      .where(
        inArray(
          checkedDeploys.id,
          old.map(({ id }) => id),
        ),
      )
      .run();
  }
  return old;
}

/** Said of what an earlier process was in the middle of. */
export const PANEL_STOPPED = "The panel stopped in the middle of it.";

/** What a way back stopped and did not start again: the service itself, then what works with its databases. */
export function stillStopped(
  db: DbHandle,
  serviceName: string,
  { stopped, paused }: CheckedDeployInternals,
): string[] {
  const others =
    paused.length === 0
      ? []
      : db.select({ name: services.name }).from(services).where(inArray(services.id, paused)).all();
  return [...(stopped ? [serviceName] : []), ...others.map(({ name }) => name).sort()];
}

/**
 * What an earlier process was in the middle of. Before the switch, nothing had changed yet. Past it, nobody
 * looked at what it left, and its reason tells one that was already on its way back.
 */
export function interruptLeftOver(db: DbHandle, now: Date): void {
  for (const { id, serviceName, record, finishedAt } of db
    .select()
    .from(checkedDeploys)
    .where(eq(checkedDeploys.status, "running"))
    .all()) {
    const asleep = stillStopped(db, serviceName, record.internal);
    const detail = record.detail ?? PANEL_STOPPED;
    updateCheckedDeploy(db, id, {
      status: record.internal.replaced ? "interrupted" : "failed",
      record: {
        ...record,
        // Nothing else would say why a worker sleeps, long after.
        detail: asleep.length === 0 ? detail : `${detail} It had stopped ${asleep.join(", ")}.`,
      },
      finishedAt: finishedAt ?? now,
    });
  }
}

export function readCheckedSettings(db: DbHandle, target: ServiceTarget): CheckedDeploySettings {
  const row = db.select().from(settingsTable).where(isSettingsOf(target)).get();
  return checkedDeploySettings
    .catch(defaultCheckedDeploySettings)
    .parse(row?.settings ?? defaultCheckedDeploySettings);
}

export function writeCheckedSettings(
  db: DbHandle,
  { projectName, serviceName }: ServiceTarget,
  settings: CheckedDeploySettings,
): void {
  db.insert(settingsTable)
    .values({ projectName, serviceName, settings })
    .onConflictDoUpdate({
      target: [settingsTable.projectName, settingsTable.serviceName],
      set: { settings },
    })
    .run();
}

/** A copy of a service looks after the same neighbours, copied along with it. */
export function copyCheckedSettings(db: DbHandle, from: ServiceTarget, to: ServiceTarget): void {
  const row = db.select().from(settingsTable).where(isSettingsOf(from)).get();
  if (row !== undefined) {
    writeCheckedSettings(db, to, row.settings);
  }
}

/** Its checked deployments are the service's history, and follow it to its new name or project. */
export function moveCheckedRecords(
  db: DbHandle,
  from: { project: string; name: string },
  to: { project: string; name: string },
): void {
  const source = { projectName: from.project, serviceName: from.name };
  const moved = { projectName: to.project, serviceName: to.name };
  db.update(checkedDeploys).set(moved).where(isService(source)).run();
  db.update(settingsTable).set(moved).where(isSettingsOf(source)).run();
  if (from.project === to.project) {
    renameWithin(db, from.project, from.name, to.name);
  }
}

/** The other services of its project look after it, and remember it, by its name. */
function renameWithin(db: DbHandle, projectName: string, from: string, to: string): void {
  const renamed = (name: string): string => (name === from ? to : name);
  const renamedPage = (page: string): string =>
    page.startsWith(`${from} `) ? `${to}${page.slice(from.length)}` : page;
  const inProject = db.select().from(settingsTable).where(eq(settingsTable.projectName, projectName)).all();
  for (const { serviceName, settings } of inProject) {
    writeCheckedSettings(
      db,
      { projectName, serviceName },
      { databases: settings.databases?.map(renamed) ?? null, fronts: settings.fronts.map(renamed) },
    );
  }
  const known = db.select().from(checkedDeploys).where(eq(checkedDeploys.projectName, projectName)).all();
  for (const { id, record } of known) {
    updateCheckedDeploy(db, id, {
      record: {
        ...record,
        databases: record.databases.map((one) => ({ ...one, service: renamed(one.service) })),
        views: record.views.map((one) => ({ ...one, service: renamed(one.service) })),
        stillWorse: record.stillWorse.map(renamedPage),
        stillShown: record.stillShown?.map(renamedPage) ?? [],
      },
    });
  }
}
