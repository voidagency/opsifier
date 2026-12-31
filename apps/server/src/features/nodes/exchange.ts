import type { IncomingMessage } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { Context } from "hono";
import type { AppDeps, AppEnv } from "../../core/context";
import { AppError, conflict } from "../../core/errors";
import { LinkError, readText } from "./client";
import { newestSeqOf, toResponse } from "./forward";
import { type RemoteNode, unreachable } from "./remote";
import type { NodeRow } from "./repo";

/** How long whoever changed something waits for the lists of this panel to show it. */
const REFRESH_WAIT_MS = 1500;
/** The longest answer that names its node is an Action with its log, of which a server gives up to 2 MiB. */
const NAMED = { maxBytes: 16 * 1024 * 1024, timeoutMs: 60_000 };

export const isSafe = (method: string): boolean => method === "GET" || method === "HEAD";

export const succeeded = (answer: IncomingMessage): boolean =>
  answer.statusCode !== undefined && answer.statusCode >= 200 && answer.statusCode < 300;

/** Whether it runs another version than this panel, as far as it ever said. */
export const isOfAnotherVersion = (
  deps: Pick<AppDeps, "config">,
  node: NodeRow,
): node is NodeRow & { version: string } => node.version !== null && node.version !== deps.config.version;

/**
 * A panel updates itself before its nodes. Until a node has followed, what it is asked to change could
 * mean something else to it, so only what it runs already is started, stopped and deployed.
 */
export function assertSameVersion(deps: Pick<AppDeps, "config">, node: NodeRow): void {
  if (isOfAnotherVersion(deps, node)) {
    throw conflict(
      "node_outdated",
      `${node.name} runs version ${node.version}, and this panel ${deps.config.version}. Update the node to make changes there. Its services can still be started, stopped and deployed.`,
      undefined,
      { node: node.name, version: node.version, panel: deps.config.version },
    );
  }
}

/** Makes sure a node decides by what this panel decided up to now, and not by what it was told before. */
export async function bringUpToDate(deps: AppDeps, node: NodeRow, remote: RemoteNode): Promise<void> {
  try {
    await remote.sync();
  } catch (error) {
    if (error instanceof LinkError) {
      throw unreachable(node.name);
    }
    deps.logger.error({ err: error, node: node.id }, "A node did not take in what this panel decided");
    throw new AppError(
      503,
      "node_out_of_step",
      `${node.name} could not take in what this panel decided last, so it was asked nothing.`,
      undefined,
      undefined,
      { node: node.name },
    );
  }
}

/**
 * Waits until this panel has heard what came of a change, so that whoever made it sees it wherever they
 * look next. `whole` waits for the node's list however long it takes: a name came or went with it.
 */
export async function settle(
  remote: RemoteNode,
  answer: IncomingMessage,
  options: { whole?: boolean } = {},
): Promise<void> {
  const seq = newestSeqOf(answer);
  if (seq !== null) {
    await remote.heard(seq);
  }
  const refreshed = remote.refresh().catch(() => {});
  await (options.whole === true
    ? refreshed
    : Promise.race([refreshed, sleep(REFRESH_WAIT_MS, undefined, { ref: false })]));
}

/** Puts the name of a node where an answer says which server it is about. */
export type Place = (value: Record<string, unknown>, node: string) => void;

const onItself: Place = (value, node) => {
  value.node = node;
};

/** The answer about a service or an Action of a node, saying where it is: the node doesn't know its name. */
export async function named(
  c: Context<AppEnv>,
  answer: IncomingMessage,
  node: string,
  place: Place = onItself,
): Promise<Response> {
  const isJson = (answer.headers["content-type"] ?? "").includes("application/json");
  if (c.req.method === "HEAD" || !isJson || !succeeded(answer)) {
    return toResponse(c, answer);
  }
  const text = await readText(answer, NAMED);
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return toResponse(c, answer, text);
  }
  place(value as Record<string, unknown>, node);
  return toResponse(c, answer, JSON.stringify(value));
}
