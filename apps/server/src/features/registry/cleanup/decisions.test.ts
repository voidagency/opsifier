import { type RegistryCleanupRule, registryCleanupSettings } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { storedCleanup } from "../spec";
import { describePlan, familiesOf, freedBy, listIdOf, nameOf, planOf } from "./plan";
import { decide, familyOf, leaves } from "./rules";
import { afterRun, isDue, isUnusual, isUnusualUntagged, nextRunAt, stateOf } from "./settings";
import { DAY, daysAgo, digestOf, NOW, settingsOf, versionOf } from "./testing";
import { Uses } from "./uses";
import type { Stock, StoredImage, Version } from "./versions";

const days = (tags: string, count: number, images = "*"): RegistryCleanupRule => ({
  images,
  tags,
  keep: { type: "days", days: count },
});
const latest = (tags: string, count: number, images = "*"): RegistryCleanupRule => ({
  images,
  tags,
  keep: { type: "latest", count },
});
const always = (tags: string, images = "*"): RegistryCleanupRule => ({
  images,
  tags,
  keep: { type: "always" },
});

const image = (versions: Version[], name = "team/site"): StoredImage => ({ name, versions });
const nobody = () => false;

/** The tags that leave, and why each of the others that its rule let go stays. */
function outcome(
  versions: Version[],
  settings: Parameters<typeof settingsOf>[0],
  isUsed: Parameters<typeof decide>[2] = nobody,
) {
  const decisions = decide([image(versions)], settingsOf(settings), isUsed, NOW);
  return {
    leaving: decisions.filter(leaves).map(({ version }) => version.tag),
    kept: Object.fromEntries(
      decisions.flatMap(({ version, keptFor }) => (keptFor === null ? [] : [[version.tag, keptFor]])),
    ),
  };
}

describe("what rules make of versions", () => {
  it("takes nothing away without a rule, nor what no rule covers", () => {
    const versions = [versionOf("review-1", 400), versionOf("1.0", 400)];
    expect(outcome(versions, {})).toEqual({ leaving: [], kept: {} });
    expect(outcome(versions, { rules: [days("review-*", 14)] }).leaving).toEqual(["review-1"]);
    expect(outcome(versions, { rules: [days("review-*", 14, "other/*")] }).leaving).toEqual([]);
  });

  it("keeps as many days as it says, to the moment", () => {
    const versions = [versionOf("a", 14), versionOf("b", 14, { pushedAt: daysAgo(14, NOW - 1) })];
    expect(outcome(versions, { rules: [days("*", 14)] }).leaving).toEqual(["b"]);
  });

  it("lets the first rule that covers a version decide alone", () => {
    const versions = [versionOf("review-keep", 90), versionOf("review-1", 90)];
    const rules = [always("review-keep"), days("review-*", 14), latest("*", 1)];
    expect(outcome(versions, { rules }).leaving).toEqual(["review-1"]);
    expect(outcome(versions, { rules: [days("review-*", 14), always("review-keep")] }).leaving).toEqual([
      "review-keep",
      "review-1",
    ]);
  });

  it("keeps the last ones of each image, counted among those the rule covers", () => {
    const versions = [1, 2, 3, 4].map((age) => versionOf(`1.${10 - age}`, age));
    const others = [versionOf("review-1", 0), versionOf("review-2", 0)];
    expect(outcome([...versions, ...others], { rules: [latest("1.*", 2)] }).leaving).toEqual(["1.7", "1.6"]);
  });

  it("counts as last what was built last as well, for images brought over on one day in any order", () => {
    const versions = [
      versionOf("1.1", 3, { builtAt: daysAgo(400) }),
      versionOf("1.2", 3.2, { builtAt: daysAgo(300) }),
      versionOf("1.3", 3.1, { builtAt: daysAgo(200) }),
    ];
    // 1.1 was sent last and 1.3 built last: neither can be told from the one that runs.
    expect(outcome(versions, { rules: [latest("1.*", 1)] }).leaving).toEqual(["1.2"]);
  });

  it("never takes away what a service uses, whatever its rule says", () => {
    const versions = [versionOf("review-1", 90), versionOf("review-2", 90)];
    const isUsed = (_: string, { tag }: Version) => tag === "review-1";
    expect(outcome(versions, { rules: [days("*", 14)] }, isUsed)).toEqual({
      leaving: ["review-2"],
      kept: { "review-1": "used" },
    });
  });

  it("never takes away the last version of production, however old", () => {
    const versions = [versionOf("version-1", 700), versionOf("version-2", 400), versionOf("review-1", 400)];
    expect(outcome(versions, { rules: [days("*", 14)], production: ["version-*"] })).toEqual({
      leaving: ["version-1", "review-1"],
      kept: { "version-2": "production" },
    });
  });

  it("keeps an older version of production while it is downloaded, and no other for that", () => {
    const versions = [
      versionOf("version-1", 300, { downloads: 4, downloadedAt: daysAgo(89) }),
      versionOf("version-2", 290, { downloads: 4, downloadedAt: daysAgo(91) }),
      versionOf("version-3", 280, { downloads: 4 }),
      versionOf("version-4", 270),
      versionOf("version-5", 260),
      versionOf("review-1", 300, { downloads: 9, downloadedAt: daysAgo(1) }),
    ];
    const settings = { rules: [days("*", 14)], production: ["version-*"] };
    expect(outcome(versions, settings)).toEqual({
      leaving: ["version-2", "version-4", "review-1"],
      // Downloaded, on a day nobody knows.
      kept: { "version-1": "downloaded", "version-3": "downloaded", "version-5": "production" },
    });
    expect(outcome(versions, { ...settings, downloadedDays: 0 }).kept).toEqual({ "version-5": "production" });
  });

  it("keeps what nobody knows the age of", () => {
    const versions = [versionOf("a", 0, { pushedAt: null, builtAt: null }), versionOf("b", 90)];
    expect(outcome(versions, { rules: [days("*", 14)] })).toEqual({
      leaving: ["b"],
      kept: { a: "undated" },
    });
  });
});

describe("the rules somebody writes", () => {
  const rule = (tags: string, keep: unknown = { type: "days", days: 14 }) =>
    registryCleanupSettings.safeParse({ rules: [{ images: "*", tags, keep }] }).success;

  it("take a tag or the start of one, and a length of time that is one", () => {
    expect(["*", "latest", "review-*", "v1.*", "1.2.0"].every((tags) => rule(tags))).toBe(true);
    expect(["", "a*b", "**", "-review*", "a b", "team/site"].some((tags) => rule(tags))).toBe(false);
    expect(rule("*", { type: "days", days: 0 })).toBe(false);
    expect(rule("*", { type: "latest", count: 0 })).toBe(false);
    expect(rule("*", { type: "sometimes" })).toBe(false);
  });

  it("are given nothing they did not ask for", () => {
    expect(registryCleanupSettings.parse({ rules: [] })).toEqual({
      rules: [],
      production: [],
      downloadedDays: 90,
      untaggedDays: null,
    });
  });
});

describe("the start of a tag", () => {
  it.each([
    ["review-12", "review-*"],
    ["feature_login", "feature_*"],
    ["v2.1", "v*"],
    ["build12", "build*"],
    ["build12-arm64", "build*"],
    ["latest", "latest"],
    ["1.2.0", "*"],
    ["a1b2c3d", "*"],
    ["f00dcafe12ab", "*"],
    ["_odd", "*"],
  ])("of %s is %s", (tag, family) => expect(familyOf(tag)).toBe(family));
});

describe("the room versions take", () => {
  /** Two versions on one base, and one of another image on the same. */
  const stock: Stock = {
    versions: 3,
    partial: false,
    pieces: [100, 10, 20, 40],
    leftovers: [],
    images: [
      image([
        versionOf("review-1", 30, { bytes: 110, pieces: [0, 1] }),
        versionOf("review-2", 1, { bytes: 120, pieces: [0, 2] }),
      ]),
      image([versionOf("review-3", 30, { bytes: 140, pieces: [0, 3] })], "team/other"),
    ],
  };
  const settings = settingsOf({ rules: [days("review-*", 14)] });
  const plan = planOf(stock, settings, new Uses(), NOW);

  it("is counted once for what they share, and given back when nothing else holds it", () => {
    expect(describePlan(stock, settings, plan)).toMatchObject({
      versions: 3,
      leavingTotal: 2,
      usedBytes: 170,
      leavingBytes: 250,
      freedBytes: 50,
      rules: [{ versions: 3, leaving: 2 }],
    });
    const everything = new Set(
      stock.images.flatMap(({ name, versions }) =>
        versions.map((version) => nameOf({ image: name, version })),
      ),
    );
    expect(freedBy(stock, everything)).toBe(170);
    expect(freedBy(stock, new Set())).toBe(0);
  });

  it("gives a list a name of its own, the same for the same versions and rules", () => {
    const id = listIdOf("shop/images", settings, plan);
    expect(listIdOf("shop/images", settings, planOf(stock, settings, new Uses(), NOW + 1))).toBe(id);
    expect(listIdOf("shop/others", settings, plan)).not.toBe(id);
    expect(listIdOf("shop/images", { ...settings, downloadedDays: 1 }, plan)).not.toBe(id);
    const later = planOf(stock, settings, new Uses(), NOW + 14 * DAY);
    expect(listIdOf("shop/images", settings, later)).not.toBe(id);
  });

  it("shows how the tags start, the most common way first", () => {
    const tags = [versionOf("latest", 1), versionOf("1.0", 9), versionOf("2.0", 8), versionOf("3.0", 7)];
    const { families } = familiesOf({ ...stock, images: [...stock.images, image(tags, "team/third")] });
    expect(families.map(({ pattern, versions, images }) => [pattern, versions, images])).toEqual([
      ["review-*", 3, 2],
      ["latest", 1, 1],
      ["*", 3, 1],
    ]);
    expect(families[0]).toMatchObject({ bytes: 370, lastPushedAt: daysAgo(1) });
  });
});

describe("what servers tell each other", () => {
  const uses = new Uses();
  uses.need("registry.example.com/team/site", ["1.0", digestOf("other")]);
  uses.need("team/any", null);

  it("names no image, no tag and no digest", () => {
    const told = JSON.stringify(uses.list());
    expect(told).not.toMatch(/team|site|1\.0|sha256/);
    expect(new Uses(uses.list()).list()).toEqual(uses.list());
  });

  it("is known again by a tag, a digest, or one of the images a version holds", () => {
    const heard = new Uses(uses.list());
    const name = "registry.example.com/team/site";
    expect(heard.has(name, versionOf("1.0", 1))).toBe(true);
    expect(heard.has(name, versionOf("2.0", 1))).toBe(false);
    expect(heard.has(name, versionOf("2.0", 1, { digest: digestOf("other") }))).toBe(true);
    expect(heard.has(name, versionOf("2.0", 1, { manifests: [digestOf("arm"), digestOf("other")] }))).toBe(
      true,
    );
    expect(heard.has("team/any", versionOf("2.0", 1))).toBe(true);
    expect(heard.has("team/site", versionOf("1.0", 1))).toBe(false);
  });
});

describe("the nights", () => {
  const accepted = { at: daysAgo(3), by: "someone@example.com" };
  const cleanup = storedCleanup.parse({ rules: [days("*", 14)], accepted, day: "2026-06-14" });
  const record = (overrides: Partial<typeof cleanup> = {}, stopped = false) =>
    ({ spec: { stopped, registry: { cleanup: { ...cleanup, ...overrides } } } }) as Parameters<
      typeof isDue
    >[0];
  const at = (time: string) => Date.parse(`2026-06-15T${time}:00.000Z`);

  it("start at three, last until it is done, and come once a day", () => {
    expect(isDue(record(), at("02:59"))).toBe(false);
    expect(nextRunAt(record(), at("02:59"))).toBe(at("03:00"));
    expect(isDue(record(), at("03:00"))).toBe(true);
    expect(isDue(record(), at("23:30"))).toBe(true);
    expect(isDue(record({ day: "2026-06-15" }), at("23:30"))).toBe(false);
    expect(nextRunAt(record({ day: "2026-06-15" }), at("23:30"))).toBe(at("03:00") + DAY);
  });

  it("wait for somebody to agree, and for a registry that runs", () => {
    expect(stateOf(record({ rules: [] }).spec.registry.cleanup)).toBe("off");
    expect(stateOf(record({ rules: [], untaggedDays: 0 }).spec.registry.cleanup)).toBe("on");
    expect(stateOf(record({ accepted: null }).spec.registry.cleanup)).toBe("waiting");
    expect(stateOf(record({ stopped: true }).spec.registry.cleanup)).toBe("stopped");
    for (const one of [record({ accepted: null }), record({ stopped: true }), record({}, true)]) {
      expect(nextRunAt(one, at("04:00"))).toBeNull();
    }
  });

  it("take away what comes in, and stop before far more than that", () => {
    const sentLately = (count: number) => ({
      images: [image(Array.from({ length: count }, (_, index) => versionOf(`review-${index}`, index % 7)))],
    });
    const lastNight = { day: "2026-06-14", nights: [], skippedDays: 0 };
    // Fifty is never too many. Past that, three times what a day brings: 210 a week are 30 a day.
    expect(isUnusual(50, sentLately(0).images, lastNight, NOW)).toBe(false);
    expect(isUnusual(51, sentLately(0).images, lastNight, NOW)).toBe(true);
    expect(isUnusual(90, sentLately(210).images, lastNight, NOW)).toBe(false);
    expect(isUnusual(91, sentLately(210).images, lastNight, NOW)).toBe(true);
    // Three days without a clean-up leave three times as much to do.
    expect(isUnusual(270, sentLately(210).images, { ...lastNight, day: "2026-06-12" }, NOW)).toBe(false);
    expect(isUnusual(270, sentLately(210).images, { ...lastNight, skippedDays: 2 }, NOW)).toBe(false);
    expect(isUnusual(300, sentLately(0).images, { ...lastNight, nights: [3, 100, 4] }, NOW)).toBe(false);
  });

  it("count apart what has no tag, of which as much may go as there was when somebody agreed", () => {
    const lastNight = { day: "2026-06-14", untaggedNights: [], untaggedAgreed: 0, skippedDays: 0 };
    expect(isUnusualUntagged(50, lastNight, NOW)).toBe(false);
    expect(isUnusualUntagged(51, lastNight, NOW)).toBe(true);
    expect(isUnusualUntagged(950, { ...lastNight, untaggedAgreed: 900 }, NOW)).toBe(false);
    expect(isUnusualUntagged(951, { ...lastNight, untaggedAgreed: 900 }, NOW)).toBe(true);
    // Three times the busiest of the last nights, and as many more after three days without one.
    expect(isUnusualUntagged(90, { ...lastNight, untaggedNights: [2, 30] }, NOW)).toBe(false);
    expect(isUnusualUntagged(91, { ...lastNight, untaggedNights: [2, 30] }, NOW)).toBe(true);
    expect(isUnusualUntagged(270, { ...lastNight, untaggedNights: [30], skippedDays: 2 }, NOW)).toBe(false);
  });

  it("are remembered, and those that could not be are counted", () => {
    const run = { at: daysAgo(0), versions: 4, untagged: 9, freedBytes: 0, silent: { count: 0, names: [] } };
    const skipped = afterRun(cleanup, { ...run, outcome: "skipped" }, true);
    expect(skipped).toMatchObject({ skippedDays: 1, nights: [], stopped: false });
    expect(afterRun(skipped, { ...run, outcome: "failed" }, true).skippedDays).toBe(2);
    // Somebody asked for that one, and saw it fail.
    expect(afterRun(skipped, { ...run, outcome: "failed" }, false).skippedDays).toBe(1);
    expect(afterRun(skipped, { ...run, outcome: "cleaned" }, true)).toMatchObject({
      skippedDays: 0,
      nights: [4],
      untaggedNights: [9],
    });
    const asked = afterRun({ ...cleanup, untaggedAgreed: 20 }, { ...run, outcome: "cleaned" }, false);
    expect(asked).toMatchObject({ nights: [], untaggedNights: [], untaggedAgreed: 11 });
    // What there was when somebody agreed says nothing of what a night usually takes away.
    expect(afterRun(asked, { ...run, untagged: 30, outcome: "cleaned" }, true)).toMatchObject({
      untaggedNights: [19],
      untaggedAgreed: 0,
    });
    expect(afterRun(cleanup, { ...run, outcome: "stopped" }, true)).toMatchObject({
      stopped: true,
      skippedDays: 0,
    });
  });
});
