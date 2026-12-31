import { z } from "zod";

/**
 * What a program needs to ask for work safely: to send a request again without starting anything twice, and to
 * ask what a request would do without anything being done.
 */

/** How long a panel remembers what was asked for under a key. */
export const REQUEST_KEY_DAYS = 90;

export const requestKey = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/, "Use up to 128 letters, digits and . _ : / -");

export const asRequested = {
  /**
   * What tells this request from any other of the project. Sent again with the same key, it starts nothing more
   * and is answered with what the first one became. The key of a request that was refused is free again.
   */
  requestKey: requestKey.optional(),
  /** Answers with what the request would do, after the same checks, and does nothing. */
  dryRun: z.boolean().optional(),
};

/** Why a request would be refused as things stand. */
export const dryRunReason = z.object({ code: z.string(), message: z.string() });
export type DryRunReason = z.infer<typeof dryRunReason>;

/**
 * The answer to a request with `dryRun`. One that would never be let through is refused just as it is without:
 * only what time or somebody can change is told as a reason.
 */
export const dryRunAnswer = z.object({
  dryRun: z.literal(true),
  /** Whether it would be accepted now. */
  wouldRun: z.boolean(),
  /** What it would do, in order. Empty when a reason keeps the panel from telling. */
  steps: z.array(z.string()),
  /** Everything found in its way. Its last checks are made when its turn comes, and are not in here. */
  reasons: z.array(dryRunReason),
});
export type DryRunAnswer = z.infer<typeof dryRunAnswer>;

/** With what a request became, when it had a key: whether it had been made before. */
export const asRepeated = { repeated: z.boolean().optional() };
