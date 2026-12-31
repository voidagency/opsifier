import type { DryRunAnswer, DryRunReason } from "@opsifier/contract";
import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../../core/context";
import { AppError } from "../../core/errors";
import { isAway } from "../nodes/work";
import { partsOf, pipelineAct } from "../pipeline/calls";
import { answerWith, bodyOf, isDryRun } from "./body";

/** Looks at one thing in the way of a request. */
export type Check = (look: () => void) => void;

/** For a request that is meant: the first thing found in its way refuses it. */
export const forReal: Check = (look) => look();

/**
 * What time or somebody can change: that is what 409 says everywhere in the panel, and a server that is away comes
 * back. Anything else refuses a request that is only tried out just as it refuses the others.
 */
export const isForNow = (error: unknown): error is AppError =>
  error instanceof AppError && (error.status === 409 || isAway(error));

export const reasonOf = ({ code, message }: AppError): DryRunReason => ({ code, message });

export const dryRunOf = (steps: string[], reasons: DryRunReason[]): DryRunAnswer => ({
  dryRun: true,
  wouldRun: reasons.length === 0,
  steps,
  reasons,
});

/**
 * Does all of a request but the last thing, which would start it. `work` is the very code that is run for real:
 * it looks at everything in the way through `check`, and gives what would be done.
 */
export async function tryOut(work: (check: Check) => Promise<string[]>): Promise<DryRunAnswer> {
  const reasons: DryRunReason[] = [];
  const note = (error: unknown): void => {
    if (!isForNow(error)) {
      throw error;
    }
    reasons.push(reasonOf(error));
  };
  let steps: string[] = [];
  try {
    steps = await work((look) => {
      try {
        look();
      } catch (error) {
        note(error);
      }
    });
  } catch (error) {
    // Without what this found missing, nobody can tell what would be done.
    note(error);
  }
  return dryRunOf(steps, reasons);
}

/**
 * Stands before everything that could be in the way of a request before its route is reached, such as a project on
 * its way to another server, or a server that is away. It is what one that is only tried out is answered with.
 */
export function answerTrials(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    const parts = partsOf(c.req.path);
    if (
      !c.res.ok &&
      isForNow(c.error) &&
      parts !== null &&
      pipelineAct(c.req.method, parts) !== null &&
      isDryRun(await bodyOf(c))
    ) {
      answerWith(c, dryRunOf([], [reasonOf(c.error)]), 200);
    }
  };
}
