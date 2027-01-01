import { nextCronOccurrence, parseCron, type RegistryCleanupState } from "@opsifier/contract";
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
/** A cleanup that gives back less is no way out of a full disk. */
export const WORTH_BYTES = 1024 ** 3;

const percentOf = ({ usedBytes, totalBytes }: ServerDisk): number =>
  totalBytes > 0 ? (usedBytes / totalBytes) * 100 : 0;

const gigabytes = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/** What a disk is told as: the registry that has it to itself, or its server. */
const ownerOf = ({ registry, serverName }: ServerDisk): string =>
  registry === undefined ? serverName : `${registry.projectName}/${registry.name}`;

const describe = (disk: ServerDisk): string =>
  `${gigabytes(disk.usedBytes)} of ${gigabytes(disk.totalBytes)} used on ${disk.path}`;

/** A registry only grows until somebody says what leaves it. */
const REGISTRY_WAY_OUT: Record<RegistryCleanupState, (registry: string) => string> = {
  off: (registry) => `Nothing leaves ${registry} until somebody writes rules for it, on its Clean-up tab.`,
  waiting: (registry) =>
    `Nothing leaves ${registry} until somebody agrees to what its rules take away, on its Clean-up tab.`,
  stopped: (registry) =>
    `The clean-up of ${registry} has stopped: nothing leaves it until somebody looks at what its rules would take away and agrees to it, on its Clean-up tab.`,
  on: (registry) =>
    `Have the rules of ${registry} keep fewer versions, on its Clean-up tab, or give it a larger disk.`,
};

/**
 * What can be done about it, when that is known: old images are what fills most disks, and nothing removes them
 * until somebody turns that on.
 */
function wayOut(disks: readonly ServerDisk[]): string[] {
  const gives = disks.flatMap(({ serverName, cleanupBytes = 0 }) =>
    cleanupBytes < WORTH_BYTES ? [] : [`about ${Math.round(cleanupBytes / 1024 ** 3)} GB on ${serverName}`],
  );
  const cleanup =
    gives.length === 0
      ? []
      : [
          `The daily Docker cleanup is off, and would give back ${gives.join(", ")}: images and build cache that nothing uses any more. Turn it on under Settings, General.`,
        ];
  const registries = disks.flatMap((disk) =>
    disk.registry === undefined ? [] : [REGISTRY_WAY_OUT[disk.registry.cleanup](ownerOf(disk))],
  );
  return [...cleanup, ...registries];
}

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
        title: `${disk.registry === undefined ? "A" : "The"} disk of ${ownerOf(disk)} is ${percent.toFixed(0)}% full`,
        body: [
          `${describe(disk)}. Once it is full, ${
            disk.registry === undefined
              ? "databases stop writing and nothing can be deployed or backed up"
              : "no image can be sent there any more, by a build or by anyone"
          }.`,
          ...wayOut([disk]),
        ].join("\n"),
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

/**
 * What a channel was told that still stands: of a disk that only comes and goes around its level, and of one that
 * nobody can say how full it is that day, or ever again. One that was well emptied is news once it fills up.
 */
function stillTold(told: DiskTold | null, disks: readonly ServerDisk[], emptied: number): DiskTold | null {
  const measured = new Map(disks.map((disk) => [placeOf(disk), percentOf(disk)]));
  const percents = Object.entries(told?.percents ?? {}).filter(
    ([place]) => (measured.get(place) ?? emptied) >= emptied,
  );
  return told === null || percents.length === 0 ? null : { ...told, percents: Object.fromEntries(percents) };
}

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
    const told = stillTold(channel.diskTold, disks, diskUsage.minPercent - GROWTH);
    channels.updateChannel(deps.db, channel.id, { lastDiskCheckAt: new Date(now), diskTold: told });
    const full = disks
      .filter((disk) => percentOf(disk) >= diskUsage.minPercent)
      .sort((a, b) => percentOf(b) - percentOf(a));
    const [first] = full;
    if (first === undefined || isKnown(told, full, now)) {
      continue;
    }
    const percents = {
      ...told?.percents,
      ...Object.fromEntries(full.map((disk) => [placeOf(disk), percentOf(disk)])),
    };
    channels.updateChannel(deps.db, channel.id, { diskTold: { at: now, percents } });
    const line = (disk: ServerDisk) => `${ownerOf(disk)}: ${percentOf(disk).toFixed(0)}%, ${describe(disk)}`;
    tell(
      {
        id: `disk:${channel.id}:${next}`,
        name: "diskUsage",
        title:
          full.length === 1
            ? `Disk usage at ${percentOf(first).toFixed(0)}% on ${ownerOf(first)}`
            : `${full.length} disks are over ${diskUsage.minPercent}%`,
        body: [
          ...(full.length === 1 ? [describe(first)] : full.map(line)),
          ...wayOut(full),
          `The next message is for ${GROWTH} points more, or in a week.`,
        ].join("\n"),
      },
      { channelId: channel.id },
    );
  }
}
