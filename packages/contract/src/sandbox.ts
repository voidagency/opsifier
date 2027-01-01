import { z } from "zod";
import { projectName } from "./common";
import { requestKey } from "./requests";
import { serviceStatus } from "./services";

/**
 * A sandbox: a copy of a project, made for a program to try something in, which goes by itself. Its network is
 * closed, and nothing of it is left once it has gone. An administrator says which projects may be copied that way,
 * and gives the program a key that does this and nothing else. All of it starts turned off.
 */

/** What one panel holds at once at most, whatever its settings say. */
export const MAX_SANDBOXES = 20;
/** The longest any of them lasts: three days. */
export const MAX_SANDBOX_HOURS = 72;

const hours = z
  .int("Must be a whole number of hours")
  .min(1, "At least one hour")
  .max(MAX_SANDBOX_HOURS, `At most ${MAX_SANDBOX_HOURS} hours`);

export const sandboxRules = z.strictObject({
  /** Off, none is made, whoever asks. Those there are go at their time. */
  on: z.boolean(),
  /** How many there are at once at most, for everybody together. */
  limit: z.int().min(1, "At least one").max(MAX_SANDBOXES, `At most ${MAX_SANDBOXES}`),
  /** How long one lasts when whoever asks for it doesn't say. */
  defaultHours: hours,
  /** The longest that can be asked for. */
  maxHours: hours,
});
export type SandboxRules = z.infer<typeof sandboxRules>;

export const defaultSandboxRules: SandboxRules = { on: false, limit: 3, defaultHours: 4, maxHours: 24 };

/** PUT /api/v1/sandboxes/settings: what changes, and the rest stays. */
export const saveSandboxRulesRequest = sandboxRules
  .partial()
  .refine((rules) => Object.values(rules).some((value) => value !== undefined), "Say what changes");
export type SaveSandboxRulesRequest = z.input<typeof saveSandboxRulesRequest>;

/** What each service of a sandbox is held to at most. One that has a lower limit in the model keeps it. */
export const sandboxLimits = z.strictObject({
  /** In megabytes. */
  memoryMb: z.int().min(64, "At least 64 MB").max(262_144, "This is too large"),
  /** In cores. */
  cpus: z.number().min(0.1, "At least 0.1").max(256, "This is too large"),
});
export type SandboxLimits = z.infer<typeof sandboxLimits>;

export const defaultSandboxLimits: SandboxLimits = { memoryMb: 2048, cpus: 2 };

/** PUT /api/v1/sandboxes/models/{project} */
export const saveSandboxModelRequest = sandboxLimits.partial();
export type SaveSandboxModelRequest = z.input<typeof saveSandboxModelRequest>;

/** Why a project can't be copied into a sandbox as it is. */
export const sandboxModelProblem = z.enum([
  /** It holds no service. */
  "empty",
  /** Its services are on several servers, which a closed network keeps apart. */
  "several_servers",
  /** One of its services is in production. */
  "production",
  /** It is a sandbox itself. */
  "sandbox",
  /** The volumes of a Compose stack are not copied. */
  "stack",
  /** It holds an image registry, whose images stay where they are. */
  "registry",
  /** One of its services reaches the server it runs on. */
  "reaches_server",
  /** One of its services works in data that is not the project's: the copy would write there too. */
  "outside",
]);
export type SandboxModelProblem = z.infer<typeof sandboxModelProblem>;

/** A project that may be copied into sandboxes. */
export const sandboxModel = z.object({
  project: z.string(),
  ...sandboxLimits.shape,
  /** The server its sandboxes run on, which is its own. Null for the panel's. */
  node: z.string().nullable(),
  /** What keeps it from being copied, as far as the panel can tell without asking that server. */
  problem: sandboxModelProblem.nullable(),
});
export type SandboxModel = z.infer<typeof sandboxModel>;

/**
 * `making` until its data is in and its services run; then `ready`. `failed` when it could not be made: it is
 * removed at once, and says why. `ending` while it is being removed, and `ended` once nothing of it is left.
 */
export const sandboxState = z.enum(["making", "ready", "failed", "ending", "ended"]);
export type SandboxState = z.infer<typeof sandboxState>;

export const sandbox = z.object({
  id: z.string(),
  /** The project it is: what every other call names it by. */
  project: z.string(),
  model: z.string(),
  state: sandboxState,
  /** Why it could not be made, or what its removal waits for. */
  error: z.string().nullable(),
  /** The name of the key that asked for it, or the account of the person who did. */
  madeBy: z.string(),
  createdAt: z.iso.datetime(),
  /** When it goes by itself. */
  expiresAt: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
  /** The Action that made it, for its log. Null once the panel has forgotten it. */
  actionId: z.string().nullable(),
  /** What runs in it. Empty while it is being made, and once it has gone. */
  services: z.array(z.object({ name: z.string(), type: z.string(), status: serviceStatus })),
});
export type Sandbox = z.infer<typeof sandbox>;

/** GET /api/v1/sandboxes: with a key of sandboxes, the models it may copy and the sandboxes it asked for. */
export const sandboxList = z.object({
  rules: sandboxRules,
  /** How many there are now, for everybody together: the next one waits while that is the limit. */
  held: z.int().min(0),
  models: z.array(sandboxModel),
  /** The newest first. One that has gone is listed for a day more. */
  sandboxes: z.array(sandbox),
});
export type SandboxList = z.infer<typeof sandboxList>;

/** POST /api/v1/sandboxes */
export const createSandboxRequest = z.strictObject({
  /** The project to copy, which has to be a model. */
  model: projectName,
  hours: hours.optional(),
  /**
   * What tells this request from any other of the same key. Sent again, it makes nothing more and is answered with
   * the sandbox the first one made, whatever became of it.
   */
  requestKey: requestKey.optional(),
});
export type CreateSandboxRequest = z.input<typeof createSandboxRequest>;

export const sandboxPath = z.object({ sandbox: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid id") });
export const sandboxModelPath = z.object({ project: projectName });
