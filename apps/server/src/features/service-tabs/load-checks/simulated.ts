import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { TestFolder } from "../site-tests/container";
import {
  type Answer,
  END_FILE,
  type LoadInput,
  type LoadResult,
  WATCHING_FILE,
  type WatchInput,
} from "./visitors";

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

/** What a simulated app takes for a page when nobody else asks, and how many a second one copy of it can make. */
const PAGE_MS = 62;
const PAGES_A_SECOND = 38;
/** What the same app gains with each copy more: a server is never shared for free. */
const SHARED = 0.93;

const tenth = (value: number): number => Math.round(value * 10) / 10;

/** A panel without Docker shows what a measure looks like: more copies, more pages a second. */
export async function simulateLoad(folder: TestFolder, input: LoadInput): Promise<void> {
  const file = join(folder.output, "load.json");
  if (await exists(file)) {
    return;
  }
  const able = PAGES_A_SECOND * (1 + (input.copies - 1) * SHARED) * (input.uncached ? 0.6 : 1);
  const perSecond = Math.min(able, (input.visitors * 1000) / PAGE_MS);
  const p50Ms = tenth((input.visitors * 1000) / perSecond);
  const requests = Math.round(perSecond * input.seconds);
  const shares = input.paths.map((_, index) =>
    Math.floor((requests + input.paths.length - 1 - index) / input.paths.length),
  );
  const result: LoadResult = {
    paths: [...input.paths],
    requests,
    failed: 0,
    perSecond: tenth(perSecond),
    p50Ms,
    p95Ms: tenth(p50Ms * 1.8),
    p99Ms: tenth(p50Ms * 2.6),
    failures: [],
    pages: input.paths.map((path, index) => ({
      path,
      requests: shares[index] ?? 0,
      failed: 0,
      p50Ms: tenth(p50Ms * (1 + index / 10)),
      p95Ms: tenth(p50Ms * 1.8 * (1 + index / 10)),
    })),
    startedAt: 0,
    endedAt: Number.MAX_SAFE_INTEGER,
    askerBusy: 0.1,
  };
  await writeFile(file, JSON.stringify(result));
}

/** A site with one copy goes away with it. With two, a visitor who was on the one that ended asks again. */
export async function simulateWatch(
  folder: TestFolder,
  { copies, pauseMs }: WatchInput,
  signal: AbortSignal,
): Promise<void> {
  const file = join(folder.output, "load.json");
  if (await exists(file)) {
    return;
  }
  const from = Date.now();
  await writeFile(join(folder.output, WATCHING_FILE), "");
  while (!(await exists(join(folder.input, END_FILE)))) {
    await sleep(20, undefined, { signal });
  }
  const lasted = Date.now() - from;
  const every = Math.max(1, pauseMs / 4);
  const answers: Answer[] = [];
  for (let after = 0; after <= lasted; after += every) {
    const share = after / Math.max(1, lasted);
    const isGood = copies > 1 ? true : share < 0.4 || share > 0.65;
    answers.push({ at: from + after, isGood, what: isGood ? "200" : "502" });
  }
  await writeFile(file, JSON.stringify({ answers }));
}
