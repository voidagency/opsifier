import type { AppDeps } from "../../core/context";
import type { BuildCacheRecord } from "../../core/docker";
import { getSetting, putSetting } from "../system/repo";

const OWNED_BUILD_CACHE_KEY = "owned_build_cache_ids";
const MAX_OWNED_BUILD_CACHE = 10_000;

export function readOwnedBuildCache(deps: Pick<AppDeps, "db">): string[] {
  const stored = getSetting(deps.db, OWNED_BUILD_CACHE_KEY);
  return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
}

/** What the builder holds before a build starts, or null if that can't be read. */
export async function snapshotBuildCache(
  deps: Pick<AppDeps, "docker">,
  signal?: AbortSignal,
): Promise<ReadonlySet<string> | null> {
  try {
    return new Set((await deps.docker.listBuildCache({ signal })).map((record) => record.id));
  } catch {
    return null;
  }
}

/**
 * Docker records no owner for build cache, so the panel notes what appeared while one of its own
 * builds ran. Anything it never saw appear stays someone else's, and no cleanup will offer it.
 */
export async function rememberBuildCache(
  deps: Pick<AppDeps, "db" | "docker" | "now">,
  before: ReadonlySet<string> | null,
): Promise<void> {
  if (before === null) {
    return;
  }
  try {
    const created = (await deps.docker.listBuildCache())
      .filter((record) => !before.has(record.id))
      .map((record) => record.id);
    if (created.length > 0) {
      const known = new Set([...readOwnedBuildCache(deps), ...created]);
      putSetting(
        deps.db,
        OWNED_BUILD_CACHE_KEY,
        [...known].slice(-MAX_OWNED_BUILD_CACHE),
        new Date(deps.now()),
      );
    }
  } catch {
    // It stays unattributed, which only means no cleanup will ever offer to remove it.
  }
}

/**
 * In an order where each can be removed: Docker keeps a layer as long as another is built on it, says
 * nothing when asked to remove it all the same, and lists them in no useful order.
 */
export const removalOrder = (records: readonly BuildCacheRecord[]): BuildCacheRecord[] =>
  [...records].sort((one, other) => (other.createdAt ?? "").localeCompare(one.createdAt ?? ""));
