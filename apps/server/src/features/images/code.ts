import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { SHORT_COMMIT_CHARS } from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import type { AppError } from "../../core/errors";
import { readText } from "../nodes/client";
import { nodesOf } from "../nodes/manager";
import type { NodeRow } from "../nodes/repo";
import { failureOf, overLink, serverStopping, type WorkContext } from "../nodes/work";
import {
  archiveEnv,
  exceedsTreeSize,
  MAX_UNPACKED_BYTES,
  PLAIN_FILES,
  watchTreeSize,
} from "../service-tabs/source/build/archive";
import { checkoutRemote, type GitRemote, GitSourceError } from "../service-tabs/source/build/git";
import { builderOf } from "./builder";
import { failure } from "./problems";
import {
  codeDiskLow,
  codeTooLarge,
  freeForCode,
  panelDiskLow,
  ROOM_FOR_CODE,
  ROOM_TO_GO_ON,
  repositoryTooLarge,
} from "./room";
import { gitProblem } from "./source";

/**
 * The code an image is built from. The panel fetches it for every server that builds, itself and its nodes
 * alike, and a node is sent the files: what opens a repository never leaves the panel.
 */

/** What the folder a build works in is called, before what makes it unique. */
export const BUILD_FOLDER = "image-build-";
/** The build is asked for as soon as its code is there. One that never comes leaves nothing behind. */
const KEPT_MS = 10 * 60_000;

const remove = (path: string): Promise<void> => rm(path, { recursive: true, force: true });

async function newWorkFolder({ config }: Pick<AppDeps, "config">): Promise<string> {
  const parent = join(config.dataDir, "tmp");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  return mkdtemp(join(parent, BUILD_FOLDER));
}

/** A folder for the time of some work, gone with all it holds when that ends. */
export async function withWorkFolder<T>(
  deps: Pick<AppDeps, "config">,
  work: (folder: string) => Promise<T>,
): Promise<T> {
  const folder = await newWorkFolder(deps);
  try {
    return await work(folder);
  } finally {
    await remove(folder);
  }
}

/** What code can take of a disk with that much free. Nothing is held against a disk that says nothing. */
const roomIn = (free: number | null): number =>
  free === null ? Number.POSITIVE_INFINITY : free - ROOM_TO_GO_ON;

/** How much code there is room for on this server's disk, once its builder gave back what it could. */
async function roomForCode(
  deps: AppDeps,
  low: (free: number) => AppError,
  signal: AbortSignal,
): Promise<number> {
  let free = await freeForCode(deps);
  if (free !== null && free < ROOM_FOR_CODE) {
    // The builder of this very server may keep things there, whoever this code is for.
    await builderOf(deps).makeRoom(signal);
    free = await freeForCode(deps);
  }
  if (free !== null && free < ROOM_FOR_CODE) {
    throw low(free);
  }
  return roomIn(free);
}

/** The most that the code being written on this server may take, which its disk doesn't show yet. */
const promised = new WeakMap<AppDeps, number>();
const promisedIn = (deps: AppDeps): number => promised.get(deps) ?? 0;

/**
 * Has code written with a limit that holds whatever else is being written. Where there isn't room for the
 * largest of repositories beside the others, it waits for them: given what they leave, it could be found too
 * large when it is not.
 */
async function withRoom<T>(
  deps: AppDeps,
  low: (free: number) => AppError,
  { signal, log }: WorkContext,
  write: (maxBytes: number) => Promise<T>,
): Promise<T> {
  for (let told = false; ; told = true) {
    const alone = promisedIn(deps) === 0;
    // A disk that is low now may only be so for as long as the others are at it.
    const room = alone ? await roomForCode(deps, low, signal) : roomIn(await freeForCode(deps));
    const maxBytes = Math.min(MAX_UNPACKED_BYTES, room);
    if (promisedIn(deps) + maxBytes <= room && (alone || maxBytes === MAX_UNPACKED_BYTES)) {
      promised.set(deps, promisedIn(deps) + maxBytes);
      try {
        return await write(maxBytes);
      } finally {
        promised.set(deps, promisedIn(deps) - maxBytes);
      }
    }
    if (!told) {
      log("Waiting for the code of another image, as there may not be room for both at once");
    }
    await sleep(builderOf(deps).lookMs, undefined, { signal });
  }
}

/** On the server that builds: whether there is room for code its panel has at hand, and is about to send. */
export const assertRoomFor = (deps: AppDeps, bytes: number, ctx: WorkContext): Promise<void> =>
  withRoom(deps, codeDiskLow, ctx, async (maxBytes) => {
    if (bytes > maxBytes) {
      throw codeTooLarge(bytes, maxBytes);
    }
  });

/** Throws when the panel's own server has no room for the code of an image. */
export const assertPanelRoom = async (deps: AppDeps, signal: AbortSignal): Promise<void> => {
  await roomForCode(deps, panelDiskLow, signal);
};

/** The same of a server that builds, for the code it is given. */
export const assertCodeRoom = async (deps: AppDeps, signal: AbortSignal): Promise<void> => {
  await roomForCode(deps, codeDiskLow, signal);
};

/** On the panel: the files of one commit, there for as long as `work` lasts. */
export function withCode<T>(
  deps: AppDeps,
  remote: GitRemote,
  { name, commit }: { name: string; commit: string },
  ctx: WorkContext,
  work: (tree: string) => Promise<T>,
): Promise<T> {
  return withWorkFolder(deps, async (folder) => {
    const gitDir = join(folder, "git");
    const tree = join(folder, "code");
    await withRoom(deps, panelDiskLow, ctx, async (maxBytes) => {
      ctx.signal.throwIfAborted();
      ctx.log(`Fetching ${name} at ${commit.slice(0, SHORT_COMMIT_CHARS)}`);
      const { sha } = await checkoutRemote(
        deps,
        remote,
        commit,
        { gitDir, workTree: tree },
        { signal: ctx.signal, onLine: ctx.log, maxBytes },
      ).catch(async (error: unknown) => {
        if (!(error instanceof GitSourceError)) {
          throw error;
        }
        if (error.kind !== "size" || maxBytes === MAX_UNPACKED_BYTES) {
          throw gitProblem(error.kind);
        }
        // Without what was fetched of it, the disk says whose trouble this is.
        await Promise.all([gitDir, tree].map(remove));
        const free = await freeForCode(deps);
        throw free !== null && free < ROOM_FOR_CODE ? panelDiskLow(free) : repositoryTooLarge(maxBytes);
      });
      if (sha !== commit) {
        // Never sent under a name that says another commit.
        throw failure("ref_missing", `The repository answered with ${sha} in place of ${commit}.`);
      }
      await remove(gitDir);
    });
    return work(tree);
  });
}

const received = z.object({ id: z.string() });

/** On the panel: sends the files to a node, which keeps them for the build it is asked for next. */
export function sendCode(
  deps: AppDeps,
  node: NodeRow,
  path: string,
  tree: string,
  ctx: WorkContext,
): Promise<string> {
  const stop = new AbortController();
  const signal = AbortSignal.any([ctx.signal, stop.signal]);
  const bytes = new PassThrough();
  const pack = async () => {
    const { exitCode, tail } = await deps.tools.run({
      command: "bsdtar",
      args: [
        "-c",
        "-z",
        "--options",
        "gzip:compression-level=1",
        "--no-acls",
        "--no-fflags",
        "--no-xattrs",
        "-f",
        "-",
        "-C",
        tree,
        ".",
      ],
      env: archiveEnv(),
      stdout: bytes,
      signal,
    });
    if (exitCode !== 0) {
      throw new Error(`The code could not be packed: ${tail.at(-1) ?? "no reason was given"}`);
    }
  };
  const send = async () => {
    const answer = await nodesOf(deps)
      .reach(node)
      .send({ method: "PUT", path, headers: { "content-type": "application/gzip" }, body: bytes, signal });
    if (answer.statusCode !== 200) {
      throw await failureOf(answer);
    }
    return received.parse(JSON.parse(await readText(answer))).id;
  };
  return overLink(
    node,
    async () => {
      try {
        // Both, or a file that could not be read would be missing without a word.
        const [id] = await Promise.all([send(), pack()]);
        return id;
      } finally {
        stop.abort(new Error("The code is no longer sent."));
      }
    },
    ctx.signal,
  );
}

interface Kept {
  folder: string;
  timer: NodeJS.Timeout;
}

const kept = new WeakMap<AppDeps, Map<string, Kept>>();

function keptOf(deps: AppDeps): Map<string, Kept> {
  const known = kept.get(deps) ?? new Map<string, Kept>();
  kept.set(deps, known);
  return known;
}

/**
 * On a node: puts what its panel sends where a build will find it, and says by what name. Links are left as
 * the repository has them, wherever they lead, as in a checkout: nothing is written through one, and a build
 * is only ever given what is inside.
 */
export async function receiveCode(deps: AppDeps, bytes: Readable, signal: AbortSignal): Promise<string> {
  const folder = await withRoom(deps, codeDiskLow, { signal, log: () => {} }, (maxBytes) =>
    unpackCode(deps, bytes, maxBytes, signal),
  );
  const id = randomUUID();
  const timer = setTimeout(() => {
    keptOf(deps).delete(id);
    void remove(folder);
  }, KEPT_MS);
  timer.unref();
  keptOf(deps).set(id, { folder, timer });
  return id;
}

/** The folder it is under, in `code`. Nothing is left of what could not be unpacked to the end. */
async function unpackCode(
  deps: AppDeps,
  bytes: Readable,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const folder = await newWorkFolder(deps);
  const tree = join(folder, "code");
  const stop = new AbortController();
  bytes.once("error", (error) => stop.abort(error));
  let full = false;
  const stopWatching = watchTreeSize([tree], maxBytes, () => {
    full = true;
    stop.abort(new Error("There is no room for this code."));
  });
  try {
    await mkdir(tree);
    const { exitCode, tail } = await deps.tools.run({
      command: "bsdtar",
      args: ["-x", "-z", "-f", "-", "-C", tree, ...PLAIN_FILES],
      env: archiveEnv(),
      stdin: bytes,
      signal: AbortSignal.any([signal, stop.signal]),
    });
    if (exitCode !== 0) {
      throw new Error(`The code could not be unpacked: ${tail.at(-1) ?? "no reason was given"}`);
    }
    full = await exceedsTreeSize([tree], maxBytes);
    if (full) {
      throw new Error("There is no room for this code.");
    }
    return folder;
  } catch (error) {
    await remove(folder);
    const free = full ? await freeForCode(deps) : null;
    throw free === null ? error : codeDiskLow(free);
  } finally {
    stopWatching();
  }
}

/** On a node: the files it was sent, gone once `work` ends. */
export async function withSentCode<T>(
  deps: AppDeps,
  id: string,
  work: (tree: string) => Promise<T>,
): Promise<T> {
  const found = keptOf(deps).get(id);
  if (found === undefined) {
    // It was started again since.
    throw serverStopping();
  }
  keptOf(deps).delete(id);
  clearTimeout(found.timer);
  try {
    return await work(join(found.folder, "code"));
  } finally {
    await remove(found.folder);
  }
}
