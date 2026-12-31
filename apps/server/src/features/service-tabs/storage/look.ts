import { setTimeout as sleep } from "node:timers/promises";
import type { UnkeptFiles } from "@opsifier/contract";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import type { SwarmServiceSpec } from "../../../core/docker";
import { humanSize } from "../../backups/run";
import { containersOf } from "../../services/last-words";
import { requireService, type ServiceTarget } from "../../services/service";
import {
  followLinks,
  isThrowaway,
  isWithin,
  keepsItsOwnFiles,
  type Unkept,
  unkeptIn,
  unmountedDataFolders,
} from "./unkept";

/** Docker goes through every file of the image for it: some seconds, and more of them on a busy disk. */
const TIMEOUT_MS = 60_000;
/** How much longer than the rest of its preparations a deployment waits for it. */
const PATIENCE_MS = 3_000;
/** How long an answer serves whoever asks again: it takes a while, and says nearly the same a minute later. */
const FRESH_MS = 5 * 60_000;
/** Folders named in a deployment's log. The Storage tab has the others. */
const FOLDERS_TOLD = 3;
/** Files and folders to find one's way among. A service that writes more has some in every folder that counts. */
const MAX_PATHS = 200_000;

/** What a container had written when it was looked at. */
interface Look extends Unkept {
  container: string;
  at: number;
  /** Folders its image keeps apart for its data, with a volume of their own that goes with the container. */
  nameless: string[];
}

export const mountsOf = (spec: SwarmServiceSpec) => spec.TaskTemplate.ContainerSpec.Mounts ?? [];

/** The containers of a service that run, the newest first. */
export const runningContainers = (deps: Pick<AppDeps, "docker">, target: ServiceTarget): Promise<string[]> =>
  containersOf(deps, target, ({ state, desiredState }) => state === "running" && desiredState === "running");

/** `kept` are paths that something holds or is about to: what is there needs no telling. */
async function lookAt(
  deps: Pick<AppDeps, "docker" | "now">,
  container: string,
  { kept, signal }: { kept: readonly string[]; signal: AbortSignal },
): Promise<Look | null> {
  const at = deps.now();
  let paths = 0;
  const wants = (path: string): boolean => {
    if (isThrowaway(path) || kept.some((folder) => isWithin(path, folder))) {
      return false;
    }
    paths += 1;
    return paths <= MAX_PATHS;
  };
  const writes = await deps.docker.containerWrites(container, { signal, wants });
  if (writes === null) {
    return null;
  }
  const found = await unkeptIn(deps, container, { writes, signal });
  return {
    ...found,
    container,
    at,
    nameless: writes.nameless,
    partial: found.partial || paths > MAX_PATHS,
  };
}

/**
 * Looks at what runs while a deployment gets the next version ready. The answer is a way to ask what was found, which
 * waits a little and then does without: nothing depends on it.
 */
export function lookMeanwhile(
  deps: Pick<AppDeps, "docker" | "now">,
  target: ServiceTarget,
  { signal, next }: { signal: AbortSignal; next: SwarmServiceSpec },
): () => Promise<Look | null> {
  const enough = new AbortController();
  const within = AbortSignal.any([signal, enough.signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const look = (async () => {
    const [container] = await runningContainers(deps, target);
    if (container === undefined) {
      return null;
    }
    const mounted = mountsOf(next).map(({ Target }) => Target);
    const kept = await Promise.all(mounted.map(followLinks(deps, container, within)));
    return await lookAt(deps, container, { kept, signal: within });
  })().catch(() => null);
  return async () => {
    const patience = sleep(PATIENCE_MS, null, { signal: enough.signal }).catch(() => null);
    const found = await Promise.race([look, patience]);
    enough.abort();
    return found;
  };
}

/** Says in the log of a deployment what goes with the version it replaces, and what the next one won't keep. */
export async function tellUnkept(
  deps: Pick<AppDeps, "docker">,
  ctx: Pick<ActionContext, "log">,
  look: Look | null,
  next: SwarmServiceSpec,
): Promise<void> {
  if (look !== null && look.folders.length > 0) {
    const told = look.folders
      .slice(0, FOLDERS_TOLD)
      .map(
        ({ path, files, bytes }) => `${path} (${files} file${files === 1 ? "" : "s"}, ${humanSize(bytes)})`,
      );
    const more = look.folders.length - told.length + look.others;
    ctx.log(
      `The version that runs wrote files where nothing is mounted, and the next one starts without them: ${told.join(", ")}${more === 0 ? "" : `, and ${more} more folder${more === 1 ? "" : "s"}`}. They stay in the container ${look.container.slice(0, 12)} until the server is next cleaned up, or some deployments from now.`,
    );
    const withImage = look.folders.slice(0, FOLDERS_TOLD).filter(({ inImage }) => inImage);
    ctx.log(
      `To keep such files, put their folder on a volume. When a deployment adds one, it starts with what the service has there.${withImage.length === 0 ? "" : ` The image has files of its own in ${withImage.map(({ path }) => path).join(", ")}: a volume there keeps those as they are now, whatever version comes next, so don't put the folder of the service's code on one.`}`,
    );
  }
  const image = await deps.docker.inspectImage(next.TaskTemplate.ContainerSpec.Image).catch(() => null);
  const mounted = mountsOf(next).map(({ Target }) => Target);
  const bare: string[] = [];
  for (const folder of unmountedDataFolders(image?.dataFolders ?? [], mounted)) {
    const above = mounted.find((mount) => isWithin(folder, mount));
    if (above === undefined) {
      bare.push(folder);
      continue;
    }
    ctx.log(
      `The image keeps its data in ${folder}, and what is mounted at ${above} doesn't hold it: each container gets an empty folder of its own there. Mount the volume at ${folder} instead`,
    );
  }
  if (bare.length > 0) {
    ctx.log(
      `The image keeps its data in ${bare.join(", ")}, where nothing is mounted: it starts empty each time the service is deployed, restarted or stopped`,
    );
  }
}

type SharedLooks = Map<string, { container: string; from: number; look: Promise<Look | null> }>;
/** The last look at each service, by the Docker it runs in. */
const looks = new WeakMap<AppDeps["docker"], SharedLooks>();

/** Two people who open the same page need only one. */
function sharedLook(deps: Pick<AppDeps, "docker" | "now">, key: string, container: string) {
  const known: SharedLooks = looks.get(deps.docker) ?? new Map();
  looks.set(deps.docker, known);
  for (const [name, { from }] of known) {
    if (deps.now() - from > FRESH_MS) {
      known.delete(name);
    }
  }
  const last = known.get(key);
  if (last?.container === container) {
    return last.look;
  }
  const look = lookAt(deps, container, { kept: [], signal: AbortSignal.timeout(TIMEOUT_MS) });
  known.set(key, { container, from: deps.now(), look });
  look.catch(() => known.delete(key));
  return look;
}

export async function getUnkept(deps: AppDeps, target: ServiceTarget): Promise<UnkeptFiles> {
  const record = requireService(deps, target);
  const [container] = keepsItsOwnFiles(record) ? await runningContainers(deps, target) : [];
  const look =
    container === undefined
      ? null
      : await sharedLook(deps, `${target.projectName}/${target.serviceName}`, container);
  if (look === null) {
    return { lookedAt: null, folders: [], others: 0, partial: false, dataFolders: [] };
  }
  // Whoever has just added a volume there has done what there is to do.
  const mounted = requireService(deps, target).spec.mounts.map(({ mountPath }) => mountPath);
  const follow = followLinks(deps, look.container, AbortSignal.timeout(TIMEOUT_MS));
  const kept = await Promise.all(mounted.map(follow));
  return {
    lookedAt: new Date(look.at).toISOString(),
    folders: look.folders.filter(({ path }) => !kept.some((mount) => isWithin(path, mount))),
    others: look.others,
    partial: look.partial,
    dataFolders: unmountedDataFolders(look.nameless, mounted),
  };
}
