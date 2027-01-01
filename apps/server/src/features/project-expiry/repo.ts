import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { actions, projects } from "../../core/db/schema";
import type { ProjectRow } from "../projects/repo";

/** Every project with a date, soonest first. */
export function listProjectsWithExpiry(db: DbHandle): ProjectRow[] {
  return db
    .select()
    .from(projects)
    .where(isNotNull(projects.expiresAt))
    .all()
    .sort((a, b) => (a.expiresAt?.getTime() ?? 0) - (b.expiresAt?.getTime() ?? 0));
}

type Expiry = { expiresAt: Date; deleteVolumes: boolean };

/** A new date starts over: nothing has been announced or attempted for it yet. */
const startingOver = (expiry: Expiry | null, now: Date) => ({
  expiresAt: expiry?.expiresAt ?? null,
  expiryDeletesVolumes: expiry?.deleteVolumes ?? false,
  expiryWarnedAt: null,
  expiryStartedAt: null,
  expiryBlocked: null,
  updatedAt: now,
});

export function saveExpiry(db: DbHandle, name: string, expiry: Expiry | null, now: Date): void {
  db.update(projects).set(startingOver(expiry, now)).where(eq(projects.name, name)).run();
}

/** Takes off this date, and not the one somebody may have given instead meanwhile. */
export function dropExpiry(db: DbHandle, name: string, expiresAt: Date, now: Date): boolean {
  return (
    db
      .update(projects)
      .set(startingOver(null, now))
      .where(and(eq(projects.name, name), eq(projects.expiresAt, expiresAt)))
      .run().changes > 0
  );
}

/** Only for the date it was sent about: a date changed meanwhile keeps its own announcement. */
export function markWarned(db: DbHandle, name: string, expiresAt: Date, at: Date): boolean {
  return (
    db
      .update(projects)
      .set({ expiryWarnedAt: at })
      .where(and(eq(projects.name, name), eq(projects.expiresAt, expiresAt), isNull(projects.expiryWarnedAt)))
      .run().changes > 0
  );
}

export function markStarted(db: DbHandle, name: string, expiresAt: Date, at: Date): boolean {
  return (
    db
      .update(projects)
      .set({ expiryStartedAt: at })
      .where(
        and(eq(projects.name, name), eq(projects.expiresAt, expiresAt), isNull(projects.expiryStartedAt)),
      )
      .run().changes > 0
  );
}

export function saveBlocked(db: DbHandle, name: string, expiresAt: Date, reason: string | null): void {
  db.update(projects)
    .set({ expiryBlocked: reason })
    .where(and(eq(projects.name, name), eq(projects.expiresAt, expiresAt)))
    .run();
}

/** Queued or running Actions of these types in a project, on this server, with the service each names, if any. */
export function activeProjectActions(
  db: DbHandle,
  project: string,
  types: readonly string[],
): { type: string; serviceName: string | null }[] {
  return db
    .select({ type: actions.type, serviceName: actions.serviceName })
    .from(actions)
    .where(
      and(
        eq(actions.projectName, project),
        isNull(actions.node),
        inArray(actions.status, ["queued", "running"]),
        inArray(actions.type, [...types]),
      ),
    )
    .all();
}

/** What programs began in a project on this server and is not over, whether it runs or waits for its turn. */
export function activeWorkOfPrograms(db: DbHandle, project: string): { id: string; type: string }[] {
  return db
    .select({ id: actions.id, type: actions.type })
    .from(actions)
    .where(
      and(
        eq(actions.projectName, project),
        isNull(actions.node),
        inArray(actions.status, ["queued", "running"]),
        inArray(actions.origin, ["api_key", "trigger", "webhook"]),
      ),
    )
    .all();
}
