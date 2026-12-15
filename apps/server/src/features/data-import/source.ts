import { join } from "node:path";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { freeBytes, humanSize, progressLogger, SPACE_MARGIN_BYTES } from "../backups/run";
import { findProviderRow, type ProviderRow } from "../storage-providers/repo";
import {
  BUILT_IN_PROVIDER_ID,
  backendForProvider,
  safeStorageMessage,
  toStorageError,
} from "../storage-providers/service";

/** The file to bring in: sent from a browser and already here, or still at a storage provider. */
export type ImportSource =
  | { type: "upload"; name: string; file: string }
  | { type: "stored"; path: string; provider: ProviderRow };

export const nameOf = (source: ImportSource): string =>
  source.type === "upload" ? source.name : source.path;

/** Data, its copies and the databases themselves are all on one disk, which nothing may fill. */
export async function assertRoomFor(deps: Pick<AppDeps, "config">, bytes: number): Promise<void> {
  const free = await freeBytes(deps.config.dataDir);
  if (free < bytes + SPACE_MARGIN_BYTES) {
    throw new Error(
      `Not enough disk space for this file: it takes ${humanSize(bytes)} and ${humanSize(free)} is free.`,
    );
  }
}

/** Where the file is on this server, once it is here. A stored one is fetched into `folder`. */
export async function localFileOf(
  deps: AppDeps,
  source: ImportSource,
  folder: string,
  ctx: ActionContext,
): Promise<string> {
  if (source.type === "upload") {
    return source.file;
  }
  const { provider, path } = source;
  const unreadable = (error: unknown): Error =>
    new Error(`Could not read the file: ${safeStorageMessage(deps, provider, toStorageError(error))}`);
  const backend = backendForProvider(deps, provider);

  const stored = await backend.stat(path, ctx.signal).catch((error: unknown) => {
    throw unreadable(error);
  });
  if (stored === null) {
    throw new Error(`There is no file ${path} on ${provider.name}.`);
  }
  await assertRoomFor(deps, stored.size);

  const file = join(folder, "stored");
  ctx.log(`Fetching ${humanSize(stored.size)} from ${provider.name}`);
  await backend
    .download(path, file, { signal: ctx.signal, onProgress: progressLogger(ctx, "Fetched", stored.size) })
    .catch((error: unknown) => {
      throw unreadable(error);
    });
  return file;
}

/** Where the backup taken before an import goes, next to the ones taken before a restore. */
export function safetyProvider(deps: Pick<AppDeps, "db">): ProviderRow {
  const local = findProviderRow(deps.db, BUILT_IN_PROVIDER_ID);
  if (local === undefined) {
    throw new Error("The built-in Local Disk is missing, so no safety backup can be taken.");
  }
  return local;
}
