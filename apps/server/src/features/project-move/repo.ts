import { MAIN_NODE, type ProjectMoving } from "@opsifier/contract";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { actions, projectMoves } from "../../core/db/schema";
import { findNode } from "../nodes/repo";

export type MoveRow = typeof projectMoves.$inferSelect;

/** A server as a move knows it: a node's identifier, or null for the panel's own. */
export type ServerId = string | null;

/** Moves under way, and those that were cut short and still have something to put right. */
export const listOpenMoves = (db: DbHandle): MoveRow[] =>
  db.select().from(projectMoves).where(isNull(projectMoves.finishedAt)).orderBy(projectMoves.createdAt).all();

export const findOpenMove = (db: DbHandle, project: string): MoveRow | undefined =>
  db
    .select()
    .from(projectMoves)
    .where(and(eq(projectMoves.projectName, project), isNull(projectMoves.finishedAt)))
    .get();

export const findMove = (db: DbHandle, id: string): MoveRow | undefined =>
  db.select().from(projectMoves).where(eq(projectMoves.id, id)).get();

export const findLastMove = (db: DbHandle, project: string): MoveRow | undefined =>
  db
    .select()
    .from(projectMoves)
    .where(eq(projectMoves.projectName, project))
    .orderBy(desc(projectMoves.createdAt))
    .limit(1)
    .get();

export function insertMove(db: DbHandle, row: typeof projectMoves.$inferInsert): MoveRow {
  return db.insert(projectMoves).values(row).returning().get();
}

export function updateMove(
  db: DbHandle,
  id: string,
  changes: Partial<Pick<MoveRow, "services" | "step" | "actionId" | "finishedAt">>,
  now: Date,
): MoveRow {
  return db
    .update(projectMoves)
    .set({ ...changes, updatedAt: now })
    .where(eq(projectMoves.id, id))
    .returning()
    .get();
}

/** Whether an Action is at work on it, or about to be. After a restart, none is. */
export const isUnderWay = (db: DbHandle, { actionId }: Pick<MoveRow, "actionId">): boolean =>
  actionId !== null &&
  db
    .select({ id: actions.id })
    .from(actions)
    .where(and(eq(actions.id, actionId), inArray(actions.status, ["queued", "running"])))
    .get() !== undefined;

/** The server that has the services for everybody else, while they are on two. */
const holderOf = ({ step, fromNode, toNode }: MoveRow): ServerId => (step === "clear" ? toNode : fromNode);

const involves = ({ fromNode, toNode }: MoveRow, server: ServerId): boolean =>
  fromNode === server || toNode === server;

const keyOf = (project: string, service: string): string => `${project}/${service}`;

export interface MovingHere {
  /** They are this server's, whichever other one has something under their names. */
  held: ReadonlySet<string>;
  /** What this server has under these names counts for nothing: it is on its way in, or on its way out. */
  passing: ReadonlySet<string>;
}

/** The services of moves this server has a part in, by `project/service`. */
export function movingOn(db: DbHandle, server: ServerId): MovingHere {
  const held = new Set<string>();
  const passing = new Set<string>();
  for (const move of listOpenMoves(db)) {
    if (involves(move, server)) {
      const names = holderOf(move) === server ? held : passing;
      for (const { name } of move.services) {
        names.add(keyOf(move.projectName, name));
      }
    }
  }
  return { held, passing };
}

/** Between which servers a project is on its way, for whoever looks at it. Null once it is there. */
export function movingOf(db: DbHandle, project: string): ProjectMoving | null {
  const move = findOpenMove(db, project);
  if (move?.step !== "copy") {
    return null;
  }
  const nameOf = (id: ServerId) => (id === null ? MAIN_NODE : (findNode(db, id)?.name ?? id));
  return { from: nameOf(move.fromNode), to: nameOf(move.toNode), actionId: move.actionId };
}

/** The projects a node has to know for the length of a move, whether or not it has a service of theirs. */
export const projectsMovingOn = (db: DbHandle, server: ServerId): string[] =>
  listOpenMoves(db)
    .filter((move) => involves(move, server))
    .map(({ projectName }) => projectName);

/**
 * The projects in which a server starts nothing by itself: their data is being copied, or what it has of
 * them is about to go.
 */
export const projectsHeldOn = (db: DbHandle, server: ServerId): string[] =>
  listOpenMoves(db)
    .filter((move) => involves(move, server) && (move.step === "copy" || holderOf(move) !== server))
    .map(({ projectName }) => projectName);
