import type { AppDeps } from "../../core/context";
import type { AppError } from "../../core/errors";
import { formatSize, readPanelDisk } from "../server/disk";
import { failure } from "./problems";

/**
 * The room images are built in, on a disk that what the server runs writes to as well. A build is held to
 * nothing but this: neither Docker nor BuildKit can say how much one of them may write. The code it starts
 * from is on the disk of the panel's data, which is another one when the builder was given a disk of its own.
 */

/** None begins with less, where it writes. */
export const ROOM_TO_BEGIN = 10 * 1000 ** 3;
/** None goes on with less. As much is left to the server on the other disk. */
export const ROOM_TO_GO_ON = 5 * 1000 ** 3;
/** What there has to be for the code of an image, on the disk it is put on. */
export const ROOM_FOR_CODE = ROOM_TO_GO_ON + 1000 ** 3;

const simulated = new WeakMap<object, () => number>();

/** For a panel that builds nothing real: its builds don't depend on the disk it happens to run on. */
export function simulateRoom(deps: object, free: () => number): void {
  simulated.set(deps, free);
}

/** What is free where this server puts the code it builds. Null when it can't be told. */
export async function freeForCode(deps: Pick<AppDeps, "config">): Promise<number | null> {
  const free = simulated.get(deps);
  return free === undefined ? ((await readPanelDisk(deps))?.freeBytes ?? null) : free();
}

export const diskLow = (free: number): AppError =>
  failure(
    "server_disk_low",
    `Only ${formatSize(free)} are free on the disk this server builds images on, with nothing left to give back of what its builder kept. A build needs ${formatSize(ROOM_TO_BEGIN)} to begin.`,
    { free: formatSize(free) },
  );

export const codeDiskLow = (free: number): AppError =>
  failure(
    "code_disk_low",
    `Only ${formatSize(free)} are free on the disk where this server puts the code it builds. That takes ${formatSize(ROOM_FOR_CODE)}.`,
    { free: formatSize(free) },
  );

/** That code alone, whose size its panel knows before it sends it. */
export const codeTooLarge = (bytes: number, room: number): AppError =>
  failure(
    "code_too_large_for_server",
    `The code of this image takes ${formatSize(bytes)}. There is room for ${formatSize(room)} of it on the server that builds it.`,
    { size: formatSize(bytes), room: formatSize(room) },
  );

/** That repository alone. How much more it takes isn't known: it stopped where there was no more room. */
export const repositoryTooLarge = (room: number): AppError =>
  failure(
    "code_too_large_for_panel",
    `The code of this image takes more than ${formatSize(room)}, which is all the room there is for it on the panel's server.`,
    { size: formatSize(room) },
  );

export const panelDiskLow = (free: number): AppError =>
  failure(
    "panel_disk_low",
    `Only ${formatSize(free)} are free on the disk of the panel's server, where the code of every image is fetched. That takes ${formatSize(ROOM_FOR_CODE)}.`,
    { free: formatSize(free) },
  );
