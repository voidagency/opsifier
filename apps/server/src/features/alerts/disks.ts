import { nextCronOccurrence, parseCron } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { DiskTold } from "../../core/db/schema";
import type { LinkHealth } from "../../core/link/protocol";
import { eventsOf } from "../notifications/channel-events";
import * as channels from "../notifications/repo";
import type { PanelEvent } from "../notifications/service";
import type { AlertBook } from "./book";

/** Sends an event to the channels that asked for its kind, or to one of them. */
export type Tell = (event: PanelEvent, to?: { channelId: string }) => void;

/** A disk, and the server it is on. */
export type ServerDisk = LinkHealth["disks"][number] & { server: string; serverName: string };

/** Told at once, whatever the time of the daily look: past these, there is little time left to act. */
const LEVELS = [95, 90];
/** How far under a level a disk has to be again for that level to be worth telling a second time. */
const MARGIN = 5;
/** The daily look tells of a disk again once it has filled up by this many points, or after this long. */
const GROWTH = 3;
const REMIND_AFTER_MS = 7 * 24 * 60 * 60_000;
/** Each look comes a moment after its time, which must not put a reminder off to the next day. */
const GIVE_OR_TAKE_MS = 10 * 60_000;

const percentOf = ({ usedBytes, totalBytes }: ServerDisk): number =>
  totalBytes > 0 ? (usedBytes / totalBytes) * 100 : 0;

const gigabytes = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

const describe = (disk: ServerDisk): string =>
  `${gigabytes(disk.usedBytes)} of ${gigabytes(disk.totalBytes)} used on ${disk.path}`;

/** Tells the channels that follow disks, those that only want to hear of a fuller one aside. */
function tellOf(deps: AppDeps, tell: Tell, disk: ServerDisk, level: number, since: number): void {
  const percent = percentOf(disk);
  for (const channel of channels.listChannels(deps.db)) {
    if (percent < eventsOf(channel).diskUsage.minPercent) {
      continue;
    }
    tell(
      {
        id: `disk-full:${disk.server}:${disk.path}:${level}:${since}`,
        name: "diskUsage",
        title: `A disk of ${disk.serverName} is ${percent.toFixed(0)}% full`,
        body: `${describe(disk)}. Once it is full, databases stop writing and nothing can be deployed or backed up.`,
      },
      { channelId: channel.id },
    );
  }
}

const idOf = ({ server, path }: ServerDisk, level: number): string => `${server}/disk/${path}/${level}`;

/**
 * Tells as soon as a disk goes past a level, once until it has come well back under it. One that a server
 * could not measure this time has not gone: what was told of it still stands.
 */
export function watchDisks(
  deps: AppDeps,
  book: AlertBook,
  servers: readonly string[],
  disks: readonly ServerDisk[],
  tell: Tell,
): void {
  const measured = new Set(disks.flatMap((disk) => LEVELS.map((level) => idOf(disk, level))));
  for (const server of servers) {
    book.keepAll(`${server}/disk/`, measured);
  }
  for (const disk of disks) {
    const percent = percentOf(disk);
    let told = false;
    for (const level of LEVELS) {
      const id = idOf(disk, level);
      if (percent < level) {
        if (percent > level - MARGIN) {
          book.keep(id);
        }
        continue;
      }
      if (book.wrong(id, 0)) {
        // The highest level it went past says it all.
        if (!told) {
          tellOf(deps, tell, disk, level, book.since(id));
        }
        book.told(id);
      }
      told = true;
    }
  }
}

const placeOf = ({ server, path }: ServerDisk): string => `${server}:${path}`;

/** Whether a channel already knows: the same disks, about as full, and not so long ago. */
function isKnown(told: DiskTold | null, full: readonly ServerDisk[], now: number): boolean {
  return (
    told !== null &&
    now - told.at < REMIND_AFTER_MS - GIVE_OR_TAKE_MS &&
    full.every((disk) => percentOf(disk) < (told.percents[placeOf(disk)] ?? 0) + GROWTH)
  );
}

/**
 * The look at the disks each channel asked for, at its own time and from its own level. A disk that stays
 * as full as it was is not told of every day.
 */
export function reportDisks(deps: AppDeps, disks: readonly ServerDisk[], tell: Tell): void {
  const now = deps.now();
  for (const channel of channels.listChannels(deps.db)) {
    const { diskUsage } = eventsOf(channel);
    if (!diskUsage.enabled) {
      continue;
    }
    const last = channel.lastDiskCheckAt?.getTime() ?? channel.createdAt.getTime();
    const next = nextCronOccurrence(parseCron(diskUsage.cron), last);
    if (next === null || next > now) {
      continue;
    }
    channels.updateChannel(deps.db, channel.id, { lastDiskCheckAt: new Date(now) });
    const full = disks
      .filter((disk) => percentOf(disk) >= diskUsage.minPercent)
      .sort((a, b) => percentOf(b) - percentOf(a));
    const [first] = full;
    if (first === undefined) {
      // One that comes and goes around the level is not told of each time.
      const emptied = disks.every((disk) => percentOf(disk) < diskUsage.minPercent - GROWTH);
      if (channel.diskTold !== null && disks.length > 0 && emptied) {
        channels.updateChannel(deps.db, channel.id, { diskTold: null });
      }
      continue;
    }
    if (isKnown(channel.diskTold, full, now)) {
      continue;
    }
    const percents = Object.fromEntries(full.map((disk) => [placeOf(disk), percentOf(disk)]));
    channels.updateChannel(deps.db, channel.id, { diskTold: { at: now, percents } });
    const line = (disk: ServerDisk) =>
      `${disk.serverName}: ${percentOf(disk).toFixed(0)}%, ${describe(disk)}`;
    tell(
      {
        id: `disk:${channel.id}:${next}`,
        name: "diskUsage",
        title:
          full.length === 1
            ? `Disk usage at ${percentOf(first).toFixed(0)}% on ${first.serverName}`
            : `${full.length} disks are over ${diskUsage.minPercent}%`,
        body: [
          ...(full.length === 1 ? [describe(first)] : full.map(line)),
          `The next message is for ${GROWTH} points more, or in a week.`,
        ].join("\n"),
      },
      { channelId: channel.id },
    );
  }
}
