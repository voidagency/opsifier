import type { SeriesRecipe, SeriesRowState, SeriesState } from "@opsifier/contract";
import { and, asc, desc, eq, inArray, isNotNull, notInArray } from "drizzle-orm";
import type { Db, DbHandle } from "../../core/db";
import { projects, series, seriesRows } from "../../core/db/schema";
import { listNodeServices } from "../nodes/directory";
import { findProject } from "../projects/repo";
import { listServiceRecords } from "../services/repo";

export type SeriesRecord = typeof series.$inferSelect;
export type RowRecord = typeof seriesRows.$inferSelect;

/** What a series is as long as an Action is there for it. */
const AT_WORK: SeriesState[] = ["waiting", "running"];

export function addSeries(
  db: Db,
  record: Pick<SeriesRecord, "id" | "askedBy" | "createdAt"> & { recipe: SeriesRecipe },
): void {
  db.transaction((tx) => {
    tx.insert(series)
      .values({ ...record, state: "waiting" })
      .run();
    tx.insert(seriesRows)
      .values(
        record.recipe.projects.map(({ project }, position) => ({
          seriesId: record.id,
          position,
          projectName: project,
          state: "waiting" as const,
        })),
      )
      .run();
  });
}

export const findSeries = (db: DbHandle, id: string): SeriesRecord | undefined =>
  db.select().from(series).where(eq(series.id, id)).get();

/** The newest first. */
export const listSeries = (db: DbHandle): SeriesRecord[] =>
  db.select().from(series).orderBy(desc(series.createdAt), desc(series.id)).all();

/** Those that an Action was there for, by what they say. */
export const seriesAtWork = (db: DbHandle): SeriesRecord[] =>
  db.select().from(series).where(inArray(series.state, AT_WORK)).all();

export const changeSeries = (
  db: DbHandle,
  id: string,
  change: Partial<Pick<SeriesRecord, "state" | "actionId" | "askedBy" | "finishedAt">>,
): void => {
  db.update(series).set(change).where(eq(series.id, id)).run();
};

export const dropSeries = (db: DbHandle, id: string): void => {
  db.delete(series).where(eq(series.id, id)).run();
};

/** Forgets those that are over, but for the newest. */
export function forgetSeries(db: DbHandle, kept: number): void {
  const over = notInArray(series.state, AT_WORK);
  const newest = db
    .select({ id: series.id })
    .from(series)
    .where(over)
    .orderBy(desc(series.createdAt), desc(series.id))
    .limit(kept)
    .all();
  db.delete(series)
    .where(
      and(
        over,
        notInArray(
          series.id,
          newest.map(({ id }) => id),
        ),
      ),
    )
    .run();
}

/** The names of what a project holds, whichever server runs it. Undefined for a project that is not there. */
export const servicesIn = (db: DbHandle, project: string): string[] | undefined =>
  findProject(db, project) === undefined
    ? undefined
    : [
        ...listServiceRecords(db, project).map(({ name }) => name),
        ...listNodeServices(db, { project }).map(({ summary }) => summary.name),
      ];

export const rowsOf = (db: DbHandle, id: string): RowRecord[] =>
  db.select().from(seriesRows).where(eq(seriesRows.seriesId, id)).orderBy(asc(seriesRows.position)).all();

export const changeRow = (
  db: DbHandle,
  { seriesId, position }: Pick<RowRecord, "seriesId" | "position">,
  change: Partial<Omit<RowRecord, "seriesId" | "position" | "projectName">>,
): void => {
  db.update(seriesRows)
    .set(change)
    .where(and(eq(seriesRows.seriesId, seriesId), eq(seriesRows.position, position)))
    .run();
};

/** The states of all the projects of each series, without what was found there, which can be long. */
export function statesOf(db: DbHandle): Map<string, SeriesRowState[]> {
  const states = new Map<string, SeriesRowState[]>();
  for (const { id, state } of db
    .select({ id: seriesRows.seriesId, state: seriesRows.state })
    .from(seriesRows)
    .all()) {
    states.set(id, [...(states.get(id) ?? []), state]);
  }
  return states;
}

/** The project that is a copy a series made, as long as it is that one, and still has a date to go. */
const copies = (db: DbHandle) =>
  db
    .select({ name: projects.name, seriesId: seriesRows.seriesId, position: seriesRows.position })
    .from(seriesRows)
    .innerJoin(
      projects,
      and(eq(projects.name, seriesRows.copyName), eq(projects.createdAt, seriesRows.copySince)),
    );

/** Whether a project is a copy that a series tries something on: nobody else waits to hear how it does. */
export const isSeriesCopy = (db: DbHandle, projectName: string): boolean =>
  copies(db)
    .where(and(eq(projects.name, projectName), isNotNull(projects.expiresAt)))
    .get() !== undefined;

/** The copies that are still there, by the place of their project in the series. */
export const copiesOf = (db: DbHandle, id: string): Map<number, string> =>
  new Map(
    copies(db)
      .where(eq(seriesRows.seriesId, id))
      .all()
      .map(({ position, name }) => [position, name]),
  );
