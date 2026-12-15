import type { DependencyUpdate, DependencyUpdateResult } from "@opsifier/contract";
import { LOCK_FILES } from "../box-dependencies/names";

/** A file of a folder, from the workspace's root. `.` is the root itself. */
const inWorkspace = (folder: string, path: string): string => (folder === "." ? path : `${folder}/${path}`);

/**
 * The packages the last update moved, when the lock file it rewrote is among the files of a commit. The
 * repository is in `folder` and names its files from there.
 */
export function packagesMoved(
  update: DependencyUpdate | null,
  folder: string,
  paths: readonly string[],
): DependencyUpdateResult[] {
  if (update === null) {
    return [];
  }
  const lock = inWorkspace(update.folder, LOCK_FILES[update.manager]);
  return paths.some((path) => inWorkspace(folder, path) === lock)
    ? update.results.filter(({ outcome }) => outcome === "updated")
    : [];
}
