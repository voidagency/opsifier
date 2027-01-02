import { createReadStream } from "node:fs";
import { lstat, mkdir, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { createGzip } from "node:zlib";
import type { AppDeps } from "../../core/context";
import { childOf, ifStillThere, namesIn } from "../../core/paths";
import { archiveBlocks, readableBlocks } from "../backups/archive";
import { whileAwake } from "../backups/awake";
import { untilDatabaseAnswers } from "../backups/restore";
import { exportInstanceToFile, volumeDirectory } from "../backups/run";
import { uploadedArchive } from "../service-tabs/source/build/pipeline";
import { requireService, type ServiceTarget } from "../services/service";
import { asAction, type MoveContext } from "./context";
import { shutOff } from "./seclude";
import type { About, MovingFile } from "./wire";

/** Where a move keeps the exports of databases while they are on their way, on both servers. */
const workFolder = (deps: Pick<AppDeps, "config">, move: string): string =>
  join(deps.config.dataDir, "moves", move);

const EXPORT = ".export";
const exportFile = (deps: Pick<AppDeps, "config">, move: string, service: string): string =>
  join(workFolder(deps, move), `${service}${EXPORT}`);

/** Whatever is on its way into a file, until it is whole. */
export const partOf = (path: string): string => `${path}.part`;

const startedFile = (deps: Pick<AppDeps, "config">, move: string): string =>
  join(workFolder(deps, move), "started");

export const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

export const isEmptyFolder = async (path: string): Promise<boolean> =>
  (await readdir(path).catch(() => [])).length === 0;

export const targetOf = ({ project, service }: { project: string; service: string }): ServiceTarget => ({
  projectName: project,
  serviceName: service,
});

/** A volume by the name its service gave it. A name from the other server is only ever looked up. */
export function pathOf(deps: AppDeps, file: MovingFile): string {
  const target = targetOf(file);
  if (file.kind === "export") {
    return exportFile(deps, file.move, file.service);
  }
  if (file.kind === "archive") {
    return uploadedArchive(deps, target);
  }
  const { mounts } = requireService(deps, target).spec;
  if (!mounts.some((mount) => mount.type === "volume" && mount.name === file.name)) {
    throw new Error(`${file.service} has no volume named ${file.name}.`);
  }
  return volumeDirectory(deps, target, file.name);
}

/**
 * Writes a database's data to a file, where {@link openFile} finds it. Nothing can reach it from then on: what
 * somebody wrote after its export would be lost, and they would have been told it was kept. One that is down runs
 * for as long as that takes, as far out of reach.
 */
export async function exportDatabase(
  deps: AppDeps,
  { move, project, service }: About & { service: string },
  ctx: MoveContext,
): Promise<{ bytes: number }> {
  const target = targetOf({ project, service });
  await shutOff(deps, target, ctx);
  const folder = join(workFolder(deps, move), `.${service}`);
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const action = asAction(ctx, move);
  const exported = await whileAwake(deps, target, action, async () => {
    // One that Docker knew nothing of until now was made with the networks of its project.
    await shutOff(deps, target, ctx);
    await untilDatabaseAnswers(deps, target);
    return exportInstanceToFile(deps, target, folder, action);
  });
  if (exported === null) {
    throw new Error(`${service}: this engine has no export.`);
  }
  await rename(exported.file, exportFile(deps, move, service));
  await rm(folder, { recursive: true, force: true });
  return { bytes: exported.bytes };
}

/**
 * The bytes of a file or folder that goes over, compressed. What is cut short on its way never passes for
 * whole at the other end: the compression ends with a checksum of its own.
 */
export function openFile(deps: AppDeps, file: MovingFile, signal: AbortSignal): Readable {
  const path = pathOf(deps, file);
  const warn = (entry: string, reason: string) =>
    deps.logger.warn({ move: file.move, service: file.service, entry, reason }, "Left out of a move");
  const bytes: Readable =
    file.kind === "volume"
      ? readableBlocks(archiveBlocks(path, { onSkip: warn }, signal))
      : createReadStream(path, { highWaterMark: 1 << 20, signal });
  const packed = createGzip({ level: 1 });
  bytes.once("error", (error) => {
    deps.logger.warn({ err: error, move: file.move, service: file.service }, "Could not read what moves");
    packed.destroy(error);
  });
  packed.once("close", () => bytes.destroy());
  return bytes.pipe(packed);
}

/**
 * Notes, once, that everything has arrived here and is about to run. From then on it can hold something that
 * what it was copied from does not.
 */
export async function noteStart(deps: Pick<AppDeps, "config">, move: string): Promise<void> {
  const file = startedFile(deps, move);
  if (!(await exists(file))) {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, "", { mode: 0o600 });
  }
}

/** When that was, by the clock that dates the files here. Null when it never came to it. */
export const startedAt = (deps: Pick<AppDeps, "config">, move: string): Promise<number | null> =>
  stat(startedFile(deps, move)).then(
    ({ mtimeMs }) => mtimeMs,
    () => null,
  );

/** Whether anything in a volume was written, renamed, added or removed after a moment. */
export async function changedSince(volume: string, moment: number, signal: AbortSignal): Promise<boolean> {
  // Every deployment sets the rights of this folder again, so it only counts for what it holds.
  if ((await lstat(volume)).mtimeMs > moment) {
    return true;
  }
  const pending: Buffer[] = [Buffer.from(volume)];
  for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
    signal.throwIfAborted();
    const names = await ifStillThere(namesIn(folder));
    if (names === null) {
      return true;
    }
    for (const name of names) {
      const path = childOf(folder, name);
      // Nobody can set this date: it moves with whatever is done to an entry, its other dates included.
      const found = await ifStillThere(lstat(path));
      if (found === null || found.ctimeMs > moment) {
        return true;
      }
      if (found.isDirectory()) {
        pending.push(path);
      }
    }
  }
  return false;
}

/** The exports that arrived whole and were not loaded to their end, by the name of their service. */
export async function exportsLeft(
  deps: Pick<AppDeps, "config">,
  move: string,
): Promise<Array<{ service: string; path: string }>> {
  const names = await readdir(workFolder(deps, move)).catch(() => []);
  return names
    .filter((name) => name.endsWith(EXPORT) && !name.startsWith("."))
    .map((name) => ({ service: name.slice(0, -EXPORT.length), path: join(workFolder(deps, move), name) }));
}

/** Removes what a move kept for itself on this server. Not there any more is as good. */
export async function clearWorkFolder(deps: Pick<AppDeps, "config">, move: string): Promise<void> {
  const folder = workFolder(deps, move);
  await rm(folder, { recursive: true, force: true });
  // Only goes when it is empty: another project can be on its way too.
  await rmdir(dirname(folder)).catch(() => {});
}
