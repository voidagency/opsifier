import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { actions, directNames, nodes } from "../../core/db/schema";

export type DirectRow = typeof directNames.$inferSelect;

export const listDirectRows = (db: DbHandle): DirectRow[] =>
  db.select().from(directNames).orderBy(directNames.name).all();

export const findDirectRow = (db: DbHandle, name: string): DirectRow | undefined =>
  db.select().from(directNames).where(eq(directNames.name, name)).get();

/** What is known of a name from now on. A name of another server than before starts over. */
export function saveDirectRow(
  db: DbHandle,
  { name, nodeId }: Pick<DirectRow, "name" | "nodeId">,
  change: Partial<Pick<DirectRow, "choice" | "changeId" | "problem" | "triedAt">>,
  now: Date,
): void {
  const known = findDirectRow(db, name);
  const before = known?.nodeId === nodeId ? known : undefined;
  const row: DirectRow = {
    choice: null,
    changeId: null,
    problem: null,
    triedAt: null,
    ...before,
    ...change,
    name,
    nodeId,
    updatedAt: now,
  };
  db.insert(directNames).values(row).onConflictDoUpdate({ target: directNames.name, set: row }).run();
}

export function dropDirectRow(db: DbHandle, name: string): void {
  db.delete(directNames).where(eq(directNames.name, name)).run();
}

/** Decides for a whole server: what was chosen for one name alone no longer counts. */
export function setDirectServer(db: DbHandle, nodeId: string, on: boolean, now: Date): void {
  db.update(nodes).set({ directVisitors: on, updatedAt: now }).where(eq(nodes.id, nodeId)).run();
  db.update(directNames)
    .set({ choice: null, problem: null, triedAt: null, updatedAt: now })
    .where(eq(directNames.nodeId, nodeId))
    .run();
  db.delete(directNames)
    .where(and(eq(directNames.nodeId, nodeId), isNull(directNames.changeId)))
    .run();
}

/** Whether an Action has still to run, or is running. */
export const isAtWork = (db: DbHandle, id: string): boolean =>
  db
    .select({ id: actions.id })
    .from(actions)
    .where(and(eq(actions.id, id), or(inArray(actions.status, ["queued", "running"]))))
    .get() !== undefined;
