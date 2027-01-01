import { AsyncLocalStorage } from "node:async_hooks";
import { actionOrigin } from "@opsifier/contract";
import { z } from "zod";

/** Whoever asked for a piece of work: a request, or the panel itself. */
const asker = z.object({
  origin: actionOrigin,
  /** The account behind it, when there is one. */
  actorEmail: z.string().optional(),
  /** What the origin leaves out, such as the name of an API key or the commit a push announced. */
  detail: z.string().optional(),
  /** With a session, but from the command line, where a program can ask as well as the person it is of. */
  commandLine: z.boolean().optional(),
  /** By a program that works in sandboxes only: nothing it began holds anybody else up. */
  sandbox: z.boolean().optional(),
});

/**
 * Where a piece of work came from. A server that does a part of it for another one is sent all of this, and holds
 * back there whatever the other one would.
 */
export const actionSource = asker.extend({
  /**
   * Whoever this work was asked by, when the panel goes on with it by itself later. It says so of what it does then,
   * and does no more than they could ask for.
   */
  onBehalfOf: asker.optional(),
});
export type ActionSource = z.infer<typeof actionSource>;

const ambient = new AsyncLocalStorage<ActionSource>();

/** Every Action `work` creates, however deep in the call stack, says it came from `source`. */
export const runAs = <T>(source: ActionSource, work: () => T): T => ambient.run(source, work);

/** Undefined outside any request or Action: timers, boot, what the panel does on its own. */
export const currentSource = (): ActionSource | undefined => ambient.getStore();
