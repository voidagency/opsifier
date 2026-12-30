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
