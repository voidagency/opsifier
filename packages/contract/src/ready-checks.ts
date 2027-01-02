import { z } from "zod";

/**
 * The checks that are ready to use: each looks at one thing that many sites have to get right, in a real browser, and
 * says what holds and what doesn't, a point at a time.
 */
export const readyChecks = ["first-visit", "sign-in", "content-policy"] as const;
export const readyCheck = z.enum(readyChecks);
export type ReadyCheck = z.infer<typeof readyCheck>;

/** What each of them looks at, in the order it is read. */
export const readyPointsOf = {
  "first-visit": [
    /** Only said when a page did not open: nothing is known of it. */
    "pages-open",
    "nothing-kept-before",
    "nothing-sent-before",
    "no-tool-before",
    "no-other-site-before",
    "asked",
    "can-refuse",
    "nothing-kept-refused",
    "nothing-sent-refused",
    "refusal-remembered",
    "measures-accepted",
  ],
  "sign-in": ["closed-to-visitors", "needs-a-code", "refuses-a-wrong-code", "opens-with-the-code"],
  "content-policy": ["has-a-policy", "nothing-refused", "refuses-a-slipped-script"],
} as const satisfies Record<ReadyCheck, readonly string[]>;

const pointCodes = [
  ...readyPointsOf["first-visit"],
  ...readyPointsOf["sign-in"],
  ...readyPointsOf["content-policy"],
] as const;
export const readyPointCode = z.enum(pointCodes);
export type ReadyPointCode = z.infer<typeof readyPointCode>;

/**
 * `warned` holds, and is worth a look. `skipped` is what doesn't apply to the site. `undone` is what could not be
 * seen: it is never taken for good, and the run fails.
 */
export const readyOutcomes = ["passed", "warned", "failed", "skipped", "undone"] as const;
export const readyOutcome = z.enum(readyOutcomes);
export type ReadyOutcome = z.infer<typeof readyOutcome>;

/** Why a point came to what it did, when its name doesn't say it. */
export const readyReasons = [
  "page-failed",
  "out-of-time",
  "not-loaded",
  "without-consent",
  "only-manager",
  "no-banner",
  "no-refusal",
  "asked-again",
  "nothing-after",
  "no-tool",
  "page-open",
  "no-form",
  "password-enough",
  "form-again",
  "no-code-field",
  "refused-as-told",
  "wrong-code-enough",
  "no-key",
  "still-closed",
  "no-policy",
  "only-reported",
  "policy-tried",
  "policy-enforced",
  "would-be-refused",
  "inline-allowed",
] as const;
export const readyReason = z.enum(readyReasons);
export type ReadyReason = z.infer<typeof readyReason>;

export const readyPoint = z.object({
  code: readyPointCode,
  outcome: readyOutcome,
  reason: readyReason.nullable(),
  /** The page it is about. Null for what is true of the whole visit. */
  page: z.string().nullable(),
  /** What was seen: where something was sent, the name of a cookie, what was refused. */
  seen: z.array(z.string()),
  /** How many more things were seen than are kept. */
  more: z.number().int().nonnegative(),
});
export type ReadyPoint = z.infer<typeof readyPoint>;

const words = (max = 200) => z.string().trim().min(1, "Required").max(max, "This is too long");

/** The words on a button, or the way a style sheet would name it, such as `#accept`. */
const button = words();

/** What a first visit looks at, past the pages it opens. */
export const firstVisitOptions = {
  /** The button that accepts, and the one that refuses, when the panel doesn't find them by itself. */
  accept: button.optional(),
  refuse: button.optional(),
  /** What may run before a choice: a tool by its name, a site by its host, or a cookie by its name. */
  allow: z.array(words(120)).max(30, "At most 30").optional(),
};

const otpKey = z
  .string()
  .trim()
  .min(8, "This is too short")
  .max(1000, "This is too long")
  .refine(
    (value) => /^otpauth:\/\//i.test(value) || /^[A-Za-z2-7\s=-]+$/.test(value),
    "This is not the key of an authenticator: it has letters from A to Z and digits from 2 to 7",
  );

/** What signing in takes, past its two addresses. It is used for one run, and never kept nor written in a log. */
export const signInOptions = {
  user: words(300),
  password: z.string().min(1, "Required").max(1000, "This is too long"),
  /** The key that an authenticator app was given for this account. Without it, no code is typed. */
  secret: otpKey.optional(),
  /** Words that the page only shows to somebody signed in, such as Log out. */
  shows: words().optional(),
  /** What the site says to an account that has no second step yet, when it has to refuse it. */
  refusal: words().optional(),
  /** How a style sheet would name the fields of the page, when the panel doesn't find them by itself. */
  fields: z
    .strictObject({
      user: words().optional(),
      password: words().optional(),
      code: words().optional(),
      submit: words().optional(),
    })
    .optional(),
};

/** What a content policy is looked at with. */
export const contentPolicyOptions = {
  /** A policy to hold the site to in this browser, in place of its own. Nothing changes on the site. */
  policy: z
    .string()
    .trim()
    .min(1, "Required")
    .max(16_000, "This is too long")
    .refine((value) => !/[\r\n]/.test(value), "Only one line")
    .optional(),
  /** Holds the site, in this browser, to the policy that it only reports on. */
  enforce: z.boolean().optional(),
  /** Leaves the cookies unaccepted. They are accepted otherwise, so that all that the site uses is there. */
  keepUnaccepted: z.boolean().optional(),
  accept: button.optional(),
};
