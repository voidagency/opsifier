import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { pullPatiently } from "../../core/docker";
import { refusalOf, rightTo, sharedIdentity } from "../registry/projects/right";
import { isOnServer, isSameImage } from "../services/already-here";
import { logPullProgress } from "../services/pull-progress";
import type { ServiceTarget } from "../services/service";
import { composeProject } from "./names";
import type { OverrideChild } from "./override";

type Deps = Pick<AppDeps, "db" | "docker" | "secrets">;

/** An image the server lacks, and which build of it when the file asks for one. */
interface Wanted {
  image: string;
  platform?: string | undefined;
}

/**
 * Finds the images of a stack the panel sees to itself, because Compose can't: it runs without a password,
 * and must not be told one. Those are in a registry of this panel, which lets the project in, and Compose
 * then runs what is on the server. So it does with an image written with its digest that this very stack ran
 * before, whose registry need not answer for it again. `pulls` are those the server still lacks.
 */
export async function settleImages(
  deps: Deps,
  target: ServiceTarget,
  children: readonly OverrideChild[],
): Promise<{ children: OverrideChild[]; pulls: Wanted[] }> {
  const ran = (await deps.docker.listComposeContainers(composeProject(target))).map(({ image }) => image);
  const pulls = new Map<string, Wanted>();
  const settled: OverrideChild[] = [];
  for (const child of children) {
    const { image = null, platform, pullAlways } = child;
    if (pullAlways !== true || image === null) {
      settled.push(child);
      continue;
    }
    const { kind } = rightTo(deps, target.projectName, image);
    // Having it here is no right to it: another project may have pulled it with a password of its own.
    const mayKeep = kind === "open" || (kind === "none" && ran.some((one) => isSameImage(one, image)));
    const isKept = mayKeep && (await isOnServer(deps, image, platform));
    if (!isKept && kind !== "none") {
      pulls.set(`${image} ${platform ?? ""}`, { image, platform });
    }
    settled.push(isKept || kind === "open" ? { ...child, isHere: true } : child);
  }
  return { children: settled, pulls: [...pulls.values()] };
}

/**
 * Pulls an image a stack needs as its project, which is as anybody for one of no registry of this panel. When
 * the registry says no because the image is not open to the project, that is what is said.
 */
export async function pullForStack(
  deps: Deps,
  target: ServiceTarget,
  { image, platform }: Wanted,
  ctx: Pick<ActionContext, "log" | "signal">,
): Promise<void> {
  try {
    const options = {
      registryAuth: sharedIdentity(deps, target.projectName, image),
      platform,
      signal: ctx.signal,
      onProgress: logPullProgress(ctx),
    };
    await pullPatiently(deps.docker, image, options, ctx.log);
  } catch (error) {
    ctx.signal.throwIfAborted();
    const refusal = refusalOf(deps, target.projectName, image);
    if (refusal === null) {
      throw error;
    }
    ctx.log(error instanceof Error ? error.message : String(error));
    throw refusal;
  }
}
