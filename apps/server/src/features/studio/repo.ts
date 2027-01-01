import { deployActionType } from "@opsifier/contract";
import { and, desc, eq, gte, inArray, isNull } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import {
  actions,
  services,
  studioApps,
  studioConversations,
  studioGuestLinks,
  studioMembers,
  studioRemarks,
  users,
} from "../../core/db/schema";

export type StudioAppRow = typeof studioApps.$inferSelect;
export type StudioConversationRow = typeof studioConversations.$inferSelect;

export interface LinkedApp extends StudioAppRow {
  projectName: string;
  serviceName: string;
}

/** Every linked service, by project and then name. */
export function listLinkedApps(db: DbHandle): LinkedApp[] {
  return db
    .select({
      serviceId: studioApps.serviceId,
      workspaceDir: studioApps.workspaceDir,
      agentServiceId: studioApps.agentServiceId,
      gitHost: studioApps.gitHost,
      repository: studioApps.repository,
      gitTokenHash: studioApps.gitTokenHash,
      pushesTo: studioApps.pushesTo,
      madeFrom: studioApps.madeFrom,
      setup: studioApps.setup,
      site: studioApps.site,
      remarkCounter: studioApps.remarkCounter,
      viewing: studioApps.viewing,
      paused: studioApps.paused,
      createdAt: studioApps.createdAt,
      updatedAt: studioApps.updatedAt,
      projectName: services.projectName,
      serviceName: services.name,
    })
    .from(studioApps)
    .innerJoin(services, eq(services.id, studioApps.serviceId))
    .orderBy(services.projectName, services.name)
    .all();
}

export function findApp(db: DbHandle, serviceId: string): StudioAppRow | undefined {
  return db.select().from(studioApps).where(eq(studioApps.serviceId, serviceId)).get();
}

export function saveApp(db: DbHandle, serviceId: string, workspaceDir: string, now: Date): void {
  db.insert(studioApps)
    .values({ serviceId, workspaceDir, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: studioApps.serviceId, set: { workspaceDir, updatedAt: now } })
    .run();
}

/** A project's own agent server, and how it reaches its repository through the panel. */
export function setAppAgent(
  db: DbHandle,
  serviceId: string,
  agent: Pick<StudioAppRow, "agentServiceId" | "gitHost" | "repository" | "gitTokenHash"> &
    Partial<Pick<StudioAppRow, "pushesTo" | "madeFrom" | "setup" | "site">>,
  now: Date,
): void {
  db.update(studioApps)
    .set({ ...agent, updatedAt: now })
    .where(eq(studioApps.serviceId, serviceId))
    .run();
}

/**
 * The project's link, conversations, accounts and remarks move to another preview, when the project
 * moves to an Opsifier project of its own. Several statements: the caller runs it in a transaction.
 */
export function moveApp(db: DbHandle, from: string, to: Omit<StudioAppRow, "remarkCounter">): void {
  // The remarks' numbers go on from where they were.
  const remarkCounter =
    db
      .select({ counter: studioApps.remarkCounter })
      .from(studioApps)
      .where(eq(studioApps.serviceId, from))
      .get()?.counter ?? 0;
  db.insert(studioApps)
    .values({ ...to, remarkCounter })
    .run();
  db.update(studioConversations)
    .set({ serviceId: to.serviceId })
    .where(eq(studioConversations.serviceId, from))
    .run();
  db.update(studioMembers).set({ serviceId: to.serviceId }).where(eq(studioMembers.serviceId, from)).run();
  // A client's link opens the preview at its address: an old link answers nowhere once the project moves,
  // and goes. What clients wrote stays with the project.
  db.delete(studioGuestLinks).where(eq(studioGuestLinks.serviceId, from)).run();
  db.update(studioRemarks).set({ serviceId: to.serviceId }).where(eq(studioRemarks.serviceId, from)).run();
  db.delete(studioApps).where(eq(studioApps.serviceId, from)).run();
}

/** The earlier version shown in the project's preview, in JSON, or null for the current one. */
export function setViewing(db: DbHandle, serviceId: string, viewing: string | null): void {
  db.update(studioApps).set({ viewing }).where(eq(studioApps.serviceId, serviceId)).run();
}

/** When the project was put on pause and by whom, in JSON, or null once it is resumed. */
export function setPaused(db: DbHandle, serviceId: string, paused: string | null): void {
  db.update(studioApps).set({ paused }).where(eq(studioApps.serviceId, serviceId)).run();
}

/** What the project's preview runs, in JSON. */
export function setSetup(db: DbHandle, serviceId: string, setup: string | null, now: Date): void {
  db.update(studioApps).set({ setup, updatedAt: now }).where(eq(studioApps.serviceId, serviceId)).run();
}

/** The site the project's preview shows, in JSON. */
export function setSite(db: DbHandle, serviceId: string, site: string, now: Date): void {
  db.update(studioApps).set({ site, updatedAt: now }).where(eq(studioApps.serviceId, serviceId)).run();
}

/** The conversations go with it: the agent server keeps their content. */
export function deleteApp(db: DbHandle, serviceId: string): void {
  db.delete(studioApps).where(eq(studioApps.serviceId, serviceId)).run();
}

/** Most recently active first. */
export function listConversations(db: DbHandle, serviceId: string): StudioConversationRow[] {
  return db
    .select()
    .from(studioConversations)
    .where(eq(studioConversations.serviceId, serviceId))
    .orderBy(desc(studioConversations.updatedAt))
    .all();
}

/** Every conversation somebody sent a message in since then, with the service it is about. */
export function conversationsSince(
  db: DbHandle,
  since: Date,
): Array<{ id: string; updatedAt: Date; projectName: string; serviceName: string }> {
  return db
    .select({
      id: studioConversations.id,
      updatedAt: studioConversations.updatedAt,
      projectName: services.projectName,
      serviceName: services.name,
    })
    .from(studioConversations)
    .innerJoin(services, eq(services.id, studioConversations.serviceId))
    .where(gte(studioConversations.updatedAt, since))
    .all();
}

export function findConversation(
  db: DbHandle,
  serviceId: string,
  id: string,
): StudioConversationRow | undefined {
  return db
    .select()
    .from(studioConversations)
    .where(and(eq(studioConversations.serviceId, serviceId), eq(studioConversations.id, id)))
    .get();
}

export function insertConversation(db: DbHandle, row: StudioConversationRow): void {
  db.insert(studioConversations).values(row).run();
}

export function updateConversation(
  db: DbHandle,
  id: string,
  changes: Partial<Pick<StudioConversationRow, "title" | "model" | "modelSince" | "updatedAt">>,
): void {
  db.update(studioConversations).set(changes).where(eq(studioConversations.id, id)).run();
}

/** The accounts a project is shared with, by e-mail. */
export function listMembers(
  db: DbHandle,
  serviceId: string,
): { userId: string; email: string; addedAt: Date }[] {
  return db
    .select({ userId: studioMembers.userId, email: users.email, addedAt: studioMembers.createdAt })
    .from(studioMembers)
    .innerJoin(users, eq(users.id, studioMembers.userId))
    .where(eq(studioMembers.serviceId, serviceId))
    .orderBy(users.email)
    .all();
}

/**
 * Shares a project with exactly these accounts: the ones left out lose it, those kept keep their date.
 * Two statements: the caller runs it in a transaction.
 */
export function setMembers(db: DbHandle, serviceId: string, userIds: readonly string[], now: Date): void {
  const kept = new Set(userIds);
  const existing = db
    .select({ userId: studioMembers.userId })
    .from(studioMembers)
    .where(eq(studioMembers.serviceId, serviceId))
    .all()
    .map((row) => row.userId);
  const gone = existing.filter((userId) => !kept.has(userId));
  if (gone.length > 0) {
    db.delete(studioMembers)
      .where(and(eq(studioMembers.serviceId, serviceId), inArray(studioMembers.userId, gone)))
      .run();
  }
  const added = [...kept].filter((userId) => !existing.includes(userId));
  if (added.length > 0) {
    db.insert(studioMembers)
      .values(added.map((userId) => ({ serviceId, userId, createdAt: now })))
      .run();
  }
}

/** The projects shared with this account, as service identifiers. */
export function appsSharedWith(db: DbHandle, userId: string): Set<string> {
  return new Set(
    db
      .select({ serviceId: studioMembers.serviceId })
      .from(studioMembers)
      .where(eq(studioMembers.userId, userId))
      .all()
      .map((row) => row.serviceId),
  );
}

/**
 * Whether the service's last deployment failed, no earlier than `since` when it is given: the Studio
 * does not ask for another by itself.
 */
export function lastDeployFailed(
  db: DbHandle,
  projectName: string,
  serviceName: string,
  since: Date | null = null,
): boolean {
  const last = db
    .select({ status: actions.status, finishedAt: actions.finishedAt })
    .from(actions)
    .where(
      and(
        eq(actions.projectName, projectName),
        eq(actions.serviceName, serviceName),
        isNull(actions.node),
        eq(actions.type, deployActionType),
      ),
    )
    .orderBy(desc(actions.seq))
    .get();
  if (last?.status !== "failed") {
    return false;
  }
  return since === null || last.finishedAt === null || last.finishedAt >= since;
}
