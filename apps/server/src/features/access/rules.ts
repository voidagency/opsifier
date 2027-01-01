import { type ActionEntry, effectiveProjectRole, type ProjectRole } from "@opsifier/contract";
import { asc, eq } from "drizzle-orm";
import type { Principal } from "../../core/auth";
import type { DbHandle } from "../../core/db";
import { projectMembers, projects, users } from "../../core/db/schema";
import type { ProjectLevel } from "./policy";

export type ProjectAccessRole = ProjectRole | "admin";

const LEVEL_RANK: Record<ProjectLevel, number> = { viewer: 1, operator: 2, maintainer: 3, admin: 4 };

/** The projects one caller reaches, and how far. Computed fresh for every request. */
export interface Access {
  principal: Principal;
  /** True for an administrator account, whatever a key narrows it to. */
  admin: boolean;
  /** True when a key confines the caller to a list of projects. */
  scoped: boolean;
  /** Null means every project. */
  projects: ReadonlyMap<string, ProjectAccessRole> | null;
  /** False for a read-only key. */
  canWrite: boolean;
}

/**
 * The projects a member reaches, and as what: each project's own grant, raised to the account's role in
 * every project. That role is read against the projects there are at the time of asking, so a project
 * created later is in reach from its first request, and one deleted is gone with it.
 */
export function membershipsOf(
  db: DbHandle,
  user: Pick<typeof users.$inferSelect, "id" | "allProjectsRole">,
): Map<string, ProjectRole> {
  const rows = db.select().from(projectMembers).where(eq(projectMembers.userId, user.id)).all();
  const own = new Map(rows.map((row) => [row.projectName, row.role as ProjectRole]));
  const everywhere = user.allProjectsRole;
  if (everywhere === null) {
    return own;
  }
  const existing = db.select({ name: projects.name }).from(projects).orderBy(asc(projects.name)).all();
  return new Map(
    existing.map(({ name }) => [name, effectiveProjectRole(everywhere, own.get(name)) ?? everywhere]),
  );
}

export function accessOf(db: DbHandle, principal: Principal): Access {
  const admin = principal.user.role === "admin";
  if (principal.kind === "token" && principal.sandboxModels !== null) {
    // An operator in the sandboxes it asked for, for what is on its list, which `assertCallable` keeps it to. An
    // administrator's rights stay with the account: nothing here says that this caller is one.
    const own = admin ? (principal.projects ?? []) : [];
    const operates = new Map(own.map((project): [string, ProjectAccessRole] => [project, "operator"]));
    return { principal, admin: false, scoped: true, projects: operates, canWrite: true };
  }
  const keyProjects = principal.kind === "token" ? principal.projects : null;
  // What a pipeline can call at all is a list of its own, which `assertCallable` keeps it to.
  const canWrite = principal.kind === "session" || principal.level === "write" || principal.pipeline;

  if (admin && keyProjects === null) {
    return { principal, admin, scoped: false, projects: null, canWrite };
  }

  let granted: Map<string, ProjectAccessRole> = admin
    ? new Map((keyProjects as string[]).map((project) => [project, "admin"]))
    : membershipsOf(db, principal.user);
  if (!admin && keyProjects !== null) {
    granted = new Map([...granted].filter(([project]) => keyProjects.includes(project)));
  }
  return { principal, admin, scoped: keyProjects !== null, projects: granted, canWrite };
}

export const roleInProject = (access: Access, project: string): ProjectAccessRole | null => {
  if (access.projects === null) {
    return "admin";
  }
  return access.projects.get(project) ?? null;
};

export const meetsLevel = (role: ProjectAccessRole, level: ProjectLevel): boolean =>
  LEVEL_RANK[role] >= LEVEL_RANK[level];

/** Whether the caller holds at least `level` in this project. */
export function hasProjectLevel(access: Access, project: string, level: ProjectLevel): boolean {
  const role = roleInProject(access, project);
  return role !== null && meetsLevel(role, level);
}

/** Only an administrator's own rights, never narrowed to a list of projects, can reach the host. */
export const canReachHost = (access: Access): boolean => access.admin && !access.scoped;

/**
 * Whether an account could reach the host now, through its session or a key it did not narrow. Asked
 * for what it set going earlier and goes on without it, such as a schedule, every time it acts.
 */
export function accountCanReachHost(db: DbHandle, userId: string): boolean {
  const user = findUser(db, userId);
  return user !== undefined && user.role === "admin" && user.deactivatedAt === null;
}

/** Null means no restriction at all. */
export function visibleProjects(access: Access): ReadonlySet<string> | null {
  return access.projects === null ? null : new Set(access.projects.keys());
}

export function canSeeProject(access: Access, project: string): boolean {
  return roleInProject(access, project) !== null;
}

/** Keeps what the caller may see of a list that spans projects. */
export function filterVisible<T>(
  access: Access,
  items: readonly T[],
  projectOf: (item: T) => string | null,
): T[] {
  return access.projects === null
    ? [...items]
    : items.filter((item) => {
        const project = projectOf(item);
        return project !== null && canSeeProject(access, project);
      });
}

/**
 * A signed-in person sees their own account's events alongside their projects' ones. Accounts are this
 * panel's: whatever a node does beside its projects is for administrators, whoever it says did it.
 */
export function canSeeAction(
  access: Access,
  action: Pick<ActionEntry, "projectName" | "actorEmail" | "node">,
): boolean {
  if (access.projects === null) {
    return true;
  }
  if (action.projectName === null) {
    return (
      action.node == null &&
      access.principal.kind === "session" &&
      action.actorEmail === access.principal.user.email
    );
  }
  return canSeeProject(access, action.projectName);
}

/** Viewers read the inventory: not the notes or an inline source that may say more than it should. */
export function redactForViewer<T extends { notes: string; notesHidden: boolean; source: unknown }>(
  access: Access,
  project: string,
  detail: T,
): T {
  if (roleInProject(access, project) !== "viewer") {
    return detail;
  }
  const source = detail.source as { type?: string; dockerfile?: string } | null;
  const redactedSource =
    source !== null && source.type === "dockerfile" ? { ...source, dockerfile: "" } : source;
  return { ...detail, notes: "", notesHidden: false, source: redactedSource as T["source"] };
}

/** The account behind a WebSocket, looked up again for every check so a change applies at once. */
export function findUser(db: DbHandle, userId: string) {
  return db.select().from(users).where(eq(users.id, userId)).get();
}
