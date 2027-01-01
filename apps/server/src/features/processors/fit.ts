import type { AppDeps } from "../../core/context";
import type { DeployedImage } from "../../core/db/schema";
import { OtherProcessorError, pullPatiently, type RegistryAuth } from "../../core/docker";
import { logPullProgress } from "../services/pull-progress";
import { emulatorsOf, type Told } from "./emulators";
import { otherThan, type Processor, platformOf, processorName, processorOf } from "./kinds";
import { imageMadeFor } from "./program";

/**
 * Fetches an image as it is made for this server's processor. One that is only made for another is fetched as
 * it is: {@link fitImage} then sees to it that it runs.
 */
export async function fetchImage(
  deps: AppDeps,
  ref: string,
  registryAuth: RegistryAuth | undefined,
  ctx: Told & { signal: AbortSignal },
): Promise<void> {
  const options = { registryAuth, signal: ctx.signal, onProgress: logPullProgress(ctx) };
  const pull = (more: { platform?: string } = {}) =>
    pullPatiently(deps.docker, ref, { ...options, ...more }, ctx.log);
  try {
    await pull();
  } catch (error) {
    if (!(error instanceof OtherProcessorError)) {
      throw error;
    }
    const own = await emulatorsOf(deps).own();
    const other = otherThan(own);
    ctx.log(
      `${ref} is not made for ${processorName(own)} processors, which this server has. Looking for the one made for ${processorName(other)}`,
    );
    await pull({ platform: platformOf(other) }).catch((second: unknown) => {
      ctx.signal.throwIfAborted();
      // Made for neither: what was said first is what there is to say.
      throw second instanceof OtherProcessorError ? error : second;
    });
  }
}

/**
 * Sees to it that this server can run an image it holds, before anything is replaced by it. Most are made for
 * its processor, and need nothing. One whose program is made for another gets an emulator. Answers the
 * processor it is made for when that isn't this server's own.
 */
export async function fitImage(
  deps: AppDeps,
  ref: string,
  ctx: Told & { signal: AbortSignal },
): Promise<Processor | null> {
  const emulators = emulatorsOf(deps);
  const [madeFor, own] = await Promise.all([imageMadeFor(deps, ref, ctx.signal), emulators.own()]);
  if (madeFor === null || madeFor === "other" || madeFor === own) {
    // Neither of the two kinds: some servers run it as it is, and Docker says so when this one doesn't.
    return null;
  }
  ctx.log(
    `This image is made for ${processorName(madeFor)} processors, and this server has an ${processorName(own)} one`,
  );
  try {
    await emulators.prepare(madeFor, ctx);
  } catch (error) {
    ctx.signal.throwIfAborted();
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `The program in this image is made for ${processorName(madeFor)} processors, and can't run here. ${reason}. Nothing was replaced. Use an image made for ${processorName(own)}, or deploy the service from its code.`,
      { cause: error },
    );
  }
  ctx.log(
    `It runs here through an emulator, more slowly. One made for ${processorName(own)}, or built here from its code, runs without one`,
  );
  return madeFor;
}

/** The same for what a service was deployed with, before it starts again: the server may have lost the emulator. */
export async function fitAgain(deps: AppDeps, deployed: DeployedImage | null, ctx: Told): Promise<void> {
  const madeFor = processorOf(deployed?.madeFor);
  if (madeFor !== null) {
    await emulatorsOf(deps).prepare(madeFor, ctx);
  }
}
