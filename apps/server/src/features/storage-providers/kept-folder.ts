import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AppDeps } from "../../core/context";

/** The folders something is mounted on, as the kernel tells this process. None where it doesn't say. */
export function mountPoints(mountinfo: string): string[] {
  return mountinfo
    .split("\n")
    .map((line) => line.split(" ")[4])
    .filter((point) => point !== undefined)
    .map((point) =>
      point.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8))),
    );
}

/**
 * Whether a folder is only in this container. Opsifier runs in one, which has its data directory from the
 * server and nothing beside it: what is written anywhere else goes away with the container, at the next
 * update for one. Where the data directory isn't mounted either, there is no such container.
 */
export function goesWithContainer(path: string, dataDir: string, mounts: readonly string[]): boolean {
  const isMounted = (folder: string) =>
    mounts.some((point) => point !== "/" && (folder === point || folder.startsWith(`${point}/`)));
  return isMounted(dataDir) && !isMounted(path);
}

function readMounts(): string[] {
  try {
    return mountPoints(readFileSync("/proc/self/mountinfo", "utf8"));
  } catch {
    return [];
  }
}

/** Why backups can't be written to this folder. Null when they stay there. */
export function whyNotKept(deps: Pick<AppDeps, "config">, path: string): string | null {
  const { dataDir, driver } = deps.config;
  return driver === "dockerode" && goesWithContainer(path, dataDir, readMounts())
    ? `Opsifier can't reach this folder of the server from its container, and would lose what it writes there at its next update. Use one under ${join(dataDir, "backups")}: another disk can be mounted there.`
    : null;
}
