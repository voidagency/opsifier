import type { DeliveryEnvironment, PipelineStop, QuietHours } from "@opsifier/contract";
import { quietHours } from "@opsifier/contract";
import { and, asc, eq, inArray, isNotNull, isNull, lt } from "drizzle-orm";
import { z } from "zod";
import type { DbHandle } from "../../core/db";
import {
  actions,
  type PipelineOutcome,
  pipelineProjects,
  pipelineRequests,
  projectProfiles,
  serviceEnvironments,
} from "../../core/db/schema";
import { getSetting, putSetting } from "../system/repo";

/** Everything here is what a panel decides. A node is told of it, and never writes any of it. */
const SETTING = "pipeline";

const savedPipeline = z.object({
  on: z.boolean(),
  quietHours: quietHours.nullable(),
  changedBy: z.string().nullable(),
  changedAt: z.iso.datetime().nullable(),
});
export type SavedPipeline = z.infer<typeof savedPipeline>;

/** Off until somebody says otherwise, and off again should it not be readable. */
export function readPipeline(db: DbHandle): SavedPipeline {
  const saved = savedPipeline.safeParse(getSetting(db, SETTING));
  return saved.success ? saved.data : { on: false, quietHours: null, changedBy: null, changedAt: null };
}

export function writePipeline(
  db: DbHandle,
  { on, quietHours: hours, changedBy }: { on: boolean; quietHours: QuietHours | null; changedBy: string },
  now: Date,
): void {
  const saved: SavedPipeline = { on, quietHours: hours, changedBy, changedAt: now.toISOString() };
  putSetting(db, SETTING, saved, now);
}

export type PipelineProjectRow = typeof pipelineProjects.$inferSelect;

export const findPipelineProject = (db: DbHandle, projectName: string): PipelineProjectRow | undefined =>
  db.select().from(pipelineProjects).where(eq(pipelineProjects.projectName, projectName)).get();

export const listPipelineProjects = (db: DbHandle): PipelineProjectRow[] =>
  db.select().from(pipelineProjects).orderBy(asc(pipelineProjects.projectName)).all();

export function switchProject(
  db: DbHandle,
  projectName: string,
  isOn: boolean,
  changedBy: string,
  changedAt: Date,
): void {
  // Whoever turns it on has seen what had stopped it. Off, that stays there for the next one to see.
  const values = { isOn, ...(isOn ? { stop: null } : {}), changedBy, changedAt };
  db.insert(pipelineProjects)
    .values({ projectName, ...values })
    .onConflictDoUpdate({ target: pipelineProjects.projectName, set: values })
    .run();
}

/**
 * Keeps the first reason there was. False when there is one already, or when nothing was on to be stopped: what a
 * pipeline had begun by itself is worth knowing all the same, `evenOff`, before anybody turns it on again.
 */
export function writeStop(
  db: DbHandle,
  projectName: string,
  stop: PipelineStop,
  { evenOff }: { evenOff: boolean },
): boolean {
  return (
    db
      .update(pipelineProjects)
      .set({ stop })
      .where(
        and(
          eq(pipelineProjects.projectName, projectName),
          evenOff ? undefined : eq(pipelineProjects.isOn, true),
          isNull(pipelineProjects.stop),
        ),
      )
      .run().changes > 0
  );
}

export type EnvironmentRow = typeof serviceEnvironments.$inferSelect;

/**
 * Whether what somebody said of a service still counts in the project it is in now. What keeps programs away goes with
 * it. What lets them in was said of it beside what was there then, and is to be said again anywhere else.
 */
export const countsIn = (
  { environment, projectName }: Pick<EnvironmentRow, "environment" | "projectName">,
  current: string,
): boolean => environment === "production" || projectName === current;

export const listEnvironments = (db: DbHandle, ids?: readonly string[]): EnvironmentRow[] =>
  db
    .select()
    .from(serviceEnvironments)
    .where(ids === undefined ? undefined : inArray(serviceEnvironments.serviceId, [...ids]))
    .orderBy(asc(serviceEnvironments.serviceId))
    .all();

/** Undefined when nobody has said anything of it that counts in the project it is in. */
export function findEnvironment(
  db: DbHandle,
  projectName: string,
  serviceId: string,
): EnvironmentRow | undefined {
  const row = db.select().from(serviceEnvironments).where(eq(serviceEnvironments.serviceId, serviceId)).get();
  return row !== undefined && countsIn(row, projectName) ? row : undefined;
}

export function writeEnvironment(
  db: DbHandle,
  { serviceId, projectName }: Pick<EnvironmentRow, "serviceId" | "projectName">,
  environment: DeliveryEnvironment | null,
  changedBy: string | null,
  changedAt: Date,
): void {
  if (environment === null) {
    db.delete(serviceEnvironments).where(eq(serviceEnvironments.serviceId, serviceId)).run();
    return;
  }
  const values = { projectName, environment, changedBy, changedAt };
  db.insert(serviceEnvironments)
    .values({ serviceId, ...values })
    .onConflictDoUpdate({ target: serviceEnvironments.serviceId, set: values })
    .run();
}

const findProfile = (db: DbHandle, projectName: string) =>
  db
    .select({ profile: projectProfiles.profile })
    .from(projectProfiles)
    .where(eq(projectProfiles.projectName, projectName))
    .get()?.profile;

/** The hosts a project answers on in production, as its sheet says. */
export const productionHostsIn = (db: DbHandle, projectName: string): string[] =>
  (findProfile(db, projectName)?.targets ?? [])
    .filter(({ role }) => role === "production")
    .map(({ origin }) => new URL(origin).hostname);

/** What issue trackers call a project, as its sheet says. */
export const trackersOf = (db: DbHandle, projectName: string): string[] =>
  findProfile(db, projectName)?.trackerProjects ?? [];

/** The Actions of some types that wait or run in a project, on any server, the oldest first. */
export const listActiveIn = (db: DbHandle, projectName: string, types: readonly string[]) =>
  db
    .select({ id: actions.id, serviceName: actions.serviceName })
    .from(actions)
    .where(
      and(
        eq(actions.projectName, projectName),
        inArray(actions.type, [...types]),
        inArray(actions.status, ["queued", "running"]),
      ),
    )
    .orderBy(asc(actions.createdAt))
    .all();

export type PipelineRequestRow = typeof pipelineRequests.$inferSelect;

export function insertRequest(db: DbHandle, row: typeof pipelineRequests.$inferInsert): void {
  db.insert(pipelineRequests).values(row).run();
}

export function updateRequest(
  db: DbHandle,
  id: string,
  change: { actionId?: string; outcome?: PipelineOutcome; endedAt?: Date },
): void {
  db.update(pipelineRequests).set(change).where(eq(pipelineRequests.id, id)).run();
}

export function deleteRequest(db: DbHandle, id: string): void {
  db.delete(pipelineRequests).where(eq(pipelineRequests.id, id)).run();
}

/** Those nobody knows the end of yet, of one project or of all, the oldest first. */
export const listOpenRequests = (db: DbHandle, projectName?: string): PipelineRequestRow[] =>
  db
    .select()
    .from(pipelineRequests)
    .where(
      and(
        isNull(pipelineRequests.outcome),
        projectName === undefined ? undefined : eq(pipelineRequests.projectName, projectName),
      ),
    )
    .orderBy(asc(pipelineRequests.askedAt))
    .all();

export const findRequestOf = (db: DbHandle, actionId: string): PipelineRequestRow | undefined =>
  db.select().from(pipelineRequests).where(eq(pipelineRequests.actionId, actionId)).get();

export function pruneRequests(db: DbHandle, before: Date): void {
  db.delete(pipelineRequests)
    .where(and(isNotNull(pipelineRequests.outcome), lt(pipelineRequests.askedAt, before)))
    .run();
}
