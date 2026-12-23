import { join } from "node:path";
import { z } from "zod";

/**
 * Where `install.sh --restore` leaves what the panel still has to do: `pending.json` says which
 * backup was put back, `dumps/` holds each database's export from it, by project, and `volumes/` the
 * files of each volume of a Compose stack, which `stack-volumes.json` lists.
 */
export const restoreDirectory = (dataDir: string): string => join(dataDir, "restore");
export const pendingRestoreFile = (dataDir: string): string =>
  join(restoreDirectory(dataDir), "pending.json");
export const restoreDumpsDirectory = (dataDir: string): string => join(restoreDirectory(dataDir), "dumps");
export const restoreStackVolumesDirectory = (dataDir: string): string =>
  join(restoreDirectory(dataDir), "volumes");
export const restoreStackVolumesFile = (dataDir: string): string =>
  join(restoreDirectory(dataDir), "stack-volumes.json");

export const pendingRestore = z.object({
  snapshotId: z.string(),
  snapshotTime: z.string(),
  hostname: z.string(),
});
export type PendingRestore = z.infer<typeof pendingRestore>;
