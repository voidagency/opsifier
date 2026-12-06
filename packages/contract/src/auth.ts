import { z } from "zod";

export const userRole = z.enum(["admin", "member"]);
export type UserRole = z.infer<typeof userRole>;

export const sessionUser = z.object({
  id: z.string(),
  email: z.email(),
  role: userRole,
  twoFactorEnabled: z.boolean(),
  /** May open a shell on the server, list its disk and reboot it. */
  hostAdmin: z.boolean().default(false),
});
export type SessionUser = z.infer<typeof sessionUser>;

const signedIn = z.object({
  status: z.literal("signed-in"),
  user: sessionUser,
  /**
   * True while this panel requires two-factor sign-in and this account hasn't turned it on: until it
   * does, turning it on is all it can do.
   */
  twoFactorSetupRequired: z.boolean().default(false),
});

/** GET /api/v1/auth/session */
export const sessionState = z.discriminatedUnion("status", [
  z.object({ status: z.literal("needs-setup") }),
  z.object({ status: z.literal("signed-out") }),
  signedIn,
]);
export type SessionState = z.infer<typeof sessionState>;

/**
 * GET /api/v1/auth/demo: the account of a public demonstration, which anyone may sign in with. Every
 * other panel answers 404.
 */
export const demoAccount = z.object({
  email: z.string(),
  /** Public on purpose: the sign-in page shows it. */
  password: z.string(),
  /** When the panel next starts again from its sample data, everything done on it forgotten. */
  resetsAt: z.iso.datetime(),
});
export type DemoAccount = z.infer<typeof demoAccount>;

/** The answer that opens a browser's session: first setup, sign-in, an accepted invitation. */
export const openedSession = signedIn.extend({
  /**
   * Over plain HTTP only: a second secret the page keeps for the panel's own address and sends back
   * with every request, since the cookie also reaches the server's other ports. Given this once.
   */
  binding: z.string().optional(),
});
export type OpenedSession = z.infer<typeof openedSession>;

/** No address can be longer (RFC 5321), and these end up in rate-limit keys and audit lines. */
const email = z.email().max(254, "Must be at most 254 characters");

/** What someone is called: free text, on one line, and shown back in the interface. */
export const personName = z
  .string("Required")
  .trim()
  .min(1, "Required")
  .max(100, "Must be at most 100 characters")
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects
  .regex(/^[^\u0000-\u001f\u007f]*$/, "Must not contain control characters");

/** Longer than any passphrase or password manager produces, and far too short to burden the hash. */
export const passwordMaxLength = 256;

const tooLongPassword = `Must be at most ${passwordMaxLength} characters`;
const newPassword = z.string().min(12, "Use at least 12 characters").max(passwordMaxLength, tooLongPassword);
const existingPassword = z.string().min(1, "Required").max(passwordMaxLength, tooLongPassword);

const totpCode = z.string().regex(/^\d{6}$/, "Enter the 6-digit code");

/** Printed in groups of four, but the dashes and the case do not matter when it is typed back. */
export const recoveryCode = z
  .string()
  .trim()
  .regex(/^[0-9a-z]{4}(?:[- ]?[0-9a-z]{4}){3}$/i, "Enter a recovery code");

/** POST /api/v1/auth/setup: only valid while no user exists. */
export const setupRequest = z.object({
  /** The one-time code printed in the server log at boot. */
  token: z.string().trim().min(1, "Required").max(128, "That setup code is not valid"),
  name: personName,
  email,
  password: newPassword,
});
export type SetupRequest = z.infer<typeof setupRequest>;

/** POST /api/v1/auth/login. Past the password, an account with 2FA needs one of the two codes. */
export const loginRequest = z.object({
  email,
  password: existingPassword,
  code: totpCode.optional(),
  recoveryCode: recoveryCode.optional(),
  rememberMe: z.boolean().default(false),
});
export type LoginRequest = z.infer<typeof loginRequest>;

/** Returned with 401 when the password is right but a 2FA code is needed. */
export const twoFactorRequiredCode = "two_factor_required";
/**
 * A setup code that would be right on a phone whose clock is off by more than the half minute
 * either way the check allows. `params.offset` says by about how much, as « 7 min » or « 1 h ».
 */
export const twoFactorClockOffCode = "two_factor_clock_off";

/** POST /api/v1/auth/credentials */
export const changeCredentialsRequest = z.object({
  email,
  currentPassword: existingPassword,
  newPassword,
});
export type ChangeCredentialsRequest = z.infer<typeof changeCredentialsRequest>;

/**
 * POST /api/v1/auth/two-factor/begin. A stolen session must not be able to enrol its own device.
 * A setup under way keeps its key; `newKey` starts over with another, for one that was shared.
 */
export const twoFactorBegin = z.object({
  currentPassword: existingPassword,
  newKey: z.boolean().optional(),
});
export type TwoFactorBegin = z.infer<typeof twoFactorBegin>;

export const twoFactorSetup = z.object({
  secret: z.string(),
  otpauthUri: z.string(),
});
export type TwoFactorSetup = z.infer<typeof twoFactorSetup>;

/** POST /api/v1/auth/two-factor/enable */
export const twoFactorConfirm = z.object({
  code: totpCode,
});
export type TwoFactorConfirm = z.infer<typeof twoFactorConfirm>;

/** The answer to /enable: the new session state plus the recovery codes, returned this once. */
export const twoFactorEnabled = z.object({
  status: z.literal("signed-in"),
  user: sessionUser,
  recoveryCodes: z.array(z.string()),
});
export type TwoFactorEnabled = z.infer<typeof twoFactorEnabled>;

/** POST /api/v1/auth/two-factor/disable. A recovery code is accepted so a lost phone is not a dead end. */
export const twoFactorDisable = z
  .object({
    currentPassword: existingPassword,
    code: totpCode.optional(),
    recoveryCode: recoveryCode.optional(),
  })
  .refine((value) => value.code !== undefined || value.recoveryCode !== undefined, {
    path: ["code"],
    message: "Enter the 6-digit code or a recovery code",
  });
export type TwoFactorDisable = z.infer<typeof twoFactorDisable>;

/** PUT /api/v1/settings/two-factor. Only the owner changes it, once their own account has it. */
export const twoFactorPolicy = z.strictObject({
  /** Every account must turn on two-factor sign-in, and can do nothing else until it has. */
  required: z.boolean(),
});
export type TwoFactorPolicy = z.infer<typeof twoFactorPolicy>;

/** GET /api/v1/settings/two-factor */
export const twoFactorPolicyState = z.object({
  required: z.boolean(),
  /** Accounts without two-factor sign-in: while it is required, they can only turn it on. */
  accountsWithout: z.number().int().min(0),
  /** Whether the person asking may change it: only the owner can. */
  canChange: z.boolean(),
});
export type TwoFactorPolicyState = z.infer<typeof twoFactorPolicyState>;

/**
 * What asks to sign in as a person: the command line, or the Opsifier app on a phone. The app's
 * session lasts 30 days and starts over each day it is used, and its approval page sends the person
 * back to the app.
 */
export const cliLoginKind = z.enum(["command-line", "mobile"]);
export type CliLoginKind = z.infer<typeof cliLoginKind>;

/**
 * Signing the command line in as a person (`opsifier login --web`). The command line asks for a
 * request, the person approves it in a signed-in browser, and the command line receives a session of
 * its own: account administration, which API keys can never reach, then works from a terminal. The
 * Opsifier app signs in the same way.
 */
export const cliLoginStart = z.strictObject({
  /** What the command line says about itself, shown on the approval page: its host name, say. */
  client: z.string().trim().min(1, "Required").max(120, "Must be at most 120 characters"),
  /**
   * The command line when left out. A panel from before this field refuses it with 400: the app can
   * then ask again without it, for a session of a day.
   */
  kind: cliLoginKind.optional(),
});
export type CliLoginStart = z.infer<typeof cliLoginStart>;

/** POST /api/v1/auth/cli/start */
export const cliLoginStarted = z.object({
  /** Secret: only the command line that asked holds it, and only it can collect the session. */
  deviceCode: z.string(),
  /** Shown in the terminal and on the approval page, so the person can tell the two match. */
  userCode: z.string(),
  /** Where to approve it, from the panel's address. */
  verificationPath: z.string(),
  expiresIn: z.number().int().min(1),
  /** How often to ask for the session, in seconds. */
  interval: z.number().int().min(1),
});
export type CliLoginStarted = z.infer<typeof cliLoginStarted>;

export const cliLoginCollect = z.strictObject({ deviceCode: z.string().min(1).max(200) });
export type CliLoginCollect = z.infer<typeof cliLoginCollect>;

/** POST /api/v1/auth/cli/token, once the request is approved. Given out once. */
export const cliLoginSession = z.object({
  status: z.literal("approved"),
  token: z.string(),
  expiresAt: z.string(),
  user: sessionUser,
});
export type CliLoginSession = z.infer<typeof cliLoginSession>;

/** POST /api/v1/auth/cli/token, while nobody has answered yet. */
export const cliLoginPending = z.object({ status: z.literal("pending") });

/** GET /api/v1/auth/cli/requests/{code}: what the approval page shows. */
export const cliLoginRequest = z.object({
  userCode: z.string(),
  client: z.string(),
  kind: cliLoginKind,
  /** The address the request came from, when known. */
  address: z.string().nullable(),
  /** Whether it is the address of the browser looking at it: a different one deserves a second look. */
  sameAddress: z.boolean(),
  requestedAt: z.string(),
  expiresAt: z.string(),
});
export type CliLoginRequest = z.infer<typeof cliLoginRequest>;

/** POST /api/v1/auth/cli/requests/{code}/approve. The account's code if it has one, else its password. */
export const cliLoginApprove = z.strictObject({
  currentPassword: existingPassword.optional(),
  code: totpCode.optional(),
  recoveryCode: recoveryCode.optional(),
});
export type CliLoginApprove = z.infer<typeof cliLoginApprove>;

export const cliLoginPath = z.object({
  code: z.string().regex(/^[A-Za-z]{4}-?[A-Za-z]{4}$/, "Invalid code"),
});

/** The answer to an approval or a refusal. */
export const cliLoginAnswered = z.object({ status: z.enum(["approved", "denied"]) });

/** Where a session was opened: a browser, the command line, or the Opsifier app on a phone. */
export const sessionKind = z.enum(["browser", "command-line", "mobile"]);
export type SessionKind = z.infer<typeof sessionKind>;

/** A session of the signed-in account, without its secret. */
export const accountSession = z.object({
  id: z.string(),
  kind: sessionKind,
  /** What the command line or the app said about itself: its device name, say. Null for a browser. */
  client: z.string().nullable(),
  /** How a browser describes itself. Null for the command line and the app. */
  userAgent: z.string().nullable(),
  /** The address it was opened from, when known. */
  ip: z.string().nullable(),
  createdAt: z.iso.datetime(),
  /** Kept to the minute. Null for a session not used since this was first recorded. */
  lastUsedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime(),
  /** Whether it is the session this request was made with. */
  current: z.boolean(),
});
export type AccountSession = z.infer<typeof accountSession>;

/** GET /api/v1/me/sessions, the most recently used first. */
export const accountSessionList = z.object({ sessions: z.array(accountSession) });
export type AccountSessionList = z.infer<typeof accountSessionList>;

export const accountSessionPath = z.object({
  session: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid id"),
});
