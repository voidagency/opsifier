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
  changes: Partial<
    Pick<MoveRow, "services" | "users" | "turnedNetworkOn" | "step" | "actionId" | "finishedAt">
  >,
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

/**
 * Whether what moves has not arrived yet, and can still come back to where it was. Nothing changes in the
 * project meanwhile.
 */
export const isOnItsWay = ({ step }: Pick<MoveRow, "step">): boolean =>
  step === "prepare" || step === "copy" || step === "join";

/** Whether a server was removed from this panel, which has nothing more to do with what is on it. */
export const isGone = (db: DbHandle, server: ServerId): boolean =>
  server !== null && findNode(db, server) === undefined;

/**
 * Whether what has arrived stays where it is, for want of the server it came from: nobody can start it again
 * there, and there may be nothing else left of it.
 */
export const staysThere = (db: DbHandle, { step, fromNode, toNode }: MoveRow): boolean =>
  (step === "copy" || step === "join") && isGone(db, fromNode) && !isGone(db, toNode);

/** The server that has the services for everybody else, while they are on two. */
const holderOf = ({ step, fromNode, toNode }: MoveRow): ServerId => (step === "clear" ? toNode : fromNode);

const isEndOf = ({ fromNode, toNode }: MoveRow, server: ServerId): boolean =>
  fromNode === server || toNode === server;

/** Every server a move has something to do on: its two ends, and those whose apps call what moves. */
export const serversOf = ({ fromNode, toNode, users }: MoveRow): ServerId[] => [
  ...new Set([fromNode, toNode, ...users.map(({ server }) => server)]),
];

const keyOf = (project: string, service: string): string => `${project}/${service}`;

/** What moves, as an Action is titled: the one service that was asked for, or the project. */
export const subjectOf = (project: string, service: string | null): string =>
  service === null ? project : `${service} of ${project}`;

export interface MovingHere {
  /** They are this server's, whichever other one has something under their names. With the id of each. */
  held: ReadonlyMap<string, string>;
  /** What this server has under these names counts for nothing: it is on its way in, or on its way out. */
  passing: ReadonlySet<string>;
}

/** The services of moves this server is an end of, by `project/service`. */
export function movingOn(db: DbHandle, server: ServerId): MovingHere {
  const held = new Map<string, string>();
  const passing = new Set<string>();
  for (const move of listOpenMoves(db).filter((open) => isEndOf(open, server))) {
    for (const { id, name } of move.services) {
      const key = keyOf(move.projectName, name);
      if (holderOf(move) === server) {
        held.set(key, id);
      } else {
        passing.add(key);
      }
    }
  }
  return { held, passing };
}

/** What is on its way in a project, and between which servers, for whoever looks at it. Null once it is there. */
export function movingOf(db: DbHandle, project: string): ProjectMoving | null {
  const move = findOpenMove(db, project);
  if (move === undefined || !isOnItsWay(move)) {
    return null;
  }
  const nameOf = (id: ServerId) => (id === null ? MAIN_NODE : (findNode(db, id)?.name ?? id));
  return {
    from: nameOf(move.fromNode),
    to: nameOf(move.toNode),
    service: move.service,
    actionId: move.actionId,
  };
}

/** The projects a node has to know for the length of a move, whether or not it has a service of theirs. */
export const projectsMovingOn = (db: DbHandle, server: ServerId): string[] =>
  listOpenMoves(db)
    .filter((move) => isEndOf(move, server))
    .map(({ projectName }) => projectName);

/**
 * What a server starts nothing in by itself. A whole project, by its name, while something of it is on its
 * way; then, as `project/service`, what is about to go from there, and what the move has yet to start again.
 */
export function heldOn(db: DbHandle, server: ServerId): string[] {
  const held = new Set<string>();
  for (const move of listOpenMoves(db)) {
    if (isOnItsWay(move)) {
      if (serversOf(move).includes(server)) {
        held.add(move.projectName);
      }
      continue;
    }
    const going = isEndOf(move, server) && holderOf(move) !== server ? move.services : [];
    for (const { name } of [...going, ...move.users.filter((user) => user.server === server)]) {
      held.add(keyOf(move.projectName, name));
    }
  }
  return [...held].sort();
}

/**
 * Apps of a server that nobody gets into yet, as `project/service`. They were stopped for what moves, and
 * start again before it is certain that it stays there: what visitors changed by then could be lost.
 */
export const closedOn = (db: DbHandle, server: ServerId): string[] =>
  listOpenMoves(db)
    .filter(({ step }) => step !== "prepare")
    .flatMap(({ projectName, users }) =>
      users.filter((user) => user.server === server).map(({ name }) => keyOf(projectName, name)),
    )
    .sort();
