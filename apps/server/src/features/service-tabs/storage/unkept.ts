import { posix } from "node:path";
import type { UnkeptFiles, UnkeptFolder } from "@opsifier/contract";
import type { AppDeps } from "../../../core/context";
import type { ContainerWrites, PathInfo } from "../../../core/docker";
import { isDatabaseRecord } from "../../databases/service";
import type { ServiceRecord } from "../../services/repo";

/**
 * What a container writes while it starts, it writes again the next time it does: settings made from its
 * variables, folders it needs. What is worth keeping comes later.
 */
const STARTING_MS = 2 * 60_000;

/** What is only of use to the container that runs, or can be made again. */
const THROWAWAY_FOLDERS = [
  "/dev",
  "/proc",
  "/run",
  "/sys",
  "/tmp",
  "/var/cache",
  "/var/lock",
  "/var/log",
  "/var/run",
  "/var/tmp",
];
const THROWAWAY_NAMES = new Set([
  ".cache",
  ".next",
  ".npm",
  ".nuxt",
  ".pm2",
  ".yarn",
  "__pycache__",
  "cache",
  "caches",
  "log",
  "logs",
  "node_modules",
  "sessions",
  "temp",
  "tmp",
]);

/** A year, a month, a letter, some of a fingerprint: folders a program makes to share out files among them. */
const SHARED_OUT = /^(?:[a-z0-9]|\d{4}-\d{2}(?:-\d{2})?|(?=.*\d)(?:[0-9a-f]{2,4}|[0-9a-f]{8}[0-9a-f-]*))$/i;

/** How many files Docker is asked about, one by one, and how many folders when there are more files than that. */
const MAX_READ = 2_000;
const READ_AT_ONCE = 4;
const MAX_FOLDERS = 10;

export const isWithin = (path: string, folder: string): boolean =>
  path === folder || folder === "/" || path.startsWith(`${folder}/`);

export const isThrowaway = (path: string): boolean =>
  THROWAWAY_FOLDERS.some((folder) => isWithin(path, folder)) ||
  posix
    .dirname(path)
    .split("/")
    .some((name) => THROWAWAY_NAMES.has(name));

/** Everything a container wrote that no mount holds, by path. */
export function ownPaths({ paths, mounted }: ContainerWrites): Map<string, { inImage: boolean }> {
  return new Map(
    paths
      // An empty file or folder holds the place of each mount.
      .filter(({ path }) => !mounted.some((mount) => isWithin(path, mount)))
      .map(({ path, inImage }) => [path, { inImage }]),
  );
}

/**
 * Where a path of a container is once every link on the way is followed, which images have more often than one would
 * think. Docker mounts things there, and names what was written by that path only.
 */
export function followLinks(
  { docker }: Pick<AppDeps, "docker">,
  container: string,
  signal: AbortSignal,
): (path: string) => Promise<string> {
  const known = new Map([["/", Promise.resolve("/")]]);
  const follow = (path: string): Promise<string> => {
    const place =
      known.get(path) ??
      follow(posix.dirname(path)).then(async (folder) => {
        const inside = posix.join(folder, posix.basename(path));
        return (await docker.statInContainer(container, inside, { signal }))?.leadsTo ?? inside;
      });
    known.set(path, place);
    return place;
  };
  return (path) => follow(posix.resolve("/", path));
}

/** The files among them, and the folders with nothing of the service's in them. */
export function filesOf(writes: ContainerWrites): string[] {
  const own = ownPaths(writes);
  const holds = new Set([...own.keys()].map((path) => posix.dirname(path)));
  return [...own.keys()].filter((path) => !holds.has(path));
}

/**
 * The folder somebody would put on a volume to keep a file: the outermost one the service made, or the image's own
 * that the file is in.
 */
function folderOf(file: string, own: ReadonlyMap<string, { inImage: boolean }>): string {
  const isOwn = (path: string) => own.get(path)?.inImage === false;
  let folder = posix.dirname(file);
  while (isOwn(folder) && isOwn(posix.dirname(folder))) {
    folder = posix.dirname(folder);
  }
  while (SHARED_OUT.test(posix.basename(folder)) && posix.dirname(folder) !== "/") {
    folder = posix.dirname(folder);
  }
  return folder;
}

export type Unkept = Pick<UnkeptFiles, "folders" | "others" | "partial">;

/** Asks Docker about the first of these paths, a few at a time. */
async function readEach(
  { docker }: Pick<AppDeps, "docker">,
  container: string,
  paths: readonly string[],
  signal: AbortSignal,
  take: (path: string, found: PathInfo) => void,
): Promise<void> {
  const pending = paths.slice(0, MAX_READ).reverse();
  const read = async () => {
    for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
      signal.throwIfAborted();
      const found = await docker.statInContainer(container, path, { signal });
      if (found !== null) {
        take(path, found);
      }
    }
  };
  await Promise.all(Array.from({ length: READ_AT_ONCE }, read));
}

/** Those of the folders where something was added after `from`, before the others: a folder has the time of that. */
async function lateFirst(
  deps: Pick<AppDeps, "docker">,
  container: string,
  files: readonly string[],
  { from, signal }: { from: number; signal: AbortSignal },
): Promise<string[]> {
  const late = new Set<string>();
  const folders = [...new Set(files.map((file) => posix.dirname(file)))];
  await readEach(deps, container, folders, signal, (folder, { modifiedAt }) => {
    if (Date.parse(modifiedAt) >= from) {
      late.add(folder);
    }
  });
  const isLate = (file: string) => late.has(posix.dirname(file));
  return [...files.filter(isLate), ...files.filter((file) => !isLate(file))];
}

/**
 * The folders where a container wrote something of its own since it started, beside what it can do without. All of it
 * goes with the container, at the next deployment at the latest.
 */
export async function unkeptIn(
  deps: Pick<AppDeps, "docker">,
  container: string,
  { writes, signal }: { writes: ContainerWrites; signal: AbortSignal },
): Promise<Unkept> {
  const own = ownPaths(writes);
  const files = filesOf(writes);
  const from = writes.startedAt === null ? 0 : Date.parse(writes.startedAt) + STARTING_MS;
  const isTooMany = files.length > MAX_READ;
  const toRead = isTooMany ? await lateFirst(deps, container, files, { from, signal }) : files;
  const folders = new Map<string, UnkeptFolder>();
  await readEach(deps, container, toRead, signal, (file, { isFolder, bytes, modifiedAt }) => {
    if (isFolder || Date.parse(modifiedAt) < from) {
      return;
    }
    const path = folderOf(file, own);
    const known = folders.get(path);
    const lastWrittenAt = new Date(modifiedAt).toISOString();
    folders.set(path, {
      path,
      files: (known?.files ?? 0) + 1,
      bytes: (known?.bytes ?? 0) + bytes,
      lastWrittenAt:
        known === undefined || known.lastWrittenAt < lastWrittenAt ? lastWrittenAt : known.lastWrittenAt,
      // One that isn't among them holds others that are, so the image has it.
      inImage: own.get(path)?.inImage ?? true,
    });
  });
  const sorted = [...folders.values()].sort(
    (one, other) => other.files - one.files || one.path.localeCompare(other.path),
  );
  return {
    folders: sorted.slice(0, MAX_FOLDERS),
    others: Math.max(0, sorted.length - MAX_FOLDERS),
    partial: isTooMany,
  };
}

/**
 * The folders an image keeps apart for its data, where nothing is mounted. Docker gives them a new, empty volume with
 * each container, over whatever is mounted above. A mount below is where somebody chose what to keep of one.
 */
export const unmountedDataFolders = (dataFolders: readonly string[], mounted: readonly string[]): string[] =>
  dataFolders.filter(
    (folder) => !isThrowaway(`${folder}/x`) && !mounted.some((mount) => isWithin(mount, folder)),
  );

/** The services whose files are their own affair. The panel sets up the storage of the others. */
export const keepsItsOwnFiles = (record: ServiceRecord): boolean =>
  !isDatabaseRecord(record) &&
  record.spec.compose === null &&
  record.spec.registry === null &&
  record.spec.mailbox === null &&
  record.spec.box === null;
