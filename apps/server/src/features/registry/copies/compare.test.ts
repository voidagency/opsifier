import { describe, expect, it } from "vitest";
import {
  bytesOf,
  goneFor,
  goneIn,
  type Held,
  heldIn,
  keyOfVersion,
  missingFrom,
  type Notes,
  noted,
  type OwnVersions,
  onlyIn,
  ownIn,
  type Past,
  tagsByImage,
} from "./compare";
import type { ListedVersion, Listing } from "./wire";

const DAY = 86_400_000;
const NOW = Date.parse("2026-06-15T12:00:00Z");
const daysAgo = (days: number): string => new Date(NOW - days * DAY).toISOString();

const version = (tag: string, change: Partial<ListedVersion> = {}): ListedVersion => ({
  tag,
  digest: `sha256:${tag}`,
  bytes: 100,
  sentAt: daysAgo(1),
  downloadedAt: null,
  ...change,
});

const listing = (images: Record<string, ListedVersion[]>): Listing => ({
  mark: "a",
  images: Object.entries(images).map(([name, versions]) => ({ name, versions })),
});

const NOTHING: Held = new Map();
const NO_NOTES: Notes = new Map();
const names = (versions: ReadonlyArray<{ image: string; tag: string }>) => versions.map(keyOfVersion);

describe("what a copy lacks", () => {
  it("is everything at first, the last to be sent first", () => {
    const original = listing({
      "team/site": [version("v1", { sentAt: daysAgo(9) }), version("v2", { sentAt: daysAgo(2) })],
      "team/api": [version("old", { sentAt: null }), version("v7", { sentAt: daysAgo(3) })],
    });
    const notes = noted(NO_NOTES, original, NOTHING, NOW);
    expect(names(missingFrom(NOTHING, notes))).toEqual([
      "team/site:v2",
      "team/api:v7",
      "team/site:v1",
      "team/api:old",
    ]);
  });

  it("is then what is new and what was sent again under the same tag", () => {
    const held = heldIn(listing({ site: [version("v1"), version("latest")] }));
    const original = listing({
      site: [version("v1"), version("latest", { digest: "sha256:other" }), version("v2")],
    });
    expect(names(missingFrom(held, noted(NO_NOTES, original, held, NOW)))).toEqual([
      "site:latest",
      "site:v2",
    ]);
  });

  it("weighs once what has several names, and nothing for what is there under another", () => {
    const held = heldIn(listing({ site: [version("v1", { bytes: 70 })] }));
    const same = { digest: "sha256:same", bytes: 40 };
    const original = listing({
      site: [
        version("v1"),
        version("stable", { digest: "sha256:v1" }),
        version("v2", same),
        version("latest", same),
      ],
    });
    const missing = missingFrom(held, noted(NO_NOTES, original, held, NOW));
    expect(missing).toHaveLength(3);
    expect(bytesOf(missing, held)).toBe(40);
  });

  it("is still known once the original is lost", () => {
    const original = listing({ site: [version("v1"), version("v2")] });
    const notes = noted(NO_NOTES, original, NOTHING, NOW);
    const held = heldIn(listing({ site: [version("v1")] }));
    expect(names(missingFrom(held, notes))).toEqual(["site:v2"]);
  });
});

describe("what left the original", () => {
  const both = listing({ site: [version("v1"), version("v2")] });
  const held = heldIn(both);
  const without = listing({ site: [version("v2")] });

  it("leaves the copy only after some days, counted from when it was first missed", () => {
    const before = noted(NO_NOTES, both, held, NOW);
    const missed = noted(before, without, held, NOW);
    const later = noted(missed, without, held, NOW + 6 * DAY);
    expect(goneFor(later, held, 7 * DAY, NOW + 6 * DAY)).toEqual([]);
    expect(goneFor(later, held, 7 * DAY, NOW + 7 * DAY)).toEqual([{ image: "site", tag: "v1" }]);
    expect(missingFrom(held, later)).toEqual([]);
  });

  it("starts over when it comes back", () => {
    const missed = noted(noted(NO_NOTES, both, held, NOW), without, held, NOW);
    const back = noted(missed, both, held, NOW + 3 * DAY);
    const again = noted(back, without, held, NOW + 5 * DAY);
    expect(goneFor(again, held, 7 * DAY, NOW + 8 * DAY)).toEqual([]);
    expect(goneFor(again, held, 7 * DAY, NOW + 12 * DAY)).toEqual([{ image: "site", tag: "v1" }]);
  });

  it("is forgotten once neither has it", () => {
    const missed = noted(noted(NO_NOTES, both, held, NOW), without, held, NOW);
    const after = noted(missed, without, heldIn(without), NOW + 8 * DAY);
    expect([...(after.get("site")?.keys() ?? [])]).toEqual(["v2"]);
  });

  it("leaves a copy that is given another original at the same time, unless that one has it", () => {
    const missed = noted(noted(NO_NOTES, both, held, NOW), without, held, NOW);
    const gone = goneIn(missed);
    expect([...gone].map(([image, tags]) => [image, [...tags.keys()]])).toEqual([["site", ["v1"]]]);
    const beside = (original: Listing) => {
      const own = ownIn(
        held,
        original,
        { notes: gone, own: null },
        { notes: missed, own: null, hadPlace: false },
      );
      const after = noted(gone, original, held, NOW + 3 * DAY, own);
      return [names(onlyIn(held, own)), names(goneFor(after, held, 7 * DAY, NOW + 7 * DAY))];
    };
    expect(beside(without)).toEqual([[], ["site:v1"]]);
    expect(beside(both)).toEqual([[], []]);
    // The new one has something older under the tag: this is the last there is, and stays until it is deleted.
    const older = version("v1", { digest: "sha256:older", sentAt: daysAgo(5) });
    expect(beside(listing({ site: [older, version("v2")] }))).toEqual([["site:v1"], []]);
    // Nothing had left the one it copied until then.
    expect(goneIn(noted(NO_NOTES, both, held, NOW)).size).toBe(0);
  });

  it("is not what never was in it", () => {
    const more = heldIn(listing({ site: [version("v1"), version("v2"), version("mine")] }));
    const own = ownIn(more, both, { notes: NO_NOTES, own: null });
    const notes = noted(NO_NOTES, both, more, NOW, own);
    expect(names(onlyIn(more, own))).toEqual(["site:mine"]);
    expect(goneFor(notes, more, 0, NOW + 30 * DAY)).toEqual([]);
  });

  it("is asked for by image", () => {
    const asked = [
      { image: "site", tag: "a" },
      { image: "api", tag: "b" },
      { image: "site", tag: "c" },
    ];
    expect(tagsByImage(asked)).toEqual(
      new Map([
        ["site", ["a", "c"]],
        ["api", ["b"]],
      ]),
    );
  });
});

describe("what only a copy has", () => {
  const sent = (tag: string, digest: string, days: number | null): ListedVersion =>
    version(tag, { digest: `sha256:${digest}`, sentAt: days === null ? null : daysAgo(days) });
  /** A registry that had the place, and what the one that took it has. */
  const mine = heldIn(
    listing({
      site: [
        sent("v1", "one", 9),
        sent("dev", "last", 1),
        sent("next", "older", 5),
        sent("edge", "undated", null),
        sent("stable", "named", 1),
        sent("late", "alone", 2),
      ],
    }),
  );
  const theirs = listing({
    site: [
      sent("v1", "one", 9),
      sent("dev", "former", 3),
      sent("next", "newer", 2),
      sent("edge", "other", 4),
      sent("stable", "another", 4),
      sent("v2", "named", 1),
    ],
  });
  const own = ownIn(mine, theirs, { notes: NO_NOTES, own: null });
  const notes = noted(NO_NOTES, theirs, mine, NOW, own);
  const tagsOf = (versions: OwnVersions) => [...(versions.get("site")?.keys() ?? [])];

  it("is what was sent to it later under the same tag, or when there is no telling, and what has no other", () => {
    expect(onlyIn(mine, own)).toEqual([
      { image: "site", tag: "dev", bytes: 100, digest: "sha256:last", sentAt: daysAgo(1), differs: true },
      { image: "site", tag: "edge", bytes: 100, digest: "sha256:undated", sentAt: null, differs: true },
      { image: "site", tag: "late", bytes: 100, digest: "sha256:alone", sentAt: daysAgo(2), differs: false },
    ]);
  });

  it("is neither replaced nor missing, and never leaves by itself", () => {
    expect(names(missingFrom(mine, notes))).toEqual(["site:v2", "site:next", "site:stable"]);
    const fewer = listing({ site: [sent("v1", "one", 9)] });
    const still = ownIn(mine, fewer, { notes, own });
    expect(names(onlyIn(mine, still))).toEqual(["site:dev", "site:late", "site:edge"]);
    const after = noted(notes, fewer, mine, NOW, still);
    expect(names(goneFor(after, mine, 0, NOW + 30 * DAY))).toEqual(["site:next", "site:stable"]);
  });

  it("goes by when it was sent to the registry it was copied from, and not by the day it was copied", () => {
    const known = noted(NO_NOTES, listing({ site: [sent("dev", "last", 4)] }), mine, NOW);
    const past = { notes: known, own: null, hadPlace: false };
    const four = ownIn(mine, theirs, { notes: NO_NOTES, own: null }, past);
    expect(tagsOf(four)).toEqual(["edge", "late"]);
    expect(tagsOf(ownIn(mine, theirs, { notes, own: four }))).toEqual(["edge", "late"]);
  });

  it("stays when its original gets something else under that tag, until it is deleted or is there as well", () => {
    const later = listing({ site: [sent("dev", "latest", 0), sent("late", "another", 0)] });
    const still = ownIn(mine, later, { notes, own });
    expect(onlyIn(mine, still).map(({ tag, differs }) => [tag, differs])).toEqual([
      ["dev", true],
      ["late", true],
      ["edge", false],
    ]);
    const deleted = heldIn(listing({ site: [sent("late", "alone", 2)] }));
    expect(tagsOf(ownIn(deleted, later, { notes, own: still }))).toEqual(["late"]);
    const there = listing({
      site: [sent("dev", "latest", 0), sent("late", "alone", 0), sent("kept", "last", 0)],
    });
    expect(tagsOf(ownIn(mine, there, { notes, own: still }))).toEqual(["edge"]);
  });

  it("is nothing that is only late: what its original has replaced", () => {
    const copied = noted(NO_NOTES, listing({ site: [sent("dev", "last", 1)] }), mine, NOW);
    expect(tagsOf(ownIn(mine, theirs, { notes: copied, own: new Map() }))).toEqual(["late"]);
  });

  it("is not what its former original had replaced, unless the one it has now is further behind", () => {
    // It was told of the second one, and copied the first until just now.
    const behind = heldIn(listing({ site: [sent("dev", "first", 0)] }));
    const told = noted(NO_NOTES, listing({ site: [sent("dev", "second", 2)] }), behind, NOW);
    const past = { notes: told, own: null, hadPlace: false };
    const ownBeside = (digest: string, days: number | null, about: Past = past) => {
      const there = listing({ site: [sent("dev", digest, days)] });
      return onlyIn(behind, ownIn(behind, there, { notes: NO_NOTES, own: null }, about));
    };
    expect([ownBeside("second", 2), ownBeside("second", null), ownBeside("third", 1)]).toEqual([[], [], []]);
    // Nobody else has it then. It was sent before what replaced it.
    expect(ownBeside("none", 3)).toMatchObject([{ digest: "sha256:first", sentAt: daysAgo(2) }]);
    // What it has may have been sent to it, since it had the place.
    expect(ownBeside("second", 2, { ...past, hadPlace: true })).toMatchObject([{ digest: "sha256:first" }]);
  });

  it("stays its own when it is given another original, whatever that one was sent since", () => {
    const now = listing({
      site: [sent("dev", "latest", 0), sent("late", "another", 0), sent("next", "newer", 2)],
    });
    const ownNow = (hadPlace: boolean) =>
      tagsOf(ownIn(mine, now, { notes: NO_NOTES, own: null }, { notes, own, hadPlace }));
    expect(ownNow(false)).toEqual(["v1", "dev", "edge", "stable", "late"]);
    // Once it has had the place, that was for everybody, and what came later replaced it.
    expect(ownNow(true)).toEqual(["v1", "edge", "stable"]);
  });
});
