import { z } from "zod";

/**
 * What an API key is refused because only a person may do it, it can ask a person for: one exact call, or a
 * few that go together. They read what it would change in plain words and approve it, and the panel makes
 * that call, once, as them. Only what the panel can put into plain words can be asked for, and never what
 * gives access to anything: accounts, keys, passwords, certificates or credentials.
 */

/** How long a request waits for an answer. */
export const APPROVAL_HOURS = 24;
/** How many calls one request may ask for: what one person can read at once. */
export const MAX_APPROVAL_CALLS = 10;
/** How many requests of one account may wait at a time. */
export const MAX_WAITING_APPROVALS = 10;
/** Where people answer them. The id of one follows. */
export const APPROVALS_PAGE_PATH = "/approvals";

/** What a call would change, each with a sentence of its own. */
export const approvalActions = [
  "exemption_path",
  "exemption_ip",
  "exemption_method",
  "exemption_removed",
  "proxy_restart",
  "visitors_direct",
  "visitors_panel",
  "site_direct",
  "site_panel",
  "outside_delivery",
  "outside_return",
] as const;
export const approvalAction = z.enum(approvalActions);
export type ApprovalAction = z.infer<typeof approvalAction>;

/** `waiting` for an answer, `running` once approved, then `done`, or `failed` at one of its calls. */
export const approvalStatus = z.enum([
  "waiting",
  "running",
  "done",
  "failed",
  "refused",
  "withdrawn",
  "expired",
]);
export type ApprovalStatus = z.infer<typeof approvalStatus>;

/** Written the one way it can be: what is read here is what the panel then calls. */
const CALL_PATH = /^\/api\/v1(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)+$/;

export const approvalCallRequest = z.strictObject({
  method: z.enum(["POST", "PUT", "PATCH", "DELETE"]),
  path: z
    .string()
    .max(512, "This is too long")
    .regex(CALL_PATH, "Must be the path of a call, such as /api/v1/server/proxy/restart"),
  /** As the call itself takes it. */
  body: z.unknown().optional(),
});
export type ApprovalCallRequest = z.infer<typeof approvalCallRequest>;

/** POST /api/v1/approvals */
export const askApprovalRequest = z.strictObject({
  /** Shown to the person as what the program says, next to what the panel says. */
  reason: z.string().trim().min(3, "Say why, in a few words").max(500, "Must be at most 500 characters"),
  /** Made in this order. The first that fails ends it. */
  calls: z
    .array(approvalCallRequest)
    .min(1, "Name what to ask for")
    .max(MAX_APPROVAL_CALLS, `At most ${MAX_APPROVAL_CALLS} at a time`),
});
export type AskApprovalRequest = z.input<typeof askApprovalRequest>;

export const approvalWhat = z.object({
  action: approvalAction,
  /** The same in one English sentence, for a terminal or a message. */
  title: z.string(),
  /** The node it happens on. Null for the panel's own server. */
  server: z.string().nullable(),
  project: z.string().nullable(),
  service: z.string().nullable(),
  /** What the sentence needs, by name: the path, the address. */
  values: z.record(z.string(), z.string()),
  /** The addresses of the sites it is about, when the panel knows them. */
  addresses: z.array(z.string()),
});
export type ApprovalWhat = z.infer<typeof approvalWhat>;

export const approvalOutcome = z.object({
  /**
   * The HTTP status the call was answered with. 204 too when somebody had made that change in the meantime,
   * and 0 when the panel stopped before it had an answer.
   */
  status: z.number().int(),
  /** The answer itself: what the call returned, or its error. */
  answer: z.unknown(),
});
export type ApprovalOutcome = z.infer<typeof approvalOutcome>;

export const approvalCall = z.object({
  method: z.string(),
  path: z.string(),
  body: z.unknown(),
  what: approvalWhat,
  /** Null until it is made, which those after one that failed never are. */
  outcome: approvalOutcome.nullable(),
});
export type ApprovalCall = z.infer<typeof approvalCall>;

/** The same calls, asked for by the same account and refused: whoever is asked now should know. */
export const earlierRefusal = z.object({
  by: z.string(),
  at: z.iso.datetime(),
  comment: z.string().nullable(),
});
export type EarlierRefusal = z.infer<typeof earlierRefusal>;

export const approval = z.object({
  id: z.string(),
  status: approvalStatus,
  reason: z.string(),
  calls: z.array(approvalCall),
  /** Stands for what the calls say. Whoever approves them sends it back: what they read is what is made. */
  revision: z.string(),
  /** The last time the same was refused. */
  refusedBefore: earlierRefusal.nullable(),
  /** The account that asks. */
  askedBy: z.string(),
  /** The name of the API key it was asked with. Null for a session. */
  apiKey: z.string().nullable(),
  /** Where it was asked from, when known. */
  address: z.string().nullable(),
  askedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  /** Who approved or refused it. */
  answeredBy: z.string().nullable(),
  answeredAt: z.iso.datetime().nullable(),
  /** What the person who refused it had to say. */
  comment: z.string().nullable(),
  /** Where to answer it, from the panel's address. */
  page: z.string(),
  /** Whether the caller can approve or refuse it now. */
  canAnswer: z.boolean(),
});
export type Approval = z.infer<typeof approval>;

export const approvalListQuery = z.object({
  /** Only those that wait for an answer. */
  waiting: z.enum(["true", "false"]).optional(),
});

/** GET /api/v1/approvals: those the caller asked for or could answer, the newest first. */
export const approvalList = z.object({
  approvals: z.array(approval),
  /** How many the caller could answer now. */
  waiting: z.number().int().min(0),
});
export type ApprovalList = z.infer<typeof approvalList>;

export const approvalPath = z.object({
  approval: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid id"),
});

/** POST /api/v1/approvals/{approval}/approve */
export const approveApprovalRequest = z.strictObject({
  /** The `revision` of the request as it was read. */
  revision: z.string().min(1).max(64),
});
export type ApproveApprovalRequest = z.infer<typeof approveApprovalRequest>;

/** POST /api/v1/approvals/{approval}/refuse */
export const refuseApprovalRequest = z.strictObject({
  /** For whoever asked: what to do instead, say. */
  comment: z.string().trim().max(300, "Must be at most 300 characters").optional(),
});
export type RefuseApprovalRequest = z.infer<typeof refuseApprovalRequest>;
