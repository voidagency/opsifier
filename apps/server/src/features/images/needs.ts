import { DOCKER_HUB } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { AppError } from "../../core/errors";
import type { WorkContext } from "../nodes/work";
import { builderOf } from "./builder";
import { assertCodeRoom } from "./code";
import { type RegistryAccount, RegistryError } from "./oci/client";
import { registrySession } from "./oci/reach";
import { failure } from "./problems";
import type { BuildOrder, CheckOrder, PreparedBuilder } from "./wire";

/**
 * What a server needs to build anything at all: room on its disk, a way to the registries and its builder. It is looked at before a build, when one ends in a way that may come from the server, and
 * again for as long as something is missing.
 */

const CUT_OFF =
  /dial tcp|i\/o timeout|no such host|connection (?:refused|reset|timed out)|network is unreachable|tls handshake timeout|failed to do request|could not resolve host|temporary failure in name resolution|EAI_AGAIN|ENOTFOUND/i;

const cutOff = (host: string): AppError =>
  failure("server_cut_off", `This server can't reach ${host}.`, { host });

/** What npm, Composer, curl, pip, apt or apk print when the network lets them down in the middle of a step. */
const LOST_NETWORK =
  /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|ERR_SOCKET_TIMEOUT|ECONNRESET|EAI_AGAIN|ENETUNREACH)\b|\bcurl error (?:6|7|28|35|52|56)\b|temporary failure (?:in name resolution|resolving)|could not resolve host|connection reset by peer|(?:connection|operation|read) timed out|tls handshake timeout|socket disconnected before secure tls|temporary error \(try again later\)/i;

/** How the end of a step that failed is told, with the whole of its command. */
const STEP_ENDED = /did not complete successfully/;

/**
 * Whether the network failed a build, going by its last lines: the way to a registry, or something that the step
 * that failed was fetching. Only what that step printed counts: not what others did, such as the results of a
 * test, nor its command, which comes back with the error and with the lines of the Dockerfile around it.
 */
export function lostNetwork(tail: readonly string[]): boolean {
  if (tail.some((line) => line.startsWith("ERROR: ") && !STEP_ENDED.test(line) && CUT_OFF.test(line))) {
    return true;
  }
  const number = tail
    .map((line) => /^#(\d+) ERROR: /.exec(line)?.[1])
    .findLast((found) => found !== undefined);
  // What a step prints comes after the seconds it had been running for, then again at the end, between two rules.
  const printed = number === undefined ? null : new RegExp(`^#${number} \\d+\\.\\d* `);
  const title = tail.findLastIndex((line) => /^\s*> \[/.test(line));
  const end = tail.findIndex((line, at) => at > title && line === "------");
  return tail.some(
    (line, at) =>
      (printed?.test(line) || (title !== -1 && at > title && (end === -1 || at < end))) &&
      LOST_NETWORK.test(line),
  );
}

/** One that refuses an account does answer: that is a matter for the panel, which signs in there too. */
async function assertAnswer(
  deps: AppDeps,
  registries: readonly RegistryAccount[],
  signal: AbortSignal,
): Promise<void> {
  for (const account of registries) {
    try {
      await registrySession(deps, account, signal).signIn();
    } catch (error) {
      if (!(error instanceof RegistryError)) {
        throw error;
      }
      if (error.kind === "silent") {
        throw cutOff(account.address);
      }
    }
  }
}

/**
 * The registries a server has to reach for its builds: those it is given, and Docker Hub, unless a mirror may
 * answer in its place.
 */
export const withDockerHub = (
  registries: readonly RegistryAccount[],
  mirror: string | null,
): RegistryAccount[] =>
  mirror !== null || registries.some(({ address }) => address === DOCKER_HUB)
    ? [...registries]
    : [...registries, { address: DOCKER_HUB }];

/** Throws the first thing this server lacks. Its builder is started when all it lacks is that. */
export async function checkServer(
  deps: AppDeps,
  { builder, platform, accounts, registries }: CheckOrder,
  ctx: WorkContext,
): Promise<PreparedBuilder> {
  const local = builderOf(deps);
  await local.assertRoom(ctx);
  await assertCodeRoom(deps, ctx.signal);
  await assertAnswer(deps, registries, ctx.signal);
  return local.ensure(builder, platform, accounts, ctx);
}

/** The host this server can't reach, when that is what a build has just run into. Null when it is something else. */
export async function lackBehind(
  deps: AppDeps,
  { accounts, targets, builder: { mirror } }: Pick<BuildOrder, "accounts" | "targets" | "builder">,
  tail: readonly string[],
  signal: AbortSignal,
): Promise<AppError | null> {
  if (!CUT_OFF.test(tail.join("\n"))) {
    return null;
  }
  // A build does without its mirror, unless that is also where its image goes.
  const needed = accounts.filter(
    ({ address }) => address !== mirror || targets.some((target) => target.address === address),
  );
  try {
    await assertAnswer(deps, withDockerHub(needed, mirror), signal);
    return null;
  } catch (error) {
    if (error instanceof AppError) {
      return error;
    }
    throw error;
  }
}
