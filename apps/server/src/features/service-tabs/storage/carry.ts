import { chmod, rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import {
  type ContainerWrites,
  DockerDriverError,
  type ServiceInfo,
  type SwarmServiceSpec,
} from "../../../core/docker";
import { ArchiveCutShortError } from "../../../core/docker/archive-filter";
import { childOf, ifStillThere, namesIn } from "../../../core/paths";
import { freeBytes, humanSize } from "../../backups/run";
import { qualifiedName } from "../../services/compile";
import { databaseFolder } from "../../services/compile/database-folder";
import type { MountVolume } from "../../services/compile/mounts";
import { containersAmong } from "../../services/last-words";
import { requireService, type ServiceTarget } from "../../services/service";
import { getSetting, putSetting } from "../../system/repo";
import { mountsOf } from "./look";
import { reportVolumeAccess, VOLUME_DIRECTORY_MODE } from "./service";
import { filesOf, followLinks, isWithin, ownPaths, unmountedDataFolders } from "./unkept";

type SwarmMount = ReturnType<typeof mountsOf>[number];

/** Room left on the disk, for the panel and what it runs. */
const SPACE_MARGIN_BYTES = 128 * 1024 * 1024;
/** Those who wait for a site don't wait longer than about this. More than it can copy meanwhile isn't held still. */
const QUICK_MS = 20_000;
const HELD_MS = 60_000;
/** Docker says so when it can't tell what a container wrote, with some of its ways to store images. */
const NOT_IMPLEMENTED = 501;
/** For about two minutes: a site that is held still waits for nothing else. */
const RESUME_ATTEMPTS = 30;
/** For about a quarter of one: a panel that starts waits for this. */
const RESUME_ATTEMPTS_AT_START = 8;

export const carryTiming = {
  /** Before letting a container go on is tried again. Twice as long each time, up to 25 times this. */
  resumeAgainMs: 200,
};

/**
 * Files a database engine works in, whichever program has it inside: they are of no use unless all of them are from
 * the same moment. The one Windows leaves beside pictures only looks like it.
 */
const DATABASE_FILE =
  /(?<!\/Thumbs)\.(?:bolt|db3?|dbf|duckdb|ibd|lck|mdb|mdf|s3db|sqlite3?|wal)$|-(?:journal|shm|wal)$|\/(?:LOCK|PG_VERSION|WiredTiger|ibdata1|node\.lock|write\.lock)$/;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The copies whose version has not taken over yet, by the Swarm service. A panel that dies meanwhile leaves a site
 * held still, and files on a volume that would then pass for its own.
 */
const UNDER_WAY_KEY = "volumes_being_filled";
interface UnderWay {
  /** Where they come from. */
  container: string;
  volumes: Array<Pick<MountVolume, "name" | "directory">>;
}

const underWay = (deps: Pick<AppDeps, "db">): Record<string, UnderWay> =>
  (getSetting(deps.db, UNDER_WAY_KEY) ?? {}) as Record<string, UnderWay>;

function noteUnderWay(deps: Pick<AppDeps, "db" | "now">, service: string, copy: UnderWay | null): void {
  const { [service]: _, ...others } = underWay(deps);
  const all = copy === null ? others : { ...others, [service]: copy };
  putSetting(deps.db, UNDER_WAY_KEY, all, new Date(deps.now()));
}

async function emptied(folder: string): Promise<void> {
  const names = (await ifStillThere(namesIn(folder))) ?? [];
  await Promise.all(names.map((name) => rm(childOf(folder, name), { recursive: true, force: true })));
}

/** Answers whether the container still runs. */
async function resume(
  { docker }: Pick<AppDeps, "docker">,
  container: string,
  attempts = RESUME_ATTEMPTS,
): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await docker.resumeContainer(container);
    } catch (error) {
      if (attempt >= attempts) {
        throw error;
      }
      await sleep(Math.min(25, 2 ** (attempt - 1)) * carryTiming.resumeAgainMs);
    }
  }
}

const resumeIfPossible = (deps: Pick<AppDeps, "docker">, container: string): Promise<unknown> =>
  resume(deps, container).catch(() => false);

/**
 * Ends a copy whose version never took over: the service goes on, and its volumes are empty again. What a container
 * that is gone had written is only on them now, whole or not, so it stays there.
 */
async function takeBack(
  deps: Pick<AppDeps, "db" | "docker" | "now">,
  service: string,
  attempts?: number,
): Promise<boolean> {
  const copy = underWay(deps)[service];
  if (copy === undefined) {
    return false;
  }
  if (await resume(deps, copy.container, attempts)) {
    // Docker may have taken the version that has them, with nobody left to hear it.
    const now = await deps.docker.inspectService(service);
    const mounted = new Set(now === null ? [] : mountsOf(now.spec).map(({ Source }) => Source));
    const unused = copy.volumes.filter(({ name }) => !mounted.has(name));
    await Promise.all(unused.map(({ directory }) => emptied(directory)));
  }
  noteUnderWay(deps, service, null);
  return true;
}

/** Runs as the panel starts. */
export async function endAbandonedCopies(
  deps: Pick<AppDeps, "db" | "docker" | "logger" | "now">,
): Promise<void> {
  for (const service of Object.keys(underWay(deps))) {
    try {
      await takeBack(deps, service, RESUME_ATTEMPTS_AT_START);
      deps.logger.info({ service }, "Ended a copy to a new volume that the last run left unfinished");
    } catch (error) {
      deps.logger.warn({ err: error, service }, "Could not end an unfinished copy to a new volume");
    }
  }
}

const amount = ({ files, bytes }: { files: number; bytes: number }): string =>
  `${files} file${files === 1 ? "" : "s"} (${humanSize(bytes)})`;

/** Whether an entry in the archive of a folder is something the service wrote, and not its image. */
function wantsOf(writes: ContainerWrites, from: number) {
  const own = ownPaths(writes);
  // An archive only has the second a file was last written in.
  const since = Math.floor(from / 1000) * 1000;
  return ({ path, modifiedAt }: { path: string; modifiedAt: number }): boolean => {
    if (writes.mounted.some((mount) => isWithin(path, mount))) {
      return false;
    }
    if (own.has(path) || modifiedAt >= since || writes.nameless.some((folder) => isWithin(path, folder))) {
      return true;
    }
    for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
      if (own.get(path.slice(0, end))?.inImage === false) {
        return true;
      }
    }
    return false;
  };
}

interface Added {
  mount: SwarmMount;
  volume: MountVolume;
}

/** The container files are taken from. */
interface Writer {
  container: string;
  /** What is mounted in it is where it really is, links followed. */
  writes: ContainerWrites;
  /** When it was looked at. */
  from: number;
  /** Where one of its paths really is. */
  follow: (path: string) => Promise<string>;
  /** Whether it has something of its own there. What its image keeps apart is taken for that, whatever it holds. */
  wroteIn: (path: string) => Promise<boolean>;
}

/** The newest container of a service that runs and wrote something in one of these folders. */
async function findWriter(
  deps: Pick<AppDeps, "docker" | "now">,
  service: string,
  paths: readonly string[],
  signal: AbortSignal,
): Promise<{ running: number; writer: Writer | null }> {
  // When Docker doesn't say, this fails: what is there would be lost without a word.
  const tasks = await deps.docker.listTasks({ service });
  const running = containersAmong(
    tasks.filter(
      ({ state, desiredState }) =>
        desiredState === "running" && (state === "running" || state === "starting"),
    ),
  );
  for (const container of running) {
    const from = deps.now();
    const follow = followLinks(deps, container, signal);
    const places = await Promise.all(paths.map(follow));
    const found = await deps.docker.containerWrites(container, {
      signal,
      // The folders above say who made those below.
      wants: (path) => places.some((folder) => isWithin(path, folder) || isWithin(folder, path)),
    });
    if (found === null) {
      continue;
    }
    const mounted = await Promise.all(found.mounted.map(follow));
    const nameless = await Promise.all(found.nameless.map(follow));
    const writes = { ...found, mounted, nameless };
    const files = filesOf(writes);
    const wroteIn = async (path: string) => {
      const place = await follow(path);
      return (
        files.some((file) => file !== place && isWithin(file, place)) ||
        nameless.some((folder) => isWithin(folder, place) || isWithin(place, folder))
      );
    };
    if ((await Promise.all(paths.map(wroteIn))).includes(true)) {
      return { running: running.length, writer: { container, writes, from, follow, wroteIn } };
    }
  }
  return { running: running.length, writer: null };
}

/** What a deployment did for the volumes it adds. */
export interface Carried {
  /** The volumes that start with what the service wrote there before it had them. */
  mounts: SwarmMount[];
  volumes: MountVolume[];
  /** The container it was copied from, which has it all until it is cleaned up. */
  from: string;
  /** The version that has them takes over: they are the service's from now on. */
  taken(): Promise<void>;
  /** Lets go of the container it was copied from, wherever it still runs. */
  letGo(): Promise<void>;
  /** That version never went: the service goes on without them, and they are empty again. */
  undo(): Promise<void>;
}

export const NOTHING_CARRIED: Carried = {
  mounts: [],
  volumes: [],
  from: "",
  taken: async () => {},
  letGo: async () => {},
  undo: async () => {},
};

export interface CarryOptions {
  existing: ServiceInfo;
  swarmSpec: SwarmServiceSpec;
  volumes: readonly MountVolume[];
}

/**
 * A volume added to a service that runs starts with what the service has there: it wrote it in its container, and the
 * next one would do without. Runs right before the switch, and only fills a volume that is empty. The service stays
 * held still until the next version takes over, so either `taken` or `undo` has to follow. When it fails, nothing is
 * replaced, the service goes on and the volume is empty again.
 */
export async function carryIntoNewVolumes(
  deps: AppDeps,
  target: ServiceTarget,
  ctx: Pick<ActionContext, "log" | "signal">,
  { existing, swarmSpec, volumes }: CarryOptions,
): Promise<Carried> {
  const service = qualifiedName(target.projectName, target.serviceName);
  await takeBack(deps, service);
  const before = mountsOf(existing.spec);
  const added = mountsOf(swarmSpec).flatMap((mount): Added[] => {
    const volume = volumes.find(({ name }) => mount.Type === "volume" && name === mount.Source);
    return volume === undefined || before.some(({ Target }) => Target === mount.Target)
      ? []
      : [{ mount, volume }];
  });
  if (added.length === 0) {
    return NOTHING_CARRIED;
  }
  const paths = added.map(({ mount }) => mount.Target);
  const found = await findWriter(deps, service, paths, ctx.signal).catch((error: unknown) => {
    if (error instanceof DockerDriverError && error.statusCode === NOT_IMPLEMENTED) {
      return null;
    }
    throw error;
  });
  if (found === null) {
    ctx.log(
      `Docker can't tell here what a container wrote, so nothing of this service goes to its new volumes, at ${paths.join(", ")}`,
    );
    return NOTHING_CARRIED;
  }

  const { running, writer } = found;
  const shortId = writer?.container.slice(0, 12) ?? "";
  const toFill: Added[] = [];
  for (const { mount, volume } of added) {
    const path = mount.Target;
    const isEmpty = (await namesIn(volume.directory)).length === 0;
    if ((await writer?.wroteIn(path)) !== true) {
      if (isEmpty) {
        const why =
          running === 0
            ? ", since no container of this service runs"
            : before.some(({ Target }) => isWithin(path, Target))
              ? ". What is there now stays on the mount that holds it"
              : ", where this service wrote nothing";
        ctx.log(`Volume ${volume.name} is new: it starts with what the image has in ${path}${why}`);
      }
      continue;
    }
    const elsewhere = toFill.find((other) => other.volume.name === volume.name)?.mount.Target;
    if (!isEmpty || elsewhere !== undefined) {
      ctx.log(
        `Volume ${volume.name} has ${elsewhere === undefined ? "files already" : `those of ${elsewhere}`}: what this service wrote in ${path} is not added to them. It stays in the container ${shortId} until the server is next cleaned up, or some deployments from now.`,
      );
      continue;
    }
    toFill.push({ mount, volume });
  }
  if (writer === null || toFill.length === 0) {
    return NOTHING_CARRIED;
  }

  const { container, writes, from } = writer;
  const { Image, Groups = [] } = swarmSpec.TaskTemplate.ContainerSpec;
  // Docker gives each container an empty volume of its own there, over the one that is above.
  const apart = unmountedDataFolders(
    (await deps.docker.inspectImage(Image))?.dataFolders ?? [],
    mountsOf(swarmSpec).map(({ Target }) => Target),
  );
  for (const { mount } of toFill) {
    for (const hidden of apart.filter((folder) => isWithin(folder, mount.Target))) {
      if (await writer.wroteIn(hidden)) {
        throw new Error(
          `The image keeps ${hidden} apart, and a volume at ${mount.Target} doesn't hold it: each container gets an empty one there. What this service has in it would be lost, so nothing was replaced. Put the volume at ${hidden} instead.`,
        );
      }
    }
  }

  const wants = wantsOf(writes, from);
  const held = await Promise.all(mountsOf(swarmSpec).map(({ Target }) => writer.follow(Target)));
  let isDatabase = databaseFolder(requireService(deps, target).spec) !== null;
  const hasDatabase = () => isDatabase;
  const copied = new Map<string, { files: number; bytes: number }>();
  const fill = async (signal: AbortSignal) => {
    for (const { mount, volume } of toFill) {
      await emptied(volume.directory);
      const place = await writer.follow(mount.Target);
      const inside = held.filter((other) => other !== place && isWithin(other, place));
      const all = await deps.docker.copyIntoVolume({
        container,
        from: place,
        path: mount.Target,
        volume: volume.name,
        image: Image,
        wants: (entry) => {
          // What another mount holds from now on would only be in the way below it.
          const isWanted = !inside.some((other) => isWithin(entry.path, other)) && wants(entry);
          isDatabase ||= isWanted && !entry.isFolder && DATABASE_FILE.test(entry.path);
          return isWanted;
        },
        maxBytes: Math.max(0, (await freeBytes(deps.config.dataDir)) - SPACE_MARGIN_BYTES),
        signal,
      });
      await chmod(volume.directory, VOLUME_DIRECTORY_MODE);
      copied.set(mount.Target, all);
    }
  };
  /** Answers how long it took. The service stays held still, unless this fails. */
  const fillHeldStill = async (signal: AbortSignal): Promise<number> => {
    const start = deps.now();
    await deps.docker.pauseContainer(container);
    try {
      await fill(signal);
    } catch (error) {
      await resumeIfPossible(deps, container);
      throw error;
    }
    return deps.now() - start;
  };
  /** Answers how long the service has been held still for it. Null when it went on meanwhile. */
  const fillAll = async (): Promise<number | null> => {
    if (!hasDatabase()) {
      // Once while it goes on, which finds out what doesn't work, and how long it would be held still.
      const start = deps.now();
      const isWhole = await fill(ctx.signal).then(
        () => true,
        (error: unknown) => {
          // Docker can't go on past a file that gets shorter while it is read. None does once nothing writes.
          if (error instanceof ArchiveCutShortError) {
            return false;
          }
          throw error;
        },
      );
      const tookMs = deps.now() - start;
      if (isWhole && tookMs > QUICK_MS) {
        if (!hasDatabase()) {
          return null;
        }
        ctx.log(
          `There is a database among these files, which have to be from the same moment: the service is held still while they are copied again, for about ${Math.ceil(tookMs / 1000)} s`,
        );
      }
    }
    if (hasDatabase()) {
      return fillHeldStill(ctx.signal);
    }
    try {
      return await fillHeldStill(AbortSignal.any([ctx.signal, AbortSignal.timeout(HELD_MS)]));
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.log(`Could not copy it with the service held still: ${messageOf(error)}`);
      await fill(ctx.signal);
      return null;
    }
  };
  const undo = async () => {
    await takeBack(deps, service).catch((error: unknown) => {
      ctx.log(
        `Could not put this service back as it was: ${messageOf(error)}. It is tried again at its next deployment, and when the panel starts.`,
      );
    });
  };

  for (const { mount, volume } of toFill) {
    ctx.log(`Volume ${volume.name} is new: it starts with what this service wrote in ${mount.Target}`);
  }
  if (running > 1) {
    ctx.log(`${running} containers of it run, each with its own files. Those of ${shortId} are taken.`);
  }
  noteUnderWay(deps, service, {
    container,
    volumes: toFill.map(({ volume: { name, directory } }) => ({ name, directory })),
  });
  try {
    const heldMs = await fillAll();
    for (const [path, all] of copied) {
      ctx.log(`Copied ${amount(all)} of ${path}`);
    }
    ctx.log(
      heldMs === null
        ? `The service went on meanwhile: what it wrote during the copy may be missing. It is in the container ${shortId}`
        : `The service was held still for ${(heldMs / 1000).toFixed(1)} s to copy them, and is until it is stopped: all it had written by then is there. What it writes as it ends stays in the container ${shortId}`,
    );
  } catch (error) {
    await undo();
    ctx.signal.throwIfAborted();
    throw new Error(
      `What this service wrote could not be copied to its new volume, so nothing was replaced: ${messageOf(error)}`,
      { cause: error },
    );
  }
  await reportVolumeAccess(
    deps,
    Image,
    (Groups as string[]).map(Number),
    toFill.map(({ volume }) => volume),
    ctx.log,
  );

  const letGo = async () => {
    await resumeIfPossible(deps, container);
  };
  return {
    mounts: toFill.map(({ mount }) => mount),
    volumes: toFill.map(({ volume }) => volume),
    from: shortId,
    taken: async () => {
      noteUnderWay(deps, service, null);
      // Stopping it is what ends it, right away when it is the only one. Several are replaced in turn.
      if (running > 1) {
        await letGo();
      }
    },
    letGo,
    undo,
  };
}

/** The same service with these mounts as well, wherever it has none. */
export function withMounts(spec: SwarmServiceSpec, mounts: readonly SwarmMount[]): SwarmServiceSpec {
  const has = mountsOf(spec);
  const missing = mounts.filter(({ Target }) => !has.some((mount) => mount.Target === Target));
  const { TaskTemplate } = spec;
  return missing.length === 0
    ? spec
    : {
        ...spec,
        TaskTemplate: {
          ...TaskTemplate,
          ContainerSpec: { ...TaskTemplate.ContainerSpec, Mounts: [...has, ...missing] },
        },
      };
}
