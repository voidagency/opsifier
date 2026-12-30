import type { ApprovalCall, ApprovalStatus } from "@opsifier/contract";
import { and, desc, eq, gt, inArray, lte, ne, notInArray, or } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { apiTokens, approvals, sessions } from "../../core/db/schema";

export type ApprovalRow = typeof approvals.$inferSelect;

export function insertApproval(db: DbHandle, row: typeof approvals.$inferInsert): ApprovalRow {
  return db.insert(approvals).values(row).returning().get();
}

export const findApproval = (db: DbHandle, id: string): ApprovalRow | undefined =>
  db.select().from(approvals).where(eq(approvals.id, id)).get();

export const recentApprovals = (db: DbHandle, limit: number): ApprovalRow[] =>
  db.select().from(approvals).orderBy(desc(approvals.askedAt), desc(approvals.id)).limit(limit).all();

const waitingAt = (now: Date) => and(eq(approvals.status, "waiting"), gt(approvals.expiresAt, now));

export const waitingOf = (db: DbHandle, userId: string, now: Date): ApprovalRow[] =>
  db
    .select()
    .from(approvals)
    .where(and(eq(approvals.userId, userId), waitingAt(now)))
    .all();

/** All that wait for an answer: asked often, by every page that shows how many there are. */
export const waitingApprovals = (db: DbHandle, now: Date): ApprovalRow[] =>
  db.select().from(approvals).where(waitingAt(now)).orderBy(desc(approvals.askedAt)).all();

/** What this account asked for and was refused, or took back, the last answered first. */
export const turnedDownOf = (db: DbHandle, userId: string): ApprovalRow[] =>
  db
    .select()
    .from(approvals)
    .where(and(eq(approvals.userId, userId), inArray(approvals.status, ["refused", "withdrawn"])))
    .orderBy(desc(approvals.answeredAt))
    .all();

/** What a request that waits now says. */
export function refreshCalls(db: DbHandle, id: string, calls: ApprovalCall[], now: Date): void {
  db.update(approvals)
    .set({ calls })
    .where(and(eq(approvals.id, id), waitingAt(now)))
    .run();
}

/**
 * Gives a waiting request its answer. False when somebody else's came first, or its time was up: of two
 * people who approve it at once, one makes its calls.
 */
export function answerApproval(
  db: DbHandle,
  id: string,
  answer: {
    status: Extract<ApprovalStatus, "running" | "refused" | "withdrawn">;
    answeredBy: string;
    at: Date;
    comment?: string;
  },
): boolean {
  return (
    db
      .update(approvals)
      .set({
        status: answer.status,
        answeredBy: answer.answeredBy,
        answeredAt: answer.at,
        comment: answer.comment ?? null,
      })
      .where(and(eq(approvals.id, id), waitingAt(answer.at)))
      .run().changes === 1
  );
}

export function saveProgress(
  db: DbHandle,
  id: string,
  calls: ApprovalCall[],
  status: Extract<ApprovalStatus, "running" | "done" | "failed">,
): void {
  db.update(approvals).set({ calls, status }).where(eq(approvals.id, id)).run();
}

export const runningApprovals = (db: DbHandle): ApprovalRow[] =>
  db.select().from(approvals).where(eq(approvals.status, "running")).all();

/** Leaves out those asked for before a date, and all but the newest: a program can ask for thousands. */
export function forgetApprovals(db: DbHandle, now: Date, before: Date, most: number): void {
  const newest = db
    .select({ id: approvals.id })
    .from(approvals)
    .orderBy(desc(approvals.askedAt), desc(approvals.id))
    .limit(most);
  db.delete(approvals)
    .where(
      and(
        ne(approvals.status, "running"),
        or(ne(approvals.status, "waiting"), lte(approvals.expiresAt, now)),
        or(lte(approvals.askedAt, before), notInArray(approvals.id, newest)),
      ),
    )
    .run();
}

export const findToken = (db: DbHandle, id: string) =>
  db.select().from(apiTokens).where(eq(apiTokens.id, id)).get();

export const sessionKindOf = (db: DbHandle, id: string) =>
  db.select({ kind: sessions.kind }).from(sessions).where(eq(sessions.id, id)).get()?.kind;
