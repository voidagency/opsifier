import {
  type RegistryCleanupSettings,
  type RegistryKeep,
  type RegistryKeptFor,
  registryCleanupRuleCovers,
  registryPatternCovers,
} from "@opsifier/contract";
import type { StoredImage, Version } from "./versions";

const DAY_MS = 86_400_000;

/** A version that some rule covers, and what becomes of it. */
export interface Decision {
  image: string;
  version: Version;
  /** The rule that covers it, by its place in the list. */
  rule: number;
  /** Whether it is past what the rule keeps. */
  past: boolean;
  /** Why it stays all the same. Null for one that leaves, and for one its rule keeps. */
  keptFor: RegistryKeptFor | null;
}

export const leaves = ({ past, keptFor }: Decision): boolean => past && keptFor === null;

const latestBy =
  (date: (version: Version) => string | null) =>
  (one: Version, other: Version): number =>
    (date(other) ?? "").localeCompare(date(one) ?? "");
const byPush = latestBy(({ pushedAt }) => pushedAt);
const byBuild = latestBy(({ builtAt }) => builtAt);

/**
 * The last versions, by when they were sent and by when they were built. Images that were brought over from
 * another registry were all sent on one day, in any order, and only the second says which came last.
 */
function lastOf(versions: readonly Version[], count: number): Set<Version> {
  const sent = [...versions].sort(byPush);
  return new Set([...sent.slice(0, count), ...[...sent].sort(byBuild).slice(0, count)]);
}

/** Those of one image and one rule that are past what the rule keeps. */
function pastOf(versions: readonly Version[], keep: RegistryKeep, now: number): Set<Version> {
  switch (keep.type) {
    case "always":
      return new Set();
    case "days":
      return new Set(
        versions.filter(
          ({ pushedAt }) => pushedAt === null || now - Date.parse(pushedAt) > keep.days * DAY_MS,
        ),
      );
    case "latest": {
      const last = lastOf(versions, keep.count);
      return new Set(versions.filter((version) => !last.has(version)));
    }
  }
}

/** Whether a version was downloaded within these days, or may have been: one that was, with no date to it. */
const isWanted = ({ downloads, downloadedAt }: Version, days: number, now: number): boolean =>
  days > 0 && (downloadedAt === null ? downloads > 0 : now - Date.parse(downloadedAt) <= days * DAY_MS);

/**
 * Pure: what a set of rules makes of what a registry holds. The first rule that covers a version decides, and
 * one that no rule covers is not in the answer: it stays. In doubt a version stays as well.
 */
export function decide(
  images: readonly StoredImage[],
  { rules, production, downloadedDays }: RegistryCleanupSettings,
  isUsed: (image: string, version: Version) => boolean,
  now: number,
): Decision[] {
  return images.flatMap(({ name: image, versions }) => {
    const covered = new Map<number, Version[]>();
    for (const version of versions) {
      const rule = rules.findIndex((candidate) => registryCleanupRuleCovers(candidate, image, version.tag));
      if (rule !== -1) {
        const mine = covered.get(rule) ?? [];
        mine.push(version);
        covered.set(rule, mine);
      }
    }
    const inProduction = versions.filter(({ tag }) =>
      production.some((pattern) => registryPatternCovers(pattern, tag)),
    );
    const isInProduction = new Set(inProduction);
    const lastInProduction = lastOf(inProduction, 1);

    const reason = (version: Version): RegistryKeptFor | null => {
      if (isUsed(image, version)) {
        return "used";
      }
      if (lastInProduction.has(version)) {
        return "production";
      }
      if (isInProduction.has(version) && isWanted(version, downloadedDays, now)) {
        return "downloaded";
      }
      return version.pushedAt === null ? "undated" : null;
    };

    return [...covered].flatMap(([rule, mine]) => {
      const past = pastOf(mine, (rules[rule] as (typeof rules)[number]).keep, now);
      return mine.map((version): Decision => {
        const isPast = past.has(version);
        return { image, version, rule, past: isPast, keptFor: isPast ? reason(version) : null };
      });
    });
  });
}

/** `review-` of `review-12`, the `v` of `v2.1`, or all of `latest`. A commit such as `a1b2c3d` has none. */
const START = /^(?:[A-Za-z]+[._-]|[A-Za-z]+(?=\d[\d.]*(?:[_-]|$))|[A-Za-z]+$)/;

/** The pattern that takes in a tag and those that start as it does. `*` when that is in no common way. */
export function familyOf(tag: string): string {
  const start = START.exec(tag)?.[0];
  if (start === undefined) {
    return "*";
  }
  return start === tag ? tag : `${start}*`;
}
