import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { AppDeps } from "../../../core/context";
import { writeFileAtomic } from "../../../core/proxy";
import { findImages } from "../images-folder";
import type { RegistryRecord } from "../record";
import { goneIn, type Knowledge } from "./compare";

/**
 * Kept with the images, and so on the same disk and moved with them. A registry dates a version it copied from
 * the day of the copy: without this, one that takes the place of another would take its oldest for its latest.
 */
const LEDGER_FILE = ".opsifier-copy.json";

const moment = z.iso.datetime().nullable();
const storedNote = z.object({
  digest: z.string(),
  bytes: z.number().int().min(0),
  sentAt: moment,
  downloadedAt: moment,
  goneSince: moment.default(null),
});

const storedOwn = z.object({ digest: z.string(), sentAt: moment, differs: z.boolean() });

const storedLedger = z.object({
  /** The registry these are the versions of. */
  of: z.string(),
  images: z.record(z.string(), z.record(z.string(), storedNote)),
  /** When versions last left, and how many on each of the last days one did. */
  day: z.string().nullable().default(null),
  days: z.array(z.number().int().min(0)).default([]),
  /** Far more were to leave at once than this, the most that was usual that day: they wait for somebody. */
  stopped: z.number().min(0).nullable().default(null),
  /** What only the copy has, by image and tag as well. */
  own: z.record(z.string(), z.record(z.string(), storedOwn)).default({}),
});

export interface Ledger extends Knowledge {
  of: string;
  day: string | null;
  days: number[];
  stopped: number | null;
}

const toMaps = <T>(images: Record<string, Record<string, T>>): Map<string, Map<string, T>> =>
  new Map(Object.entries(images).map(([image, tags]) => [image, new Map(Object.entries(tags))]));

const toRecords = <T>(
  images: ReadonlyMap<string, ReadonlyMap<string, T>>,
): Record<string, Record<string, T>> =>
  Object.fromEntries([...images].map(([image, tags]) => [image, Object.fromEntries(tags)]));

export const newLedger = (of: string): Ledger => ({
  of,
  notes: new Map(),
  day: null,
  days: [],
  stopped: null,
  own: null,
});

/**
 * What a copy goes on with when it is given another original. What had left the former one leaves in its time
 * all the same, and what waited for somebody goes on waiting.
 */
export const carriedOver = (ledger: Ledger, of: string): Ledger => ({
  ...ledger,
  of,
  notes: goneIn(ledger.notes),
  own: null,
});

async function placeOf(
  deps: Pick<AppDeps, "config" | "docker">,
  record: RegistryRecord,
): Promise<string | null> {
  const images = await findImages(deps, record);
  return images === null || images.disk === null || images.disk === "missing"
    ? null
    : join(images.path, LEDGER_FILE);
}

/** Null when there is none, or none that can be read. */
export async function readLedger(
  deps: Pick<AppDeps, "config" | "docker" | "logger">,
  record: RegistryRecord,
): Promise<Ledger | null> {
  const place = await placeOf(deps, record);
  const text = place === null ? null : await readFile(place, "utf8").catch(() => null);
  if (text === null) {
    return null;
  }
  try {
    const { images, own, ...rest } = storedLedger.parse(JSON.parse(text));
    return { ...rest, notes: toMaps(images), own: toMaps(own) };
  } catch (error) {
    deps.logger.warn({ err: error, place }, "What a copy knew of its original can't be read");
    return null;
  }
}

/** Written only where the images are: where there are none yet, there is nothing to know about them. */
export async function writeLedger(
  deps: Pick<AppDeps, "config" | "docker">,
  record: RegistryRecord,
  { notes, own, ...rest }: Ledger,
): Promise<void> {
  const place = await placeOf(deps, record);
  if (place === null) {
    return;
  }
  const stored: z.input<typeof storedLedger> = {
    ...rest,
    images: toRecords(notes),
    own: toRecords(own ?? new Map()),
  };
  await writeFileAtomic(place, JSON.stringify(stored), 0o600);
}
