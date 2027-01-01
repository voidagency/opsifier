import { z } from "zod";
import { passwordMaxLength, userRole } from "./auth";
import { projectName } from "./common";

/**
 * What someone may do inside one project they were given access to, weakest first. A viewer reads the
 * inventory and the state of things, an operator also configures and deploys, and a maintainer also
 * opens a console in the project's services.
 */
export const projectRoles = ["viewer", "operator", "maintainer"] as const;
export const projectRole = z.enum(projectRoles);
export type ProjectRole = z.infer<typeof projectRole>;

/** How strong a role is: 0 for none, then one step per role. */
export const projectRoleRank = (role: ProjectRole | null | undefined): number =>
  role === null || role === undefined ? 0 : projectRoles.indexOf(role) + 1;

export const projectGrant = z.strictObject({ project: projectName, role: projectRole });
export type ProjectGrant = z.infer<typeof projectGrant>;

/**
 * A member's role in every project, those created later included. Null when the account has none, and
 * always for an administrator, who reaches everything anyway.
 */
export const allProjectsRole = projectRole.nullable();
export type AllProjectsRole = z.infer<typeof allProjectsRole>;

/**
 * The role a member holds in one project: the stronger of their role in every project and the
 * project's own grant. Null when neither gives them the project.
 */
export function effectiveProjectRole(
  allProjects: ProjectRole | null,
  own: ProjectRole | null | undefined,
): ProjectRole | null {
  return projectRoleRank(own) > projectRoleRank(allProjects) ? (own ?? null) : allProjects;
}

/** An account's sign-in address. */
export const accountEmail = z.email("Enter a valid email address").max(254, "Must be at most 254 characters");

/** A password someone chooses: long enough, and not only spaces. */
export const accountPassword = z
  .string()
  .min(12, "Use at least 12 characters")
  .max(passwordMaxLength, `Must be at most ${passwordMaxLength} characters`)
  .refine((value) => value.trim() !== "", "Must not be blank");

/** What a member reaches, at most once per project. */
export const projectGrants = z
  .array(projectGrant)
  .max(256, "At most 256 projects")
  .refine(
    (grants) => new Set(grants.map((grant) => grant.project)).size === grants.length,
    "Each project can only be listed once",
  );

/** One account, as an administrator sees it. */
export const panelUser = z.object({
  id: z.string(),
  email: z.string(),
  /** Empty for an account that was never asked for one. */
  name: z.string(),
  role: userRole,
  /** The account that claimed this panel: it cannot be deleted or demoted. */
  owner: z.boolean(),
  /** May open a shell on the server, list its disk and reboot it. Separate from service consoles. */
  hostAdmin: z.boolean().default(false),
  twoFactorEnabled: z.boolean(),
  /** False while it is deactivated: it can't sign in and holds no sessions or keys. */
  active: z.boolean(),
  createdAt: z.iso.datetime(),
  projects: z.array(projectGrant),
  /** Its role in every project, those created later included. Each project gets the stronger role. */
  allProjects: allProjectsRole.default(null),
  apiKeyCount: z.number().int().min(0),
});
export type PanelUser = z.infer<typeof panelUser>;

/** GET /api/v1/users */
export const userList = z.object({ users: z.array(panelUser) });
export type UserList = z.infer<typeof userList>;

export const userPath = z.object({ user: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid id") });

/** POST /api/v1/users */
export const createUserRequest = z.strictObject({
  email: accountEmail,
  password: accountPassword,
  role: userRole.default("member"),
  projects: projectGrants.default([]),
  /** A role in every project, those created later included. An administrator holds none. */
  allProjects: allProjectsRole.default(null),
});
export type CreateUserRequest = z.infer<typeof createUserRequest>;

/**
 * PUT /api/v1/users/{user}. Every field is the new value, except that a password, a role in every
 * project and server access left out stay as they are.
 */
export const updateUserRequest = z.strictObject({
  email: accountEmail,
  role: userRole,
  projects: projectGrants,
  /** A role in every project, those created later included, or null for none. */
  allProjects: allProjectsRole.optional(),
  password: accountPassword.optional(),
  /** Administering the server itself, which only the owner can hand out. Left out, it stays as it is. */
  hostAdmin: z.boolean().optional(),
});
export type UpdateUserRequest = z.infer<typeof updateUserRequest>;

/** What an account can do in one project: a member's role there, or `admin` for an administrator. */
export const projectMemberRole = z.enum([...projectRoles, "admin"]);
export type ProjectMemberRole = z.infer<typeof projectMemberRole>;

/** One account that reaches a project, as an administrator sees it from that project. */
export const projectMember = z.object({
  id: z.string(),
  email: z.string(),
  /** Empty for an account that was never asked for one. */
  name: z.string(),
  owner: z.boolean(),
  /** An administrator reaches every project as one, and nothing set on a project changes that. */
  administrator: z.boolean(),
  /** False while the account is deactivated: it keeps its rights for when it comes back. */
  active: z.boolean(),
  /** What it can do here: the stronger of its two roles, or `admin`. */
  role: projectMemberRole,
  /** The role this project gives it of its own. Null for none. */
  grant: projectRole.nullable(),
  /** Its role in every project, which only the account's own page changes. */
  allProjects: allProjectsRole,
});
export type ProjectMember = z.infer<typeof projectMember>;

/** GET /api/v1/projects/{project}/members: the accounts that reach the project, and only those. */
export const projectMemberList = z.object({ members: z.array(projectMember) });
export type ProjectMemberList = z.infer<typeof projectMemberList>;

export const projectMembersPath = z.object({ project: projectName });
export const projectMemberPath = projectMembersPath.extend(userPath.shape);

/** PUT /api/v1/projects/{project}/members/{user}: the project's own role for a member, null for none. */
export const setProjectMemberRequest = z.strictObject({ role: projectRole.nullable() });
export type SetProjectMemberRequest = z.infer<typeof setProjectMemberRequest>;

/** DELETE /api/v1/users/{user}: the account's exact email, typed again. */
export const deleteUserRequest = z.strictObject({ confirm: z.string().min(1, "Required") });
export type DeleteUserRequest = z.infer<typeof deleteUserRequest>;

/** POST /api/v1/users/{user}/active */
export const setUserActiveRequest = z.strictObject({ active: z.boolean() });
export type SetUserActiveRequest = z.infer<typeof setUserActiveRequest>;

export const apiKeyLevel = z.enum(["read", "write"]);
export type ApiKeyLevel = z.infer<typeof apiKeyLevel>;

export const API_KEY_DEFAULT_DAYS = 90;
export const API_KEY_MAX_DAYS = 365;
/** How many projects one key can have copied into sandboxes. */
export const MAX_KEY_MODELS = 32;

/** An API key, without its secret. The secret exists only in the answer that created it. */
export const apiKey = z.object({
  id: z.string(),
  name: z.string(),
  /** The first characters of the secret, so people can tell keys apart. */
  prefix: z.string(),
  level: apiKeyLevel,
  /**
   * Held by a delivery pipeline: of all that `level` says, it only makes the few calls such a program needs.
   * Left out for every other key.
   */
  pipeline: z.boolean().optional(),
  /**
   * The projects it may have copied into a sandbox. Such a key does that, works in the copies it asked for, and
   * reaches nothing else. Left out for every other key.
   */
  sandboxModels: z.array(z.string()).optional(),
  /** The only projects it reaches. Null means every project its owner reaches. */
  projects: z.array(z.string()).nullable(),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime(),
});
export type ApiKey = z.infer<typeof apiKey>;

/** GET /api/v1/me/api-keys and GET /api/v1/users/{user}/api-keys */
export const apiKeyList = z.object({ keys: z.array(apiKey) });
export type ApiKeyList = z.infer<typeof apiKeyList>;

export const apiKeyPath = z.object({ key: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid id") });
export const userApiKeyPath = userPath.extend(apiKeyPath.shape);

/** POST /api/v1/me/api-keys */
export const createApiKeyRequest = z
  .strictObject({
    name: z.string().trim().min(1, "Required").max(64, "Must be at most 64 characters"),
    level: apiKeyLevel.default("read"),
    /** For a delivery pipeline. `level` then says nothing, and its projects have to be named. */
    pipeline: z.boolean().default(false),
    /** For a program that works in sandboxes: what it may have copied. `level` and `projects` then say nothing. */
    sandboxModels: z
      .array(projectName)
      .min(1, "Pick at least one project")
      .max(MAX_KEY_MODELS)
      .nullable()
      .default(null),
    projects: z.array(projectName).min(1, "Pick at least one project").max(256).nullable().default(null),
    expiresInDays: z
      .number()
      .int("Must be a whole number of days")
      .min(1, "At least one day")
      .max(API_KEY_MAX_DAYS, `At most ${API_KEY_MAX_DAYS} days`)
      .default(API_KEY_DEFAULT_DAYS),
  })
  .refine(({ pipeline, projects }) => !pipeline || projects !== null, {
    path: ["projects"],
    message: "Pick the projects this pipeline works on",
  })
  .refine(({ pipeline, projects, sandboxModels }) => sandboxModels === null || !(pipeline || projects), {
    path: ["sandboxModels"],
    message: "A key of sandboxes is for nothing else",
  });
export type CreateApiKeyRequest = z.input<typeof createApiKeyRequest>;

/** The answer to creating a key: the only time `token` is ever sent. */
export const createdApiKey = apiKey.extend({ token: z.string() });
export type CreatedApiKey = z.infer<typeof createdApiKey>;
