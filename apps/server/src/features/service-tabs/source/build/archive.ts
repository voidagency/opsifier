import { lstat, mkdir, readdir, readlink, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { AppDeps } from "../../../../core/context";
import { ToolTimeoutError } from "../../../../core/tools";
import { inheritedEnv } from "./environment";
import { exactPath, isInside } from "./paths";

const LIST_TIMEOUT_MS = 60_000;
const EXTRACT_TIMEOUT_MS = 15 * 60_000;
const SIZE_CHECK_INTERVAL_MS = 1500;

/** The limits on what an archive may unpack to, however small it was to upload. */
export const MAX_UNPACKED_BYTES = 10 * 1024 ** 3;
export const MAX_UNPACKED_ENTRIES = 500_000;
/** Far past any real source tree, and well short of paths no tool can reach to delete them again. */
export const MAX_UNPACKED_DEPTH = 128;
const TOO_DEEP = "This archive has folders nested deeper than the panel allows.";

/** An archive the panel refuses to unpack. The message is safe to show. */
export class UnsafeArchiveError extends Error {
  override readonly name = "UnsafeArchiveError";
}

/** A name that would land outside the destination, in either kind of path separator. */
export function isUnsafeEntryName(name: string): boolean {
  const segments = name.replaceAll("\\", "/").split("/");
  return name.startsWith("/") || /^[A-Za-z]:/.test(name) || segments.includes("..");
}

function depthOf(name: string): number {
  return name
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".").length;
}

export interface UnpackOptions {
  signal?: AbortSignal;
  maxBytes?: number;
  maxDepth?: number;
}

/** Without a locale that knows accents, bsdtar cannot give a name with one to a file from a zip or a 7z. */
export const archiveEnv = (): Record<string, string> => ({ ...inheritedEnv(), LC_ALL: "C.UTF-8" });

/**
 * For an archive protected by a password. Without an answer, `bsdtar` asks for one again and again
 * for as long as it runs, since nobody is there to type it. A wrong one makes it stop at once.
 */
export const NO_PASSPHRASE = ["--passphrase", "opsifier-has-no-passphrase"] as const;

/** Ownership and special bits are not applied: what a stranger packed is files, folders and links. */
export const PLAIN_FILES = [
  "--no-same-owner",
  "--no-same-permissions",
  "--no-acls",
  "--no-fflags",
  "--no-xattrs",
] as const;

/** What to say of an archive the tool could not read to its end, from the last lines it printed. */
export function unreadableArchive(tail: readonly string[]): UnsafeArchiveError {
  if (tail.some((line) => /passphrase|encrypt/i.test(line))) {
    return new UnsafeArchiveError("This archive is protected by a password. Make it again without one.");
  }
  // The last line only says that something went wrong earlier.
  const reason = tail.findLast((line) => !line.includes("Error exit delayed"))?.replace(/^bsdtar: /, "");
  return new UnsafeArchiveError(`The archive could not be unpacked: ${reason ?? "unknown error"}`);
}

/**
 * Lists an archive and refuses it if any entry could escape. `bsdtar` reads every format on the list,
 * so there is one implementation of all this to get right, not one per format.
 */
export async function inspectArchive(
  deps: Pick<AppDeps, "tools">,
  file: string,
  options: Pick<UnpackOptions, "signal" | "maxDepth"> = {},
): Promise<void> {
  const unsafe: string[] = [];
  let deepest = 0;
  let result: Awaited<ReturnType<AppDeps["tools"]["run"]>>;
  try {
    result = await deps.tools.run({
      command: "bsdtar",
      args: ["-tf", file],
      env: archiveEnv(),
      signal: options.signal,
      timeoutMs: LIST_TIMEOUT_MS,
      onLine: (line) => {
        if (isUnsafeEntryName(line)) {
          unsafe.push(line);
        }
        deepest = Math.max(deepest, depthOf(line));
      },
    });
  } catch (error) {
    // Too slow to list at upload time is not a reason to refuse: unpacking checks it again.
    if (error instanceof ToolTimeoutError) {
      return;
    }
    throw error;
  }
  if (result.exitCode !== 0) {
    throw new UnsafeArchiveError("This is not an archive the panel can read.");
  }
  if (unsafe.length > 0) {
    throw new UnsafeArchiveError(
      `This archive has entries that would escape its folder, such as ${unsafe[0]}.`,
    );
  }
  if (deepest > (options.maxDepth ?? MAX_UNPACKED_DEPTH)) {
    throw new UnsafeArchiveError(TOO_DEEP);
  }
}

/** Measures what was unpacked, and fails on anything that isn't a plain file, folder or safe link. */
/** Linux gives up after 40 links in one path: so does the check. */
const MAX_LINK_HOPS = 40;

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Where a link leads, followed part by part as the kernel follows it, links met on the way
 * included. Its text alone is not enough: `d -> .` then `x -> d/../outside` both read as inside,
 * yet `x` leaves the folder. Null as soon as the path leaves `realRoot`. A part that does not exist
 * ends the walk; one followed by `..` is refused, since what appears there later could lead anywhere.
 */
async function linkTarget(realRoot: string, link: string): Promise<string | null> {
  let hops = 0;
  const follow = async (from: string, text: string): Promise<string | null> => {
    let current = text.startsWith("/") ? "/" : from;
    const parts = text.split("/").filter((part) => part !== "" && part !== ".");
    for (let index = 0; index < parts.length; index += 1) {
      if (!isInside(realRoot, current)) {
        return null;
      }
      const part = parts[index] as string;
      if (part === "..") {
        current = dirname(current);
        continue;
      }
      const next = join(current, part);
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(next);
      } catch (error) {
        if (!isMissing(error)) {
          throw error;
        }
        const rest = parts.slice(index + 1);
        return rest.includes("..") ? null : join(next, ...rest);
      }
      if (info.isSymbolicLink()) {
        hops += 1;
        if (hops > MAX_LINK_HOPS) {
          return null;
        }
        const reached = await follow(dirname(next), await readlink(next));
        if (reached === null) {
          return null;
        }
        current = reached;
      } else {
        current = next;
      }
    }
    return isInside(realRoot, current) ? current : null;
  };
  return follow(dirname(link), await readlink(link));
}

export async function verifyTree(
  root: string,
  maxDepth = MAX_UNPACKED_DEPTH,
): Promise<{ bytes: number; entries: number }> {
  const realRoot = await realpath(root);
  let bytes = 0;
  let entries = 0;
  const pending = [{ dir: realRoot, depth: 0 }];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) {
      break;
    }
    const { dir, depth } = current;
    // Names as the disk has them: one that is not text would be read back as another entry's.
    for (const name of await readdir(dir, { encoding: "buffer" })) {
      if (exactPath(name) === null) {
        throw new UnsafeArchiveError(
          `This source has a name that is not plain UTF-8 text, or that holds a control character: ${JSON.stringify(name.toString("utf8"))}. Rename it.`,
        );
      }
    }
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (depth + 1 > maxDepth) {
        throw new UnsafeArchiveError(TOO_DEEP);
      }
      entries += 1;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push({ dir: path, depth: depth + 1 });
      } else if (entry.isFile()) {
        bytes += (await lstat(path)).size;
      } else if (entry.isSymbolicLink()) {
        const target = await readlink(path);
        if (
          !isInside(realRoot, resolve(dirname(path), target)) ||
          (await linkTarget(realRoot, path)) === null
        ) {
          throw new UnsafeArchiveError(`This archive has a link pointing outside its folder: ${entry.name}.`);
        }
      } else {
        throw new UnsafeArchiveError(
          `This archive has a special file the panel will not create: ${entry.name}.`,
        );
      }
    }
  }
  return { bytes, entries };
}

function tooLarge(bytes: number, entries: number, maxBytes: number): boolean {
  return bytes > maxBytes || entries > MAX_UNPACKED_ENTRIES;
}

/** Unpacks into `destination`, which must be empty, watching the size so a decompression bomb stops early. */
export async function unpackArchive(
  deps: Pick<AppDeps, "tools">,
  file: string,
  destination: string,
  options: UnpackOptions = {},
): Promise<void> {
  const maxBytes = options.maxBytes ?? MAX_UNPACKED_BYTES;
  await mkdir(destination, { recursive: true });
  await inspectArchive(deps, file, options);

  const controller = new AbortController();
  const signal =
    options.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, options.signal]);
  let exceeded = false;
  const stopWatching = watchTreeSize([destination], maxBytes, () => {
    exceeded = true;
    controller.abort(new UnsafeArchiveError("This archive unpacks to more than the panel allows."));
  });

  try {
    const result = await deps.tools.run({
      command: "bsdtar",
      // No `-P`: bsdtar then refuses `..` and anything reached through a symlink it just created.
      args: [...NO_PASSPHRASE, "-xf", file, "-C", destination, ...PLAIN_FILES],
      env: archiveEnv(),
      signal,
      timeoutMs: EXTRACT_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) {
      throw unreadableArchive(result.tail);
    }
  } catch (error) {
    if (exceeded) {
      throw new UnsafeArchiveError("This archive unpacks to more than the panel allows.");
    }
    throw error;
  } finally {
    stopWatching();
  }

  const { bytes, entries } = await verifyTree(destination, options.maxDepth);
  if (tooLarge(bytes, entries, maxBytes)) {
    throw new UnsafeArchiveError("This archive unpacks to more than the panel allows.");
  }
}

/** What the files under `root` take. */
export const treeBytes = async (root: string): Promise<number> => (await measure([root])).bytes;

/** Whether what is under `roots` is past the limits, as of now. */
export async function exceedsTreeSize(roots: readonly string[], maxBytes: number): Promise<boolean> {
  const { bytes, entries } = await measure(roots);
  return tooLarge(bytes, entries, maxBytes);
}

/** Calls `onExceeded` once what is under `roots` passes the limits. Returns what stops the watching. */
export function watchTreeSize(
  roots: readonly string[],
  maxBytes: number,
  onExceeded: () => void,
): () => void {
  let checking = false;
  const watcher = setInterval(() => {
    if (checking) {
      return;
    }
    checking = true;
    measure(roots)
      .then(({ bytes, entries }) => {
        if (tooLarge(bytes, entries, maxBytes)) {
          onExceeded();
        }
      })
      // The tree is changing under the walk: the next round sees a consistent one.
      .catch(() => undefined)
      .finally(() => {
        checking = false;
      });
  }, SIZE_CHECK_INTERVAL_MS);
  watcher.unref();
  return () => clearInterval(watcher);
}

/** Tolerant version of the final check, for use while files are still appearing. */
async function measure(roots: readonly string[]): Promise<{ bytes: number; entries: number }> {
  let bytes = 0;
  let entries = 0;
  const pending = [...roots];
  while (pending.length > 0) {
    const dir = pending.pop();
    if (dir === undefined) {
      break;
    }
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      entries += 1;
      if (entry.isDirectory()) {
        pending.push(join(dir, entry.name));
      } else if (entry.isFile()) {
        bytes += (await lstat(join(dir, entry.name)).catch(() => ({ size: 0 }))).size;
      }
    }
  }
  return { bytes, entries };
}

/**
 * An archive made by zipping a folder has one top-level folder, which GitHub's own downloads do too:
 * the source is what's inside it. Returns the directory to use as the source root.
 */
export async function unwrapSingleFolder(root: string): Promise<string> {
  const entries = await readdir(root, { withFileTypes: true });
  const only = entries[0];
  return entries.length === 1 && only?.isDirectory() ? join(root, only.name) : root;
}
