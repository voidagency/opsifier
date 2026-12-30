import { setTimeout as sleep } from "node:timers/promises";
import type { AppDeps } from "../../../core/context";
import type { ServiceTarget } from "../../services/service";
import { datesIn } from "../copies/inherited";
import { askingAs, keyOf, type RegistryRecord, targetOf } from "../record";
import { findLeftovers } from "./leftovers";
import { Pieces, type Stock, takeStock } from "./versions";

/** Somebody who changes a rule and looks again sees what the same images make of it. */
const KEPT_MS = 2 * 60_000;
/** How long an answer waits for a reading that ends soon, before it says how far it is. */
const WORTH_WAITING_MS = 1500;

/** Everything a registry has, read now. With thousands of versions, how long that takes is worth knowing. */
export async function goThrough(
  deps: AppDeps,
  record: RegistryRecord,
  onRead?: (read: number, total: number) => void,
): Promise<Stock> {
  const startedAt = performance.now();
  const pieces = new Pieces();
  const read = await takeStock(askingAs(deps, record), {
    pieces,
    ...(onRead === undefined ? {} : { onRead }),
  });
  const dates = await datesIn(deps, record);
  const stock = {
    ...read,
    leftovers: await findLeftovers(deps, record, { pieces }),
    images: read.images.map((image) => ({
      ...image,
      versions: image.versions.map((version) => dates.ofVersion(image.name, version)),
    })),
  };
  const tookMs = Math.round(performance.now() - startedAt);
  const { images, versions, leftovers } = stock;
  deps.logger.info(
    { target: targetOf(record), images: images.length, versions, untagged: leftovers.length, tookMs },
    "Went through what a registry has",
  );
  return stock;
}

export interface Reading {
  /** In images. The total is null until it is known. */
  read: number;
  total: number | null;
  stock: Promise<Stock>;
}

/** What the registries of this server have, gone through once for all who ask within a while. */
export class Readings {
  private readonly held = new Map<string, { until: number; reading: Reading }>();

  constructor(private readonly deps: AppDeps) {}

  of(record: RegistryRecord): Reading {
    const key = keyOf(targetOf(record));
    const known = this.held.get(key);
    if (known !== undefined && this.deps.now() < known.until) {
      return known.reading;
    }
    const reading: Reading = {
      read: 0,
      total: null,
      stock: goThrough(this.deps, record, (read, total) => Object.assign(reading, { read, total })),
    };
    const entry = { until: Number.POSITIVE_INFINITY, reading };
    this.held.set(key, entry);
    reading.stock.then(
      () => {
        entry.until = this.deps.now() + KEPT_MS;
      },
      () => {
        // One that failed is worth nothing to the next to ask.
        if (this.held.get(key) === entry) {
          this.held.delete(key);
        }
      },
    );
    return reading;
  }

  forget(target: ServiceTarget): void {
    this.held.delete(keyOf(target));
  }
}

/** What was read, or null when that takes longer than an answer should. */
export const soon = ({ stock }: Reading): Promise<Stock | null> =>
  Promise.race([stock, sleep(WORTH_WAITING_MS, null, { ref: false })]);
