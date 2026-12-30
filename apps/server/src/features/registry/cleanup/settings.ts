import type { RegistryCleanupRun, RegistryCleanupState } from "@opsifier/contract";
import type { AppDeps } from "../../../core/context";
import type { LinkHealth } from "../../../core/link/protocol";
import { saveServiceSpec } from "../../services/repo";
import type { ServiceTarget } from "../../services/service";
import { listRegistries, type RegistryRecord, requireRegistry } from "../record";
import { isHeldAt, type StoredCleanup } from "../spec";
import type { Version } from "./versions";

export const REGISTRY_CLEANUP_ACTION = "registry.cleanup";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** From this hour of the day, in UTC, registries go by their rules. */
const NIGHT_HOUR = 3;
/** How many nights are looked back on to tell what is usual. */
const NIGHTS_KEPT = 14;
/** After as many days in a row without a clean-up, somebody has to hear of it. */
const DAYS_BEFORE_WORD = 3;

/** Changes them as they are saved now. Reads and writes in one go: nothing may come in between. */
export function changeCleanup(
  deps: Pick<AppDeps, "db" | "now">,
  target: ServiceTarget,
  change: (cleanup: StoredCleanup) => StoredCleanup,
): void {
  const { spec } = requireRegistry(deps, target);
  const registry = { ...spec.registry, cleanup: change(spec.registry.cleanup) };
  saveServiceSpec(
    deps.db,
    target.projectName,
    target.serviceName,
    { ...spec, registry },
    new Date(deps.now()),
  );
}

export const stateOf = ({
  rules,
  untaggedDays,
  accepted,
  stopped,
}: Pick<StoredCleanup, "rules" | "untaggedDays" | "accepted" | "stopped">): RegistryCleanupState => {
  if (rules.length === 0 && untaggedDays === null) {
    return "off";
  }
  return stopped ? "stopped" : accepted === null ? "waiting" : "on";
};

export const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

const nightOf = (at: number): number => at - (at % DAY_MS) + NIGHT_HOUR * HOUR_MS;

/** Whether the hour of the day to clean up has come. It may be long past, when the server was off then. */
export const isNight = (at: number): boolean => at >= nightOf(at);

type Cleaned = Pick<RegistryRecord, "spec">;

/** When it next goes by its rules: now, if it has not today and the hour has come. Null for never. */
export function nextRunAt({ spec }: Cleaned, now: number): number | null {
  const { cleanup, heldUntil } = spec.registry;
  if (spec.stopped || stateOf(cleanup) !== "on") {
    return null;
  }
  if (heldUntil !== null && isHeldAt(spec.registry, now)) {
    // A copy is taking its place, and goes on with it.
    return Date.parse(heldUntil);
  }
  return cleanup.day === dayOf(now) ? nightOf(now) + DAY_MS : Math.max(now, nightOf(now));
}

export const isDue = (record: Cleaned, now: number): boolean => nextRunAt(record, now) === now;

/** Any night may take away as many versions as this. */
const ALWAYS_USUAL = 50;
/** And as many times what is sent on a day, or was taken away on the busiest of the last nights. */
const TIMES_USUAL = 3;
const DAYS_LOOKED_AT = 7;

type Past = Pick<StoredCleanup, "day" | "skippedDays">;

/** How many days' worth is to leave at once. */
const daysAt = ({ day, skippedDays }: Past, now: number): number =>
  Math.max(1, (day === null ? 1 : (Date.parse(dayOf(now)) - Date.parse(day)) / DAY_MS) + skippedDays);

type Images = ReadonlyArray<{ versions: ReadonlyArray<Pick<Version, "pushedAt">> }>;

/** The most that may leave at once without anybody looking at it, by what comes in and what left before. */
export function usualAtMost(
  images: Images,
  { nights, ...past }: Past & Pick<StoredCleanup, "nights">,
  now: number,
): number {
  const since = now - DAYS_LOOKED_AT * DAY_MS;
  const sent = images
    .flatMap(({ versions }) => versions)
    .filter(({ pushedAt }) => pushedAt !== null && Date.parse(pushedAt) >= since).length;
  const usual = Math.max(sent / DAYS_LOOKED_AT, ...nights) * daysAt(past, now);
  return Math.max(ALWAYS_USUAL, TIMES_USUAL * usual);
}

/**
 * Whether far more would leave than what comes in explains. Then something else has changed, such as a server
 * that is no longer one of the panel's, with everything it runs, or a clock that jumped.
 */
export const isUnusual = (
  leaving: number,
  images: Images,
  past: Past & Pick<StoredCleanup, "nights">,
  now: number,
): boolean => leaving > usualAtMost(images, past, now);

/**
 * The same for what has no tag, counted apart. There can be years of it the first time, so what there was when
 * somebody agreed may go on top of what is usual.
 */
export function isUnusualUntagged(
  leaving: number,
  {
    untaggedNights,
    untaggedAgreed,
    ...past
  }: Past & Pick<StoredCleanup, "untaggedNights" | "untaggedAgreed">,
  now: number,
): boolean {
  const usual = Math.max(0, ...untaggedNights) * daysAt(past, now);
  return leaving > untaggedAgreed + Math.max(ALWAYS_USUAL, TIMES_USUAL * usual);
}

/** What a run leaves behind. One that somebody asked for says nothing of what a night usually takes away. */
export function afterRun(cleanup: StoredCleanup, run: RegistryCleanupRun, atNight: boolean): StoredCleanup {
  const wasDone = run.outcome === "cleaned" || run.outcome === "nothing";
  const next = { ...cleanup, last: run, stopped: run.outcome === "stopped" };
  if (wasDone) {
    const noted = (count: number, before: readonly number[]): number[] =>
      atNight ? [count, ...before].slice(0, NIGHTS_KEPT) : [...before];
    return {
      ...next,
      skippedDays: 0,
      nights: noted(run.versions, cleanup.nights),
      untaggedNights: noted(Math.max(0, run.untagged - cleanup.untaggedAgreed), cleanup.untaggedNights),
      untaggedAgreed: Math.max(0, cleanup.untaggedAgreed - run.untagged),
    };
  }
  return { ...next, skippedDays: cleanup.skippedDays + (atNight && run.outcome !== "stopped" ? 1 : 0) };
}

type Stalled = LinkHealth["stalledCleanups"][number];

/** The registries of this server that wait for somebody, or have not cleaned up for days. */
export const listStalled = (deps: Pick<AppDeps, "db">): Stalled[] =>
  listRegistries(deps).flatMap(({ projectName, name, spec }): Stalled[] => {
    const { cleanup } = spec.registry;
    const state = stateOf(cleanup);
    if (state === "stopped") {
      const { versions = 0, untagged = 0 } = cleanup.last ?? {};
      return [{ projectName, name, reason: "unusual", count: versions + untagged }];
    }
    return state === "on" && !spec.stopped && cleanup.skippedDays >= DAYS_BEFORE_WORD
      ? [{ projectName, name, reason: "skipped", count: cleanup.skippedDays }]
      : [];
  });
