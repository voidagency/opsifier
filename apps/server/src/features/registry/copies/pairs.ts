import { z } from "zod";
import type { DbHandle } from "../../../core/db";
import { getSetting, putSetting } from "../../system/repo";

/**
 * Which registry copies which, by the ids of their services, as somebody decided it in this panel. A node
 * says what it runs and how that is doing, and not this: one that is no longer to be trusted would else be
 * let into the registry of another server by calling its own a copy of that one.
 */
const PAIRS_KEY = "registry_copies";

const storedPairs = z.record(z.string(), z.string());

/** By the id of the copy, the id of its original. One that is gone stays in here, and does no harm. */
export type Pairs = ReadonlyMap<string, string>;

export function readPairs(db: DbHandle): Pairs {
  const parsed = storedPairs.safeParse(getSetting(db, PAIRS_KEY));
  return new Map(parsed.success ? Object.entries(parsed.data) : []);
}

export function changePairs(db: DbHandle, now: Date, change: (pairs: Map<string, string>) => void): void {
  const pairs = new Map(readPairs(db));
  change(pairs);
  putSetting(db, PAIRS_KEY, Object.fromEntries(pairs), now);
}
