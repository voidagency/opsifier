import {
  type AccountSession,
  type ChangeCredentialsRequest,
  type CliLoginApprove,
  type CliLoginRequest,
  type CliLoginSession,
  type CliLoginStart,
  type CliLoginStarted,
  type LoginRequest,
  type OpenedSession,
  type SessionState,
  type SessionUser,
  type SetupRequest,
  type TwoFactorDisable,
  type TwoFactorSetup,
  twoFactorClockOffCode,
  twoFactorRequiredCode,
} from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
  buildOtpauthUri,
  CLOCK_OFFSET_MAX_STEPS,
  clockOffsetSteps,
  deleteOtherSessions,
  deleteSession,
  deleteUserSession,
  describeClockOffset,
  ensureSetupToken,
  generateRecoveryCodes,
  generateTotpSecret,
  hashPassword,
  hashRecoveryCode,
  insertSession,
  listUserSessions,
  matchTotpStep,
  type Principal,
  purgeExpiredSessions,
  type RateLimitReservation,
  type RequestMeta,
  removeSetupToken,
  toSessionUser,
  UNKNOWN_IP,
  type UserRow,
  verifyAgainstDecoy,
  verifyPassword,
  verifySetupToken,
} from "../../core/auth";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { apiTokens } from "../../core/db/schema";
import {
  AppError,
  badRequest,
  conflict,
  forbidden,
  notFound,
  serviceUnavailable,
  unauthorized,
} from "../../core/errors";
import { revokeTriggersOfAccount } from "../service-tabs/deployments/trigger";
import { needsTwoFactorSetup, twoFactorRequired } from "../two-factor-policy/service";
import { CLI_LOGIN_INTERVAL_S, CLI_LOGIN_TTL_MS, CliLogins } from "./cli-login";
import * as repo from "./repo";

export interface SignedIn {
  token: string;
  persistent: boolean;
  state: OpenedSession;
}

/** Given to the browser once, with the cookie, and never shown again. */
export function bindingField(binding: string | null): { binding?: string } {
  return binding === null ? {} : { binding };
}

type SessionPrincipal = Extract<Principal, { kind: "session" }>;

const WRONG_CREDENTIALS = "Those credentials are not correct.";
const WRONG_CODE = "That code is not valid.";
const WRONG_SETUP_CODE = "That setup code is not valid.";

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** A password of only spaces passes a length check and is still an empty credential. */
function assertUsablePassword(field: string, password: string): void {
  if (password.trim() === "") {
    throw badRequest("validation_failed", "Some fields need attention.", {
      [field]: "Must not be blank",
    });
  }
}

const activeTotpContext = (userId: string) => `totp:${userId}`;
const pendingTotpContext = (userId: string) => `totp-pending:${userId}`;

/** Long enough to scan a code. An abandoned setup goes inert instead of lingering. */
const PENDING_TOTP_TTL_MS = 15 * 60 * 1000;

interface PendingTotp {
  secret: string;
  expiresAt: number;
}

/**
 * Until someone has claimed the panel, setting it up takes a token only the people who run the
 * server can read. Once a user exists it has no purpose left, so a stale one is cleared away.
 */
export function prepareSetupToken({ db, config, logger }: Pick<AppDeps, "db" | "config" | "logger">): void {
  // Nobody claims a node: its accounts are those of the panel that manages it.
  if (repo.hasAnyUser(db) || config.link !== null) {
    removeSetupToken(config.setupTokenFile);
    return;
  }
  const token = ensureSetupToken(config.setupTokenFile);
  // In the message rather than a field: a field named `token` would be redacted from the log.
  logger.warn(`This panel has no administrator yet. Open /setup?token=${token} to create one.`);
}

export function createAuthService(deps: AppDeps) {
  const { db, config, logger, secrets, actions, realtime, rateLimiter, authLimits, now } = deps;
  const cliLogins = new CliLogins(now);

  function reserveSensitive(userId: string): RateLimitReservation {
    return rateLimiter.consume([{ key: `sensitive:${userId}`, rule: authLimits.sensitivePerUser }]);
  }

  /** The setup under way, or null when there is none or it can no longer be read. */
  function readPendingTotp(sealed: string | null, userId: string): PendingTotp | null {
    if (sealed === null) {
      return null;
    }
    try {
      return JSON.parse(secrets.unseal(sealed, pendingTotpContext(userId))) as PendingTotp;
    } catch {
      return null;
    }
  }

  /** A browser's session. Over plain HTTP it comes with the second secret its pages send back. */
  function openSession(
    handle: DbHandle,
    user: UserRow,
    persistent: boolean,
    meta: RequestMeta,
  ): { token: string; binding: string | null } {
    const { token, binding } = insertSession(handle, {
      userId: user.id,
      persistent,
      secure: meta.secure,
      bound: !meta.secure,
      ip: meta.ip === UNKNOWN_IP ? null : meta.ip,
      userAgent: meta.userAgent,
      now: now(),
    });
    return { token, binding };
  }

  /**
   * The person at the keyboard proves again that they own the account, before something that hands
   * out its power: with their two-factor code when they have one, else with their password.
   */
  async function confirmIdentity(
    principal: SessionPrincipal,
    input: { currentPassword?: string; code?: string; recoveryCode?: string },
  ): Promise<void> {
    if (principal.proved === true) {
      return;
    }
    const attempt = reserveSensitive(principal.user.id);
    const user = repo.findUserById(db, principal.user.id);
    if (user === undefined) {
      throw unauthorized("unauthenticated", "Sign in to continue.");
    }
    if (user.totpSecret !== null) {
      if (input.recoveryCode !== undefined) {
        if (!verifyRecoveryCode(user, input.recoveryCode)) {
          throw badRequest("invalid_recovery_code", WRONG_CODE, { recoveryCode: WRONG_CODE });
        }
      } else if (input.code === undefined || !verifyActiveCode(user, input.code)) {
        throw badRequest("invalid_two_factor_code", WRONG_CODE, { code: WRONG_CODE });
      }
    } else {
      if (input.currentPassword === undefined) {
        throw badRequest("current_password_required", "Enter your password.", {
          currentPassword: "Required",
        });
      }
      await assertCurrentPassword(user, input.currentPassword);
    }
    attempt.refund();
  }

  function verifyActiveCode(user: UserRow, code: string): boolean {
    if (user.totpSecret === null) {
      return false;
    }
    const secret = secrets.unseal(user.totpSecret, activeTotpContext(user.id));
    const step = matchTotpStep(secret, code, { now: now(), afterStep: user.totpLastStep });
    return step !== null && repo.consumeTotpStep(db, user.id, step);
  }

  function verifyRecoveryCode(user: UserRow, code: string): boolean {
    return repo.consumeRecoveryCode(db, user.id, hashRecoveryCode(code));
  }

  async function assertCurrentPassword(user: UserRow, password: string): Promise<void> {
    if (!(await verifyPassword(password, user.passwordHash))) {
      throw badRequest("invalid_current_password", "The current password is not correct.", {
        currentPassword: "Incorrect password",
      });
    }
  }

  return {
    sessionState(principal: Principal | null): SessionState {
      if (!repo.hasAnyUser(db)) {
        return { status: "needs-setup" };
      }
      return principal === null
        ? { status: "signed-out" }
        : {
            status: "signed-in",
            user: toSessionUser(principal.user),
            twoFactorSetupRequired: needsTwoFactorSetup(db, principal.user),
          };
    },

    async setup(input: SetupRequest, meta: RequestMeta): Promise<SignedIn> {
      assertUsablePassword("password", input.password);
      const alreadySetUp = () => conflict("already_set_up", "This panel has already been set up.");

      if (repo.hasAnyUser(db)) {
        throw alreadySetUp();
      }
      rateLimiter.consume([{ key: `setup:${meta.ip}`, rule: authLimits.loginPerAddress }]);

      if (!verifySetupToken(config.setupTokenFile, input.token)) {
        throw forbidden("invalid_setup_token", WRONG_SETUP_CODE, { token: WRONG_SETUP_CODE });
      }

      // Hashing yields to the event loop, so another setup can reach this point too. The
      // transaction below is what lets only one of them through.
      const passwordHash = await hashPassword(input.password);
      const timestamp = new Date(now());

      const signedIn = db.transaction(
        (tx) => {
          if (repo.hasAnyUser(tx)) {
            throw alreadySetUp();
          }
          const user = repo.insertUser(tx, {
            id: nanoid(),
            email: normalizeEmail(input.email),
            name: input.name,
            passwordHash,
            role: "admin",
            isOwner: true,
            createdAt: timestamp,
            updatedAt: timestamp,
          });
          const opened = openSession(tx, user, false, meta);
          return { ...opened, user };
        },
        { behavior: "immediate" },
      );

      // After the commit: if this fails the token is inert anyway, and the next boot removes it.
      try {
        removeSetupToken(config.setupTokenFile);
      } catch (error) {
        logger.error({ err: error }, "The used setup token could not be deleted");
      }

      actions.record({
        type: "auth.setup",
        title: "Created the administrator account",
        actorEmail: signedIn.user.email,
      });
      return {
        token: signedIn.token,
        persistent: false,
        state: {
          status: "signed-in",
          user: toSessionUser(signedIn.user),
          // No rule can exist before the panel has its first account.
          twoFactorSetupRequired: false,
          ...bindingField(signedIn.binding),
        },
      };
    },

    async login(input: LoginRequest, meta: RequestMeta): Promise<SignedIn> {
      const email = normalizeEmail(input.email);
      const pairKey = `login:pair:${meta.ip}:${email}`;
      const emailKey = `login:email:${email}`;
      const knownAddress = meta.ip !== UNKNOWN_IP && rateLimiter.hasSignedInFrom(email, meta.ip);
      // Counted before the password is checked, so that concurrent guesses cannot race past.
      // Failures from many addresses lock an account, but not out of an address it already
      // signed in from: otherwise anyone could keep its owner out (#70753). A demonstration's
      // password is public, so locking its account would only let anyone keep every visitor out.
      const lockable = !knownAddress && config.demo === null;
      const attempt = rateLimiter.consume([
        { key: pairKey, rule: authLimits.loginPerAddressAndEmail },
        { key: `login:address:${meta.ip}`, rule: authLimits.loginPerAddress },
        ...(lockable ? [{ key: emailKey, rule: authLimits.loginPerEmail }] : []),
      ]);

      const candidate = repo.findUserByEmail(db, email);
      if (candidate === undefined) {
        await verifyAgainstDecoy(input.password);
        throw unauthorized("invalid_credentials", WRONG_CREDENTIALS);
      }
      if (!(await verifyPassword(input.password, candidate.passwordHash))) {
        throw unauthorized("invalid_credentials", WRONG_CREDENTIALS);
      }

      // Re-read after the slow hash, so a password change or 2FA setup in the meantime counts.
      const user = repo.findUserById(db, candidate.id);
      if (user === undefined || user.passwordHash !== candidate.passwordHash || user.deactivatedAt !== null) {
        throw unauthorized("invalid_credentials", WRONG_CREDENTIALS);
      }

      let usedRecoveryCode = false;
      if (user.totpSecret !== null) {
        if (input.recoveryCode !== undefined) {
          if (!verifyRecoveryCode(user, input.recoveryCode)) {
            throw unauthorized("invalid_recovery_code", WRONG_CODE, { recoveryCode: WRONG_CODE });
          }
          usedRecoveryCode = true;
        } else if (input.code === undefined) {
          attempt.refund();
          throw new AppError(401, twoFactorRequiredCode, "Enter the code from your authenticator app.");
        } else if (!verifyActiveCode(user, input.code)) {
          throw unauthorized("invalid_two_factor_code", WRONG_CODE, { code: WRONG_CODE });
        }
      }

      // A verified sign-in clears what others failed on this account, not what this address
      // failed on other accounts.
      attempt.forgive(pairKey, emailKey);
      if (meta.ip !== UNKNOWN_IP) {
        rateLimiter.rememberSignIn(email, meta.ip);
      }
      purgeExpiredSessions(db, now());
      const { token, binding } = openSession(db, user, input.rememberMe, meta);
      const signedIn = usedRecoveryCode ? "Signed in with a recovery code" : "Signed in";
      actions.record({
        type: "auth.login",
        title: meta.ip === UNKNOWN_IP ? signedIn : `${signedIn} from ${meta.ip}`,
        actorEmail: user.email,
      });
      return {
        token,
        persistent: input.rememberMe,
        state: {
          status: "signed-in",
          user: toSessionUser(user),
          twoFactorSetupRequired: needsTwoFactorSetup(db, user),
          ...bindingField(binding),
        },
      };
    },

    /** Ends the session carried by the request. Safe to call with none. */
    async changeCredentials(
      principal: SessionPrincipal,
      input: ChangeCredentialsRequest,
    ): Promise<SessionUser> {
      assertUsablePassword("newPassword", input.newPassword);
      const { user } = principal;
      const attempt = reserveSensitive(user.id);

      if (!(await verifyPassword(input.currentPassword, user.passwordHash))) {
        throw badRequest("invalid_current_password", "The current password is not correct.", {
          currentPassword: "Incorrect password",
        });
      }

      const email = normalizeEmail(input.email);
      const passwordHash = await hashPassword(input.newPassword);

      const { updated, endedSessions } = db.transaction(
        (tx) => {
          const current = repo.findUserById(tx, user.id);
          if (current === undefined || current.passwordHash !== user.passwordHash) {
            throw conflict("credentials_changed", "These credentials were changed by another request.");
          }
          const holder = repo.findUserByEmail(tx, email);
          if (holder !== undefined && holder.id !== user.id) {
            throw conflict("email_taken", "That email is already in use.", { email: "Already in use" });
          }
          const updated = repo.updateCredentials(tx, user.id, {
            email,
            passwordHash,
            updatedAt: new Date(now()),
          });
          // Keys carry the account's authority, so changing how it signs in revokes them as well.
          tx.delete(apiTokens).where(eq(apiTokens.userId, user.id)).run();
          // Its rights haven't changed, so what it issued goes but what it could merely read stays.
          revokeTriggersOfAccount(tx, user.id, () => false, new Date(now()));
          return { updated, endedSessions: deleteOtherSessions(tx, user.id, principal.sessionId) };
        },
        { behavior: "immediate" },
      );

      attempt.refund();
      realtime.disconnectSessions(endedSessions);
      actions.record({
        type: "auth.credentials",
        title: "Changed account credentials",
        actorEmail: updated.email,
      });
      return toSessionUser(updated);
    },

    /**
     * Generates a setup secret and keeps it apart from the active one, so opening the dialog
     * and walking away never touches a working second factor. It takes the password: a session
     * on its own, stolen or left open, must not be able to lock the owner out with a new device.
     * Opening it again while a setup is under way shows the same key, for another 15 minutes: an
     * authenticator entry already added keeps working, instead of a second one with the same name.
     * `newKey` starts over with another, for a key that was shared or shown somewhere.
     */
    async beginTwoFactor(
      principal: SessionPrincipal,
      currentPassword: string,
      newKey = false,
    ): Promise<TwoFactorSetup> {
      const { user } = principal;
      if (user.totpSecret !== null) {
        throw conflict("two_factor_already_enabled", "Two-factor authentication is already on.");
      }
      const attempt = reserveSensitive(user.id);
      await assertCurrentPassword(user, currentPassword);
      attempt.refund();

      const underWay = newKey
        ? null
        : readPendingTotp(repo.findUserById(db, user.id)?.totpPendingSecret ?? null, user.id);
      const secret = underWay !== null && underWay.expiresAt > now() ? underWay.secret : generateTotpSecret();
      const pending: PendingTotp = { secret, expiresAt: now() + PENDING_TOTP_TTL_MS };
      repo.setPendingTotp(
        db,
        user.id,
        secrets.seal(JSON.stringify(pending), pendingTotpContext(user.id)),
        new Date(now()),
      );
      return { secret, otpauthUri: buildOtpauthUri(user.email, secret) };
    },

    /** The recovery codes in the result exist nowhere else: only their hashes are stored. */
    enableTwoFactor(
      principal: SessionPrincipal,
      code: string,
    ): { user: SessionUser; recoveryCodes: string[] } {
      const attempt = reserveSensitive(principal.user.id);
      const user = repo.findUserById(db, principal.user.id);
      if (user === undefined || user.totpSecret !== null) {
        throw conflict("two_factor_already_enabled", "Two-factor authentication is already on.");
      }
      if (user.totpPendingSecret === null) {
        throw conflict("two_factor_not_started", "Start the setup first.");
      }

      const pending = JSON.parse(
        secrets.unseal(user.totpPendingSecret, pendingTotpContext(user.id)),
      ) as PendingTotp;
      if (pending.expiresAt <= now()) {
        throw conflict("two_factor_not_started", "The setup expired. Start it again.");
      }

      const step = matchTotpStep(pending.secret, code, { now: now(), afterStep: null });
      if (step === null) {
        // The usual reason a scanned key never works is the phone's clock: say so, and by how much.
        const offset = clockOffsetSteps(pending.secret, code, {
          now: now(),
          maxSteps: CLOCK_OFFSET_MAX_STEPS,
        });
        if (offset !== null) {
          const about = describeClockOffset(offset);
          const message = `Your phone's clock is about ${about} off, so its codes don't match. Set its date and time to automatic, then try again.`;
          throw badRequest(twoFactorClockOffCode, message, { code: message }, { offset: about });
        }
        throw badRequest("invalid_two_factor_code", WRONG_CODE, { code: WRONG_CODE });
      }

      const timestamp = new Date(now());
      const sealedSecret = secrets.seal(pending.secret, activeTotpContext(user.id));
      const pendingSecret = user.totpPendingSecret;
      const recoveryCodes = generateRecoveryCodes();
      const updated = db.transaction(
        (tx) => {
          const activated = repo.activateTotp(tx, user.id, pendingSecret, sealedSecret, step, timestamp);
          if (activated === undefined) {
            throw conflict("two_factor_setup_changed", "The setup changed. Start again.");
          }
          repo.replaceRecoveryCodes(tx, user.id, recoveryCodes.map(hashRecoveryCode), timestamp);
          return activated;
        },
        { behavior: "immediate" },
      );

      attempt.refund();
      // Whoever else was signed in did not prove possession of the new factor.
      realtime.disconnectSessions(deleteOtherSessions(db, user.id, principal.sessionId));
      actions.record({
        type: "auth.two-factor",
        title: "Enabled two-factor authentication",
        actorEmail: user.email,
      });
      return { user: toSessionUser(updated), recoveryCodes };
    },

    async disableTwoFactor(principal: SessionPrincipal, input: TwoFactorDisable): Promise<SessionUser> {
      const attempt = reserveSensitive(principal.user.id);
      if (principal.user.totpSecret === null) {
        throw conflict("two_factor_not_enabled", "Two-factor authentication is not on.");
      }
      if (twoFactorRequired(db)) {
        throw conflict(
          "two_factor_required_by_policy",
          "This panel requires two-factor sign-in, so it can't be turned off.",
        );
      }
      // Before any code is checked, so that a wrong password cannot use one up.
      await assertCurrentPassword(principal.user, input.currentPassword);

      // Re-read after the slow hash, so a code spent in the meantime counts as spent.
      const user = repo.findUserById(db, principal.user.id);
      if (user === undefined || user.totpSecret === null) {
        throw conflict("two_factor_not_enabled", "Two-factor authentication is not on.");
      }
      if (input.recoveryCode !== undefined) {
        if (!verifyRecoveryCode(user, input.recoveryCode)) {
          throw badRequest("invalid_recovery_code", WRONG_CODE, { recoveryCode: WRONG_CODE });
        }
      } else if (input.code === undefined || !verifyActiveCode(user, input.code)) {
        throw badRequest("invalid_two_factor_code", WRONG_CODE, { code: WRONG_CODE });
      }

      const updated = db.transaction(
        (tx) => {
          repo.deleteRecoveryCodes(tx, user.id);
          return repo.clearTotp(tx, user.id, new Date(now()));
        },
        { behavior: "immediate" },
      );
      attempt.refund();
      actions.record({
        type: "auth.two-factor",
        title: "Disabled two-factor authentication",
        actorEmail: user.email,
      });
      return toSessionUser(updated);
    },

    /** A command line asks to sign in as a person. Nothing is granted until someone approves it. */
    startCliLogin(input: CliLoginStart, meta: RequestMeta): CliLoginStarted {
      rateLimiter.consume([{ key: `cli-login:address:${meta.ip}`, rule: authLimits.loginPerAddress }]);
      const started = cliLogins.start(
        input.client,
        input.kind ?? "command-line",
        meta.ip === UNKNOWN_IP ? null : meta.ip,
      );
      if (started === null) {
        throw serviceUnavailable(
          "cli_login_busy",
          "Too many sign-in requests are waiting. Try again in a few minutes.",
        );
      }
      return {
        deviceCode: started.deviceCode,
        userCode: started.entry.userCode,
        verificationPath: `/cli-login?code=${started.entry.userCode}`,
        expiresIn: Math.round(CLI_LOGIN_TTL_MS / 1000),
        interval: CLI_LOGIN_INTERVAL_S,
      };
    },

    /** The command line asks for its session. Handed over once, when a person has approved it. */
    collectCliLogin(deviceCode: string, meta: RequestMeta): CliLoginSession | { status: "pending" } {
      const collected = cliLogins.collect(deviceCode);
      if (collected.status === "pending") {
        return { status: "pending" };
      }
      if (collected.status === "gone") {
        throw new AppError(
          410,
          "cli_login_gone",
          collected.reason === "denied"
            ? "This sign-in was refused in the panel."
            : "This sign-in request has expired or is unknown. Start again.",
        );
      }
      const user =
        collected.entry.userId === undefined ? undefined : repo.findUserById(db, collected.entry.userId);
      if (user === undefined || user.deactivatedAt !== null) {
        throw new AppError(410, "cli_login_gone", "The account that approved this sign-in no longer exists.");
      }
      const { client, kind } = collected.entry;
      const app = kind === "mobile";
      const { token, session } = insertSession(db, {
        userId: user.id,
        // The app's session lasts 30 days, and starts them over while it is used.
        persistent: app,
        secure: meta.secure,
        kind,
        client,
        ip: meta.ip === UNKNOWN_IP ? null : meta.ip,
        userAgent: app ? `Opsifier app on ${client}` : `opsifier command line on ${client}`,
        now: now(),
      });
      actions.record({
        type: "auth.cli-login",
        title: app ? `Signed in the Opsifier app on ${client}` : `Signed in the command line on ${client}`,
        actorEmail: user.email,
      });
      return {
        status: "approved",
        token,
        expiresAt: session.expiresAt.toISOString(),
        user: toSessionUser(user),
      };
    },

    /** What the approval page shows about a request still waiting. */
    viewCliLogin(userCode: string, meta: RequestMeta): CliLoginRequest {
      const entry = cliLogins.waiting(userCode);
      if (entry === undefined) {
        throw notFound("This sign-in request has expired, was already answered, or does not exist.");
      }
      return {
        userCode: entry.userCode,
        client: entry.client,
        kind: entry.kind,
        address: entry.address,
        sameAddress: entry.address !== null && entry.address === meta.ip,
        requestedAt: new Date(entry.requestedAt).toISOString(),
        expiresAt: new Date(entry.expiresAt).toISOString(),
      };
    },

    /**
     * Approving hands a session of this account to a terminal: the person proves again who they are,
     * with their code when they have one, else their password.
     */
    confirmIdentity,

    /**
     * Approving hands a session of this account to a terminal: the person proves again who they are,
     * with their code when they have one, else their password.
     */
    async approveCliLogin(
      principal: SessionPrincipal,
      userCode: string,
      input: CliLoginApprove,
    ): Promise<void> {
      if (cliLogins.waiting(userCode) === undefined) {
        throw notFound("This sign-in request has expired, was already answered, or does not exist.");
      }
      await confirmIdentity(principal, input);
      // Checked again after the slow checks, so two tabs cannot both answer it.
      const entry = cliLogins.waiting(userCode);
      if (entry === undefined) {
        throw notFound("This sign-in request has expired, was already answered, or does not exist.");
      }
      cliLogins.approve(entry, principal.user.id);
    },

    denyCliLogin(userCode: string): void {
      const entry = cliLogins.waiting(userCode);
      if (entry === undefined) {
        throw notFound("This sign-in request has expired, was already answered, or does not exist.");
      }
      cliLogins.deny(entry);
    },

    /** Ends the session a request signs with, whether its token came in a cookie or a header. */
    endSession(sessionId: string): void {
      deleteSession(db, sessionId);
      realtime.disconnectSessions([sessionId]);
    },

    /** Where this account is signed in: browsers, command lines and phones, without their secrets. */
    listSessions(principal: SessionPrincipal): AccountSession[] {
      return listUserSessions(db, principal.user.id, now()).map((session) => ({
        id: session.id,
        kind: session.kind,
        client: session.client,
        userAgent: session.kind === "browser" ? session.userAgent : null,
        ip: session.ip,
        createdAt: session.createdAt.toISOString(),
        lastUsedAt: session.lastUsedAt?.toISOString() ?? null,
        expiresAt: session.expiresAt.toISOString(),
        current: session.id === principal.sessionId,
      }));
    },

    /**
     * Signs a phone, a command line or another browser of this account out, at once: its open
     * connections close too. The session making the request ends by signing out instead.
     */
    endOwnSession(principal: SessionPrincipal, sessionId: string): void {
      if (sessionId === principal.sessionId) {
        throw conflict("current_session", "This is the session you are using: sign out instead.");
      }
      if (!deleteUserSession(db, principal.user.id, sessionId)) {
        throw notFound("This session has already ended, or is not one of yours.");
      }
      realtime.disconnectSessions([sessionId]);
      actions.record({
        type: "auth.session-ended",
        title: "Signed out a session from the settings",
        actorEmail: principal.user.email,
      });
    },
  };
}
