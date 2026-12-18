import { constants } from "node:fs";
import { type FileHandle, mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { AppDeps } from "../../../core/context";
import { notFound } from "../../../core/errors";

/** Marks the folder as a cache, so backup tools that honor the convention leave it out. */
const CACHEDIR_TAG = [
  "Signature: 8a477f597d28d172789f06886806bc55",
  "# Pictures and reports of the tests of each service. A server's backup leaves them out.",
  "",
].join("\n");

const TYPES: Readonly<Record<string, string>> = {
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gz": "application/gzip",
};

/** Outside `tmp`, so that it survives restarts. */
export const testsDir = (deps: Pick<AppDeps, "config">): string => join(deps.config.dataDir, "tests");

export const runDir = (deps: Pick<AppDeps, "config">, id: string): string => join(testsDir(deps), id);

/**
 * Opens a file a test left, and only that: never through a link, and never anything but a plain file.
 * The container that wrote it is gone, and whatever it put there can't be changed under our feet.
 */
export async function openPlainFile(path: string): Promise<{ file: FileHandle; size: number } | null> {
  let file: FileHandle;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  const { size, isFile } = await file.stat().then((stats) => ({ size: stats.size, isFile: stats.isFile() }));
  if (!isFile) {
    await file.close();
    return null;
  }
  return { file, size };
}

/** The size of a file a test left, or null for anything else than a plain file. */
export async function plainFileSize(path: string): Promise<number | null> {
  const opened = await openPlainFile(path);
  await opened?.file.close();
  return opened?.size ?? null;
}

/** Keeps files of a run, by the names they already have, out of the folder that goes with it. */
export async function keepFiles(
  deps: Pick<AppDeps, "config">,
  id: string,
  from: string,
  names: readonly string[],
): Promise<void> {
  if (names.length === 0) {
    return;
  }
  const root = testsDir(deps);
  const folder = runDir(deps, id);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writeFile(join(root, "CACHEDIR.TAG"), CACHEDIR_TAG).catch(() => undefined);
  for (const name of names) {
    await rename(join(from, name), join(folder, name));
  }
}

export const removeRunFile = (deps: Pick<AppDeps, "config">, id: string, name: string): Promise<void> =>
  rm(join(runDir(deps, id), name), { force: true });

/** Removes the files of every run that is no longer kept, whatever made it go. */
export async function sweepRunFiles(deps: Pick<AppDeps, "config">, kept: ReadonlySet<string>): Promise<void> {
  const entries = await readdir(testsDir(deps), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory() && !kept.has(entry.name)) {
      await rm(runDir(deps, entry.name), { recursive: true, force: true });
    }
  }
}

export interface RunFile {
  path: string;
  sizeBytes: number;
  type: string;
}

/** A file of a kept run. Its name was checked by the route, and holds no folder. */
export async function findRunFile(deps: Pick<AppDeps, "config">, id: string, name: string): Promise<RunFile> {
  const path = join(runDir(deps, id), name);
  const found = await stat(path).catch(() => null);
  if (found === null || !found.isFile()) {
    throw notFound("This file is no longer kept.");
  }
  return { path, sizeBytes: found.size, type: TYPES[extname(name)] ?? "application/octet-stream" };
}
