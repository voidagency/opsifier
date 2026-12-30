import { createHash } from "node:crypto";
import {
  MAX_REGISTRY_LISTED_VERSIONS,
  type RegistryCleanupList,
  type RegistryCleanupSettings,
  type RegistryLeavingVersion,
  type RegistryTagFamilies,
} from "@opsifier/contract";
import { keyOfNamed } from "../manifests";
import { isPast } from "./leftovers";
import { type Decision, decide, familyOf, leaves } from "./rules";
import type { Uses } from "./uses";
import { type Leftover, roomOf, type Stock, type Version } from "./versions";

/** What one set of rules makes of a registry at one moment. */
export interface Plan {
  covered: readonly Decision[];
  leaving: readonly Decision[];
  /** What no tag names and has had its time. */
  untagged: readonly Leftover[];
}

/** A version as it was looked at: the same tag sent again since is another. */
export const nameOf = ({ image, version }: Pick<Decision, "image" | "version">): string =>
  `${image}:${version.tag}@${version.digest}`;

export function planOf(
  { images, leftovers }: Pick<Stock, "images" | "leftovers">,
  settings: RegistryCleanupSettings,
  uses: Uses,
  now: number,
): Plan {
  const covered = decide(images, settings, (image, version) => uses.has(image, version), now);
  const { untaggedDays } = settings;
  const isUsed = ({ image, digest, held }: Leftover): boolean =>
    uses.has(image, { tag: digest, digest, manifests: held });
  return {
    covered,
    leaving: covered.filter(leaves),
    untagged:
      untaggedDays === null ? [] : leftovers.filter((one) => isPast(one, untaggedDays, now) && !isUsed(one)),
  };
}

/** All that is on a plan, by name. */
export const namesOn = ({ leaving, untagged }: Pick<Plan, "leaving" | "untagged">): Set<string> =>
  new Set([...leaving.map(nameOf), ...untagged.map(keyOfNamed)]);

/** The room all of this gives back once it is gone: what nothing else in the registry is made of. */
export function freedBy(stock: Stock, gone: ReadonlySet<string>): number {
  const all: Array<Pick<Version, "pieces">> = [...stock.leftovers];
  const staying: Array<Pick<Version, "pieces">> = stock.leftovers.filter((one) => !gone.has(keyOfNamed(one)));
  for (const { name: image, versions } of stock.images) {
    for (const version of versions) {
      all.push(version);
      if (!gone.has(nameOf({ image, version }))) {
        staying.push(version);
      }
    }
  }
  return roomOf(stock, all) - roomOf(stock, staying);
}

const digestOf = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 22);

/** The same for the same rules, wherever they were read. */
export const fingerprintOfSettings = ({
  rules,
  production,
  downloadedDays,
  untaggedDays,
}: RegistryCleanupSettings): string =>
  digestOf([
    rules.map(({ images, tags, keep }) => [
      images,
      tags,
      keep.type,
      keep.type === "days" ? keep.days : keep.type === "latest" ? keep.count : null,
    ]),
    production,
    downloadedDays,
    untaggedDays,
  ]);

/** Names what rules take away from one registry. */
export const listIdOf = (registry: string, settings: RegistryCleanupSettings, plan: Plan): string =>
  digestOf([registry, fingerprintOfSettings(settings), [...namesOn(plan)].sort()]);

const listed = ({ image, version, rule }: Decision): RegistryLeavingVersion => ({
  image,
  tag: version.tag,
  bytes: version.bytes,
  pushedAt: version.pushedAt,
  downloadedAt: version.downloadedAt,
  rule,
});

/** By image, and the oldest first. */
const inOrder = (one: Decision, other: Decision): number =>
  one.image.localeCompare(other.image, "en") ||
  (one.version.pushedAt ?? "").localeCompare(other.version.pushedAt ?? "") ||
  one.version.tag.localeCompare(other.version.tag, "en");

/** By image, and first what has had no tag for longest. */
const longestFirst = (one: Leftover, other: Leftover): number =>
  one.image.localeCompare(other.image, "en") ||
  one.since.localeCompare(other.since) ||
  one.sentAt.localeCompare(other.sentAt) ||
  one.digest.localeCompare(other.digest);

const sizeOf = (several: ReadonlyArray<{ bytes: number }>): number =>
  several.reduce((sum, { bytes }) => sum + bytes, 0);

/** A plan as somebody is shown it. */
export function describePlan(
  stock: Stock,
  { rules }: RegistryCleanupSettings,
  plan: Plan,
): Omit<RegistryCleanupList, "id" | "silent"> {
  const { covered, leaving, untagged } = plan;
  const { leftovers } = stock;
  const kept = [...covered].sort(inOrder).flatMap((decision) => {
    const { keptFor } = decision;
    return keptFor === null ? [] : [{ ...listed(decision), keptFor }];
  });
  return {
    status: "ready",
    versions: stock.versions,
    partial: stock.partial,
    leaving: [...leaving].sort(inOrder).slice(0, MAX_REGISTRY_LISTED_VERSIONS).map(listed),
    leavingTotal: leaving.length,
    kept: kept.slice(0, MAX_REGISTRY_LISTED_VERSIONS),
    keptTotal: kept.length,
    rules: rules.map((_, index) => {
      const mine = covered.filter(({ rule }) => rule === index);
      return { versions: mine.length, leaving: mine.filter(leaves).length };
    }),
    untagged: {
      leaving: [...untagged]
        .sort(longestFirst)
        .slice(0, MAX_REGISTRY_LISTED_VERSIONS)
        .map(({ image, digest, bytes, since, sentAt }) => ({ image, digest, bytes, since, sentAt })),
      leavingTotal: untagged.length,
      staying: leftovers.length - untagged.length,
      bytes: freedBy(stock, new Set(leftovers.map(keyOfNamed))),
    },
    usedBytes: roomOf(stock, [...stock.images.flatMap(({ versions }) => versions), ...leftovers]),
    leavingBytes: sizeOf(leaving.map(({ version }) => version)) + sizeOf(untagged),
    freedBytes: freedBy(stock, namesOn(plan)),
  };
}

/** As many ways to start as somebody can look through. */
const MOST_FAMILIES = 30;

/** How the tags of a registry start: the most common way first, and last those that start in none. */
export function familiesOf({
  images,
  versions,
}: Pick<Stock, "images" | "versions">): Extract<RegistryTagFamilies, { status: "ready" }> {
  const families = new Map<string, { images: Set<string>; versions: Version[] }>();
  for (const image of images) {
    for (const version of image.versions) {
      const pattern = familyOf(version.tag);
      const family = families.get(pattern) ?? { images: new Set(), versions: [] };
      family.images.add(image.name);
      family.versions.push(version);
      families.set(pattern, family);
    }
  }
  const isRest = (pattern: string) => Number(pattern === "*");
  return {
    status: "ready",
    images: images.length,
    versions,
    families: [...families]
      .sort(
        ([one, { versions: mine }], [other, { versions: theirs }]) =>
          isRest(one) - isRest(other) || theirs.length - mine.length || one.localeCompare(other, "en"),
      )
      .slice(0, MOST_FAMILIES)
      .map(([pattern, family]) => ({
        pattern,
        versions: family.versions.length,
        images: family.images.size,
        bytes: family.versions.reduce((sum, { bytes }) => sum + bytes, 0),
        lastPushedAt:
          family.versions
            .map(({ pushedAt }) => pushedAt)
            .filter((at) => at !== null)
            .sort()
            .at(-1) ?? null,
      })),
  };
}
