import { defaultSandboxRules, type SandboxLimits, type SandboxRules, sandboxRules } from "@opsifier/contract";
import { and, asc, desc, eq, gte, isNotNull, isNull, lt, or } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { projects, sandboxes, sandboxModels } from "../../core/db/schema";
import { badRequest } from "../../core/errors";
import type { ProjectRow } from "../projects/repo";
import { getSetting, putSetting } from "../system/repo";

/** Everything here is what a panel decides. A node only hears which projects a key has, from who it asks for. */
const SETTING = "sandboxes";

/** Off until somebody says otherwise, and off again should it not be readable. */
export function readRules(db: DbHandle): SandboxRules {
  const saved = sandboxRules.safeParse(getSetting(db, SETTING));
  return saved.success ? saved.data : defaultSandboxRules;
}

export const writeRules = (db: DbHandle, rules: SandboxRules, now: Date): void =>
  putSetting(db, SETTING, rules, now);

export type ModelRow = typeof sandboxModels.$inferSelect;

export const listModels = (db: DbHandle): ModelRow[] =>
  db.select().from(sandboxModels).orderBy(asc(sandboxModels.projectName)).all();

export const findModel = (db: DbHandle, projectName: string): ModelRow | undefined =>
  db.select().from(sandboxModels).where(eq(sandboxModels.projectName, projectName)).get();

export function writeModel(
  db: DbHandle,
  projectName: string,
  limits: SandboxLimits,
  changedBy: string,
  changedAt: Date,
): void {
  const values = { ...limits, changedBy, changedAt };
  db.insert(sandboxModels)
    .values({ projectName, ...values })
    .onConflictDoUpdate({ target: sandboxModels.projectName, set: values })
    .run();
}

export const dropModel = (db: DbHandle, projectName: string): boolean =>
  db.delete(sandboxModels).where(eq(sandboxModels.projectName, projectName)).run().changes > 0;

/** Before a key is made for them: each has to be a project that may be copied, as things stand. */
export function assertSandboxModels(db: DbHandle, names: readonly string[]): void {
  const other = names.find((name) => findModel(db, name) === undefined);
  if (other !== undefined) {
    throw badRequest("validation_failed", "Some fields need attention.", {
      sandboxModels: `${other} is not a project that may be copied into sandboxes`,
    });
  }
}

export type SandboxRow = typeof sandboxes.$inferSelect;

export const addSandbox = (db: DbHandle, row: typeof sandboxes.$inferInsert): SandboxRow =>
  db.insert(sandboxes).values(row).returning().get();

export const findSandbox = (db: DbHandle, id: string): SandboxRow | undefined =>
  db.select().from(sandboxes).where(eq(sandboxes.id, id)).get();

/** What was asked for before under a key, by the same key or the same person. */
export const findAsked = (
  db: DbHandle,
  { tokenId, madeBy }: Pick<SandboxRow, "tokenId" | "madeBy">,
  requestKey: string,
): SandboxRow | undefined =>
  db
    .select()
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.requestKey, requestKey),
        tokenId === null
          ? and(isNull(sandboxes.tokenId), eq(sandboxes.madeBy, madeBy))
          : eq(sandboxes.tokenId, tokenId),
      ),
    )
    .get();

/** Those of which something is left, or that are being made. The oldest first. */
export const liveSandboxes = (db: DbHandle): SandboxRow[] =>
  db
    .select()
    .from(sandboxes)
    .where(isNull(sandboxes.endedAt))
    .orderBy(asc(sandboxes.createdAt), asc(sandboxes.id))
    .all();

/** Those there are, with those that ended since. The newest first, and with a key, the ones it asked for. */
export const listSandboxes = (
  db: DbHandle,
  { tokenId, endedSince }: { tokenId?: string; endedSince: Date },
): SandboxRow[] =>
  db
    .select()
    .from(sandboxes)
    .where(
      and(
        tokenId === undefined ? undefined : eq(sandboxes.tokenId, tokenId),
        or(isNull(sandboxes.endedAt), gte(sandboxes.endedAt, endedSince)),
      ),
    )
    .orderBy(desc(sandboxes.createdAt), desc(sandboxes.id))
    .all();

export const changeSandbox = (
  db: DbHandle,
  id: string,
  change: Partial<Pick<SandboxRow, "projectName" | "actionId" | "error" | "expiresAt" | "endedAt">>,
): void => {
  db.update(sandboxes).set(change).where(eq(sandboxes.id, id)).run();
};

export const dropSandbox = (db: DbHandle, id: string): void => {
  db.delete(sandboxes).where(eq(sandboxes.id, id)).run();
};

export const forgetSandboxes = (db: DbHandle, endedBefore: Date): void => {
  db.delete(sandboxes).where(lt(sandboxes.endedAt, endedBefore)).run();
};

/** The project a sandbox is. None while it has not been made, and once nothing of it is left. */
export const projectOf = (db: DbHandle, { id }: Pick<SandboxRow, "id">): ProjectRow | undefined =>
  db.select().from(projects).where(eq(projects.sandbox, id)).get();

/** Whether a project is a sandbox: nobody waits to hear how the services of one do. */
export const isSandbox = (db: DbHandle, projectName: string): boolean =>
  db
    .select({ name: projects.name })
    .from(projects)
    .where(and(eq(projects.name, projectName), isNotNull(projects.sandbox)))
    .get() !== undefined;

/** What a project says of itself when it is a sandbox: the one it was copied from. */
export function sandboxOf(db: DbHandle, { sandbox }: Pick<ProjectRow, "sandbox">): { sandboxOf?: string } {
  const row = sandbox === null ? undefined : findSandbox(db, sandbox);
  return row === undefined ? {} : { sandboxOf: row.model };
}

/** Makes an ordinary project of a sandbox. */
export const keepProject = (db: DbHandle, projectName: string, now: Date): void => {
  db.update(projects).set({ sandbox: null, updatedAt: now }).where(eq(projects.name, projectName)).run();
};
