import { createReadStream } from "node:fs";
import { mkdir, readdir, rename, rm, rmdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { createGzip } from "node:zlib";
import type { AppDeps } from "../../core/context";
import { archiveBlocks, readableBlocks } from "../backups/archive";
import { exportInstanceToFile, volumeDirectory } from "../backups/run";
import { uploadedArchive } from "../service-tabs/source/build/pipeline";
import { requireService, type ServiceTarget } from "../services/service";
import { asAction, type MoveContext } from "./context";
import type { About, MovingFile } from "./wire";

/** Where a move keeps the exports of databases while they are on their way, on both servers. */
const workFolder = (deps: Pick<AppDeps, "config">, move: string): string =>
  join(deps.config.dataDir, "moves", move);

const exportFile = (deps: Pick<AppDeps, "config">, move: string, service: string): string =>
  join(workFolder(deps, move), `${service}.export`);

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

/** Writes a running database's data to a file, where {@link openFile} finds it. */
export async function exportDatabase(
  deps: AppDeps,
  { move, project, service }: About & { service: string },
  ctx: MoveContext,
): Promise<{ bytes: number }> {
  const folder = join(workFolder(deps, move), `.${service}`);
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const exported = await exportInstanceToFile(
    deps,
    targetOf({ project, service }),
    folder,
    asAction(ctx, move),
  );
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

/** Removes what a move kept for itself on this server. Not there any more is as good. */
export async function clearWorkFolder(deps: Pick<AppDeps, "config">, move: string): Promise<void> {
  const folder = workFolder(deps, move);
  await rm(folder, { recursive: true, force: true });
  // Only goes when it is empty: another project can be on its way too.
  await rmdir(dirname(folder)).catch(() => {});
}
