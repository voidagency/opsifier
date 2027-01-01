import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { SessionKind, SessionUser, UserRole } from "@opsifier/contract";
import { and, desc, eq, gt, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { type Db, type DbHandle, isStorageFailure } from "../db";
import { apiTokens, projects, sandboxes, sessions, users } from "../db/schema";
import { unauthorized } from "../errors";
import type { LinkActor } from "../link";

const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const API_TOKEN_PREFIX = "opsifier_";
const API_TOKEN_PATTERN = /^opsifier_[A-Za-z0-9_-]{43}$/;

export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const REMEMBERED_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A token sent in the clear can be copied off the wire, so it must not stay useful for long. */
export const PLAIN_HTTP_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/** Avoids a write on every request while keeping "last used" accurate to the minute. */
const TOKEN_USE_WRITE_INTERVAL_MS = 60_000;
/** The app's session starts its 30 days over when it is used, at most once a day. */
const MOBILE_SESSION_RENEWAL_MS = 24 * 60 * 60 * 1000;

export type UserRow = typeof users.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type ApiTokenRow = typeof apiTokens.$inferSelect;

/** Administering the server itself is a right of its own, apart from being an administrator. */
export const HOST_ADMIN_ONLY = "Only the owner, or an administrator the owner has allowed, can do this.";

export const holdsHostAdmin = (user: Pick<UserRow, "isOwner" | "hostAdmin">): boolean =>
  user.isOwner || user.hostAdmin;

export type Principal =
  | {
      kind: "session";
      sessionId: string;
      user: UserRow;
      /** What the session was opened from. Unknown on a node whose panel doesn't say. */
      sessionKind?: SessionKind;
      /** On a node: its panel asked this person who they are for this very request. */
      proved?: boolean;
      /** What asked for this, when the person only approved it. The activity log says both. */
      askedBy?: string;
    }
  | {
      kind: "token";
      tokenId: string;
      tokenName: string;
      user: UserRow;
      level: "read" | "write";
      /** A delivery pipeline's: it makes the few calls such a program needs, whatever its level says. */
      pipeline: boolean;
      /**
       * What it may have copied into a sandbox, when that is all it is for. Null for any other key. Its `projects`
       * are then the sandboxes it has at this moment, and are not written on it.
       */
      sandboxModels: string[] | null;
      projects: string[] | null;
    };

/**
 * Whether a person is reading a page of the panel, or its phone app. A session kept by the command line is one
 * a program can use as well: it asks for things, and decides nothing that was left to people.
 */
export const isAtScreen = (principal: Principal): boolean =>
  principal.kind === "session" && (principal.sessionKind === "browser" || principal.sessionKind === "mobile");

/** The only shape in which a user leaves the server. */
export function toSessionUser(user: UserRow): SessionUser {
  return {
    id: user.id,
    email: user.email,
    role: user.role as UserRole,
    twoFactorEnabled: user.totpSecret !== null,
    hostAdmin: holdsHostAdmin(user),
  };
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Tokens carry 256 bits of entropy, so a plain hash is all the storage needs. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** How long a new session lasts. Without HTTPS the cap wins, whatever was asked for. */
export function sessionTtlMs(persistent: boolean, secure: boolean): number {
  const ttl = persistent ? REMEMBERED_SESSION_TTL_MS : SESSION_TTL_MS;
  return secure ? ttl : Math.min(ttl, PLAIN_HTTP_SESSION_TTL_MS);
}

export interface NewSession {
  userId: string;
  persistent: boolean;
  /** Whether the session is being opened over HTTPS. */
  secure: boolean;
  /**
   * A browser's session over plain HTTP, whose cookie the browser also sends to the server's other
   * ports: it gets a second secret, which only pages of the panel's own address can read.
   */
  bound?: boolean;
  /** A browser when left out. */
  kind?: SessionKind;
  /** What the command line or the app said about itself. */
  client?: string | null;
  ip: string | null;
  userAgent: string | null;
  now: number;
}

export function insertSession(
  db: DbHandle,
  input: NewSession,
): { token: string; session: SessionRow; binding: string | null } {
  const token = randomToken();
  const binding = input.bound === true ? randomToken() : null;
  const ttl = sessionTtlMs(input.persistent, input.secure);
  const session: SessionRow = {
    id: nanoid(),
    tokenHash: hashToken(token),
    userId: input.userId,
    persistent: input.persistent,
    ip: input.ip,
    userAgent: input.userAgent === null ? null : input.userAgent.slice(0, 512),
    bindingHash: binding === null ? null : hashToken(binding),
    kind: input.kind ?? "browser",
    client: input.client ?? null,
    createdAt: new Date(input.now),
    lastUsedAt: new Date(input.now),
    expiresAt: new Date(input.now + ttl),
  };
  db.insert(sessions).values(session).run();
  return { token, session, binding };
}

/** Whether a request brought the second secret of a session opened over plain HTTP. */
function bindingMatches(binding: string | null | undefined, bindingHash: string): boolean {
  if (binding === null || binding === undefined || !SESSION_TOKEN_PATTERN.test(binding)) {
    return false;
  }
  const given = Buffer.from(hashToken(binding), "hex");
  const kept = Buffer.from(bindingHash, "hex");
  return given.length === kept.length && timingSafeEqual(given, kept);
}

/**
 * The account a session token opens. A session opened over plain HTTP opens only with its second
 * secret as well: its cookie alone, which the browser also sends to the server's other ports, does not.
 * `bound` asks for such a session and no other: the plain-HTTP cookie can be planted from another port,
 * and must not bring in someone's session that needs no second secret.
 */
export function findSessionPrincipal(
  db: DbHandle,
  token: string,
  now: number,
  binding?: string | null,
  options: { bound?: boolean } = {},
): Principal | null {
  if (!SESSION_TOKEN_PATTERN.test(token)) {
    return null;
  }
  const row = db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(
      and(
        eq(sessions.tokenHash, hashToken(token)),
        gt(sessions.expiresAt, new Date(now)),
        isNull(users.deactivatedAt),
      ),
    )
    .get();
  if (row === undefined) {
    return null;
  }
  if (
    row.session.bindingHash === null
      ? options.bound === true
      : !bindingMatches(binding, row.session.bindingHash)
  ) {
    return null;
  }
  recordSessionUse(db, row.session, now);
  return {
    kind: "session",
    sessionId: row.session.id,
    user: row.user,
    sessionKind: row.session.kind,
  };
}

/**
 * Notes when a session was last used, to the minute. The app's session also starts its 30 days over,
 * at most once a day: a phone in use stays signed in, one left in a drawer for a month does not. Only
 * a session that was given the full 30 days does, which one opened over plain HTTP never is.
 */
function recordSessionUse(db: DbHandle, session: SessionRow, now: number): void {
  const renew =
    session.kind === "mobile" &&
    session.expiresAt.getTime() - session.createdAt.getTime() >= REMEMBERED_SESSION_TTL_MS &&
    now + REMEMBERED_SESSION_TTL_MS - session.expiresAt.getTime() >= MOBILE_SESSION_RENEWAL_MS;
  const lastUsed = session.lastUsedAt?.getTime() ?? 0;
  if (!renew && now - lastUsed < TOKEN_USE_WRITE_INTERVAL_MS) {
    return;
  }
  try {
    db.update(sessions)
      .set(
        renew
          ? { lastUsedAt: new Date(now), expiresAt: new Date(now + REMEMBERED_SESSION_TTL_MS) }
          : { lastUsedAt: new Date(now) },
      )
      .where(eq(sessions.id, session.id))
      .run();
  } catch (error) {
    // Bookkeeping, as for keys: signing in must keep working while storage is failing.
    if (!isStorageFailure(error)) {
      throw error;
    }
  }
}

/** Whether a session is still valid, for connections that outlive their upgrade request. */
export function isSessionActive(db: DbHandle, sessionId: string, now: number): boolean {
  const row = db
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), gt(sessions.expiresAt, new Date(now))))
    .get();
  return row !== undefined;
}

export function deleteSession(db: DbHandle, sessionId: string): void {
  db.delete(sessions).where(eq(sessions.id, sessionId)).run();
}

/** The sessions of a user that still work, the most recently used first. */
export function listUserSessions(db: DbHandle, userId: string, now: number): SessionRow[] {
  return db
    .select()
    .from(sessions)
    .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, new Date(now))))
    .orderBy(desc(sql`coalesce(${sessions.lastUsedAt}, ${sessions.createdAt})`), desc(sessions.createdAt))
    .all();
}

/** Ends one session of a user. False when they have none by that id. */
export function deleteUserSession(db: DbHandle, userId: string, sessionId: string): boolean {
  const ended = db
    .delete(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)))
    .returning({ id: sessions.id })
    .all();
  return ended.length > 0;
}

/** Ends every session of a user but one, and returns the ids that were ended. */
export function deleteOtherSessions(db: DbHandle, userId: string, keepSessionId: string): string[] {
  const rows = db
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.userId, userId), ne(sessions.id, keepSessionId)))
    .all();
  const ids = rows.map((row) => row.id);
  if (ids.length > 0) {
    db.delete(sessions).where(inArray(sessions.id, ids)).run();
  }
  return ids;
}

export function purgeExpiredSessions(db: DbHandle, now: number): void {
  db.delete(sessions)
    .where(lte(sessions.expiresAt, new Date(now)))
    .run();
}

export interface NewApiToken {
  userId: string;
  name: string;
  now: number;
  expiresAt?: Date | null;
  level?: "read" | "write";
  pipeline?: boolean;
  sandboxModels?: string[] | null;
  projects?: string[] | null;
}

/** The plain token exists only in the return value: it cannot be read back later. */
export function createApiToken(db: DbHandle, input: NewApiToken): { token: string; row: ApiTokenRow } {
  const token = `${API_TOKEN_PREFIX}${randomToken()}`;
  const sandboxModels = input.sandboxModels ?? null;
  const row: ApiTokenRow = {
    id: nanoid(),
    userId: input.userId,
    name: input.name,
    tokenHash: hashToken(token),
    tokenPrefix: token.slice(0, API_TOKEN_PREFIX.length + 6),
    // To a version of the panel that knows nothing of pipelines, theirs is a key that only reads. One that knows
    // nothing of sandboxes finds that theirs reads no project at all.
    level: input.pipeline === true || sandboxModels !== null ? "read" : (input.level ?? "write"),
    pipeline: input.pipeline === true,
    sandboxModels,
    projects: sandboxModels !== null ? [] : (input.projects ?? null),
    createdAt: new Date(input.now),
    lastUsedAt: null,
    expiresAt: input.expiresAt ?? null,
  };
  db.insert(apiTokens).values(row).run();
  return { token, row };
}

/**
 * The sandboxes a key asked for that are still there, by the names of the projects they are. One whose time has come
 * is on its way out, and one that has no date any more is somebody's to keep: neither is the key's.
 */
const sandboxesOf = (db: DbHandle, tokenId: string, now: number): string[] =>
  db
    .select({ name: projects.name })
    .from(projects)
    .innerJoin(sandboxes, eq(projects.sandbox, sandboxes.id))
    .where(
      and(eq(sandboxes.tokenId, tokenId), isNull(sandboxes.endedAt), gt(projects.expiresAt, new Date(now))),
    )
    .all()
    .map(({ name }) => name);

/** What a key is for, as every request with it is judged. */
export const reachOfToken = (
  db: DbHandle,
  row: ApiTokenRow,
  now: number,
): Pick<Extract<Principal, { kind: "token" }>, "pipeline" | "sandboxModels" | "projects"> => {
  const sandboxModels = row.sandboxModels ?? null;
  return {
    pipeline: row.pipeline,
    sandboxModels,
    projects: sandboxModels === null ? (row.projects ?? null) : sandboxesOf(db, row.id, now),
  };
};

export function findTokenPrincipal(db: Db, token: string, now: number): Principal | null {
  if (!API_TOKEN_PATTERN.test(token)) {
    return null;
  }
  const row = db
    .select({ token: apiTokens, user: users })
    .from(apiTokens)
    .innerJoin(users, eq(apiTokens.userId, users.id))
    .where(
      and(
        eq(apiTokens.tokenHash, hashToken(token)),
        or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, new Date(now))),
        isNull(users.deactivatedAt),
      ),
    )
    .get();
  if (row === undefined) {
    return null;
  }

  const lastUsed = row.token.lastUsedAt?.getTime() ?? 0;
  if (now - lastUsed >= TOKEN_USE_WRITE_INTERVAL_MS) {
    try {
      db.update(apiTokens)
        .set({ lastUsedAt: new Date(now) })
        .where(eq(apiTokens.id, row.token.id))
        .run();
    } catch (error) {
      // When a key was last used is bookkeeping: reading must keep working while storage is failing.
      if (!isStorageFailure(error)) {
        throw error;
      }
    }
  }
  return {
    kind: "token",
    tokenId: row.token.id,
    tokenName: row.token.name,
    user: row.user,
    level: row.token.level,
    ...reachOfToken(db, row.token, now),
  };
}

/** On a panel: whom it says a request is for, when it passes one on to a node. */
export function toLinkActor(principal: Principal | null): LinkActor {
  if (principal === null) {
    return { kind: "none" };
  }
  return principal.kind === "session"
    ? {
        kind: "session",
        user: principal.user.id,
        session: principal.sessionId,
        sessionKind: principal.sessionKind,
        proved: principal.proved,
        askedBy: principal.askedBy,
      }
    : {
        kind: "token",
        user: principal.user.id,
        token: principal.tokenId,
        name: principal.tokenName,
        level: principal.level,
        ...(principal.pipeline ? { pipeline: true } : {}),
        ...(principal.sandboxModels === null ? {} : { sandbox: true }),
        projects: principal.projects,
      };
}

/**
 * On a node, the account the panel says it is asking for, as this engine knows it. The panel already
 * checked its credential; what it may do here is worked out again from the copy of its rights.
 */
export function findLinkPrincipal(db: DbHandle, actor: LinkActor | null): Principal | null {
  if (actor === null) {
    throw unauthorized("unknown_actor", "This request does not say whom it is for.");
  }
  if (actor.kind === "panel" || actor.kind === "none") {
    return null;
  }
  const user = db
    .select()
    .from(users)
    .where(and(eq(users.id, actor.user), isNull(users.deactivatedAt)))
    .get();
  if (user === undefined) {
    throw unauthorized("unknown_actor", "This server does not know the account behind this request.");
  }
  return actor.kind === "session"
    ? {
        kind: "session",
        sessionId: actor.session,
        user,
        sessionKind: actor.sessionKind,
        proved: actor.proved === true,
        askedBy: actor.askedBy,
      }
    : {
        kind: "token",
        tokenId: actor.token,
        tokenName: actor.name,
        user,
        level: actor.level,
        pipeline: actor.pipeline === true,
        // Which projects it may have copied is for the panel to know: nothing is copied from here.
        sandboxModels: actor.sandbox === true ? [] : null,
        projects: actor.projects,
      };
}

export function revokeApiToken(db: DbHandle, tokenId: string): void {
  db.delete(apiTokens).where(eq(apiTokens.id, tokenId)).run();
}

/** Ends every session of a user and revokes every key: their rights have changed. */
export function revokeUserCredentials(db: DbHandle, userId: string): string[] {
  const ended = db.delete(sessions).where(eq(sessions.userId, userId)).returning({ id: sessions.id }).all();
  db.delete(apiTokens).where(eq(apiTokens.userId, userId)).run();
  return ended.map((row) => row.id);
}
