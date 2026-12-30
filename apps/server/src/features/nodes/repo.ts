import type { NodeProblem } from "@opsifier/contract";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db, DbHandle } from "../../core/db";
import { actions, nodes } from "../../core/db/schema";

export type NodeRow = typeof nodes.$inferSelect;
export type NewNodeRow = typeof nodes.$inferInsert;

export const listNodeRows = (db: DbHandle): NodeRow[] =>
  db.select().from(nodes).orderBy(asc(nodes.name)).all();

export const findNode = (db: DbHandle, id: string): NodeRow | undefined =>
  db.select().from(nodes).where(eq(nodes.id, id)).get();

export const findNodeByName = (db: DbHandle, name: string): NodeRow | undefined =>
  db.select().from(nodes).where(eq(nodes.name, name)).get();

export const findNodeByJoin = (db: DbHandle, joinId: string): NodeRow | undefined =>
  db.select().from(nodes).where(eq(nodes.joinId, joinId)).get();

export const insertNode = (db: DbHandle, row: NewNodeRow): NodeRow =>
  db.insert(nodes).values(row).returning().get();

export function updateNodeRow(
  db: DbHandle,
  id: string,
  change: Partial<Omit<NewNodeRow, "id">>,
): NodeRow | undefined {
  return db.update(nodes).set(change).where(eq(nodes.id, id)).returning().get();
}

/** Its activity keeps the name of the node it ran on, so it takes the new one. */
export function renameNode(db: Db, row: NodeRow, name: string, now: Date): void {
  db.transaction((tx) => {
    tx.update(nodes).set({ name, updatedAt: now }).where(eq(nodes.id, row.id)).run();
    tx.update(actions).set({ node: name }).where(eq(actions.node, row.name)).run();
  });
}

const NEVER_KNOWN =
  "The panel no longer manages the server this ran on, so it can't tell how it ended. Look on that server.";

/**
 * The directory of its services goes with it. What was under way there can't be followed any more. `leaving`
 * runs first, for whatever counted on that server to be settled in the same breath.
 */
export function deleteNode(db: Db, row: NodeRow, now: Date, leaving: (tx: DbHandle) => void): void {
  db.transaction((tx) => {
    leaving(tx);
    tx.delete(nodes).where(eq(nodes.id, row.id)).run();
    concludeLost(tx, row.name, null, NEVER_KNOWN, now);
  });
}

const UNFINISHED = ["queued", "running"] as const;

export const isUnfinished = ({ status }: Pick<typeof actions.$inferSelect, "status">): boolean =>
  UNFINISHED.some((unfinished) => unfinished === status);

export const listUnfinished = (db: DbHandle, node: string): string[] =>
  db
    .select({ id: actions.id })
    .from(actions)
    .where(and(eq(actions.node, node), inArray(actions.status, [...UNFINISHED])))
    .all()
    .map((row) => row.id);

/** The nodes that are at work on an Action of this type, as far as this panel has heard. */
export function listNodesAt(db: DbHandle, type: string): NodeRow[] {
  const names = db
    .select({ node: actions.node })
    .from(actions)
    .where(and(eq(actions.type, type), inArray(actions.status, [...UNFINISHED])))
    .all()
    .map(({ node }) => node);
  return names.length === 0 ? [] : listNodeRows(db).filter(({ name }) => names.includes(name));
}

/** Actions of a node whose end nobody can tell any more: all that are unfinished there when `ids` is null. */
export function concludeLost(
  db: DbHandle,
  node: string,
  ids: readonly string[] | null,
  error: string,
  now: Date,
): void {
  db.update(actions)
    .set({ status: "uncertain", error, finishedAt: now })
    .where(
      and(
        eq(actions.node, node),
        inArray(actions.status, [...UNFINISHED]),
        ids === null ? undefined : inArray(actions.id, [...ids]),
      ),
    )
    .run();
}

export const blockNode = (db: DbHandle, id: string, blocked: NodeProblem | null, now: Date): void => {
  db.update(nodes).set({ blocked, updatedAt: now }).where(eq(nodes.id, id)).run();
};
