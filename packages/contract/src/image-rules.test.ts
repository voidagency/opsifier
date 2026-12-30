import { describe, expect, it } from "vitest";
import {
  imageRefPattern,
  imageTagTemplate,
  looksLikeVersion,
  matchRefPattern,
  type NamingRule,
  planRef,
  previewRules,
  type RepositoryRef,
  sortRefs,
  unknownTemplateWords,
} from "./image-rules";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const ref = (kind: RepositoryRef["kind"], name: string, commit = COMMIT): RepositoryRef => ({
  kind,
  name,
  commit,
});
const names = (rule: NamingRule, name: string) =>
  planRef([rule], ref(rule.on, name))?.names.map((planned) => planned.name) ?? null;
const messageOf = (schema: typeof imageRefPattern, value: string) => {
  const result = schema.safeParse(value);
  return result.success ? null : result.error.issues[0]?.message;
};

describe("matching a branch or a Git tag", () => {
  it.each([
    ["main", "main", {}],
    ["v{version}", "v1.2.3", { version: "1.2.3" }],
    ["v{version}", "v2", { version: "2" }],
    ["v{version}", "v1.2.3.4", { version: "1.2.3.4" }],
    ["{name}-v{version}", "part2-1-v1.1.1", { name: "part2-1", version: "1.1.1" }],
    ["{version}-r{name}", "3.4.1-r2", { version: "3.4.1", name: "2" }],
    ["{stage}{version}", "prod1.4.0", { stage: "prod", version: "1.4.0" }],
    ["chore/auto-{ticket}-{rest}", "chore/auto-812-fix-the-menu", { ticket: "812", rest: "fix-the-menu" }],
    ["feature/{name}", "feature/a/b", { name: "a/b" }],
    ["v{major}.{minor}", "v1.6", { major: "1", minor: "6" }],
    ["v{major}.{minor}.{patch}", "v1.16.20", { major: "1", minor: "16", patch: "20" }],
  ])("%s takes %s", (pattern, name, words) => {
    expect(matchRefPattern(pattern, name)).toEqual(words);
  });

  it.each([
    ["main", "maintenance"],
    // What a bare wildcard could never tell apart.
    ["v{version}", "vnext1.2.3"],
    ["v{version}", "v1.2.3-rc1"],
    ["v{version}", "v1.2."],
    ["v{version}", "v"],
    ["v{major}.{minor}", "v1.6.2"],
    ["v{major}.{minor}.{patch}", "v1.6"],
    ["feature/{name}", "feature/"],
  ])("%s leaves %s alone", (pattern, name) => {
    expect(matchRefPattern(pattern, name)).toBeNull();
  });

  it("never cuts a number in two", () => {
    expect(matchRefPattern("{name}{version}", "test12.4")).toEqual({ name: "test", version: "12.4" });
    expect(matchRefPattern("{name}{version}", "124")).toBeNull();
    expect(matchRefPattern("v{version}{rest}", "v1.2.3")).toBeNull();
    expect(matchRefPattern("v{version}{rest}", "v1.2.3-rc1")).toEqual({ version: "1.2.3", rest: "-rc1" });
  });

  it("answers at once on a name made to take long", () => {
    const pattern = "{a}-{b}-{c}-{d}-{e}-{f}x";
    const started = Date.now();
    expect(matchRefPattern(pattern, "-".repeat(255))).toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe("naming an image", () => {
  const tag = (pattern: string, ...tags: string[]): NamingRule => ({ on: "tag", pattern, tags });
  const branch = (pattern: string, ...tags: string[]): NamingRule => ({ on: "branch", pattern, tags });

  it.each([
    [tag("v{version}", "version-{version}"), "v1.2.3", ["version-1.2.3"]],
    [tag("v{version}", "{version}", "latest"), "v1.2.3", ["1.2.3", "latest"]],
    [tag("prod-v{version}", "prod-v-{version}"), "prod-v2.0", ["prod-v-2.0"]],
    [tag("dev-v-{version}", "version-dev-{version}"), "dev-v-1.0.4", ["version-dev-1.0.4"]],
    [tag("v.{version}", "version-.{version}"), "v.1.0.4", ["version-.1.0.4"]],
    [tag("{name}-v{version}", "{name}-version-{version}"), "part2-1-v1.1.1", ["part2-1-version-1.1.1"]],
    [tag("storybook-{version}", "{ref}"), "storybook-4.0", ["storybook-4.0"]],
    [branch("develop", "dev"), "develop", ["dev"]],
    [branch("auto/{name}", "auto-{name}"), "auto/812", ["auto-812"]],
    [branch("main", "latest", "{commit}"), "main", ["latest", "0123456789ab"]],
    // A slash, or anything else a name can't hold, becomes a dash.
    [branch("feature/{name}", "{ref}"), "feature/a+b/c", ["feature-a-b-c"]],
  ])("%j calls %s %j", (rule, name, expected) => {
    expect(names(rule, name)).toEqual(expected);
  });

  it("says which names are given once and which go from one image to the next", () => {
    const moves = (rule: NamingRule, name: string) =>
      Object.fromEntries(
        (planRef([rule], ref(rule.on, name))?.names ?? []).map((planned) => [planned.name, planned.moves]),
      );
    expect(moves(tag("v{version}", "version-{version}", "latest", "{commit}"), "v1.2")).toEqual({
      "version-1.2": false,
      latest: true,
      "0123456789ab": false,
    });
    // One number less than the Git tag has: every patch shares it.
    expect(
      moves(tag("v{major}.{minor}.{patch}", "{major}.{minor}.{patch}", "{major}.{minor}"), "v1.2.3"),
    ).toEqual({ "1.2.3": false, "1.2": true });
    // It still says which version it is, even though it leaves a word out.
    expect(moves(tag("{name}-v{version}", "version-{version}"), "site-v1.2")).toEqual({
      "version-1.2": false,
    });
    expect(moves(tag("production", "prod"), "production")).toEqual({ prod: true });
    expect(moves(branch("release/{version}", "release-{version}"), "release/2.1")).toEqual({
      "release-2.1": true,
    });
  });

  it("uses the first rule that takes the name, and only that one", () => {
    const rules = [tag("v{major}.{minor}", "short"), tag("v{version}", "long"), branch("{name}", "{name}")];
    expect(planRef(rules, ref("tag", "v1.6"))).toMatchObject({ rule: 0, names: [{ name: "short" }] });
    expect(planRef(rules, ref("tag", "v1.6.2"))).toMatchObject({ rule: 1, names: [{ name: "long" }] });
    expect(planRef(rules, ref("branch", "v1.6"))).toMatchObject({ rule: 2, names: [{ name: "v1.6" }] });
    expect(planRef(rules, ref("tag", "next"))).toBeNull();
  });

  it("leaves out a name that can't be used, and says so", () => {
    const long = `v${"1.".repeat(100)}1`;
    expect(planRef([tag("v{version}", "version-{version}", "latest")], ref("tag", long))).toEqual({
      rule: 0,
      names: [{ name: "latest", moves: true }],
      unusable: ["version-{version}"],
    });
  });

  it("recognises a version typed by hand", () => {
    const rules = [tag("v{version}", "version-{version}", "latest"), branch("main", "main-{commit}")];
    expect(looksLikeVersion(rules, "version-9.9")).toBe(true);
    expect(looksLikeVersion(rules, "main-0123456789ab")).toBe(true);
    expect(looksLikeVersion(rules, "main-test")).toBe(false);
    expect(looksLikeVersion(rules, "version-next")).toBe(false);
    expect(looksLikeVersion(rules, "latest")).toBe(false);
    expect(looksLikeVersion(rules, "prod")).toBe(false);
    // A rule that keeps the Git tag as it is would otherwise claim every name.
    expect(looksLikeVersion([tag("{name}", "{ref}")], "prod")).toBe(false);
    expect(looksLikeVersion([tag("{name}", "{ref}")], "v1.2.3")).toBe(true);
  });
});

describe("what a rule may say", () => {
  it.each(["main", "v{version}", "release/{name}", "{name}{version}", "v{major}.{minor}.{patch}", "{name}"])(
    "accepts %s",
    (pattern) => {
      expect(messageOf(imageRefPattern, pattern)).toBeNull();
    },
  );

  it.each([
    ["v*", /in place of \*/],
    ["v{Version}", /lowercase/],
    ["v{version", /in braces/],
    ["v{}", /in braces/],
    ["{version}-{version}", /once/],
    ["{one}{two}", /between/],
    ["{major}{minor}", /between/],
    ["{commit}", /names of the image/],
    ["a b", /branch or tag/],
    ["-v{version}", /branch or tag/],
    ["a..b", /branch or tag/],
    ["{a}.{b}.{c}.{d}.{e}.{f}.{g}", /At most|at most/],
  ])("refuses %s", (pattern, message) => {
    expect(messageOf(imageRefPattern, pattern)).toMatch(message);
  });

  it("refuses a name no registry would take, and words its pattern doesn't have", () => {
    expect(messageOf(imageTagTemplate, "version-{version}")).toBeNull();
    expect(messageOf(imageTagTemplate, "a/b")).toMatch(/letters, digits/);
    expect(messageOf(imageTagTemplate, "-{version}")).toMatch(/letters, digits/);
    expect(messageOf(imageTagTemplate, "{version")).toMatch(/in braces/);
    expect(unknownTemplateWords("v{version}", "{version}-{commit}-{ref}")).toEqual([]);
    expect(unknownTemplateWords("v{version}", "{name}-{version}")).toEqual(["name"]);
  });
});

describe("the preview", () => {
  const rules: NamingRule[] = [
    { on: "tag", pattern: "v{version}", tags: ["version-{version}"] },
    { on: "tag", pattern: "prod-{version}", tags: ["version-{version}"] },
    { on: "branch", pattern: "develop", tags: ["dev"] },
  ];

  it("puts the highest numbers first", () => {
    const refs = ["v1.9.0", "v1.10.0", "v1.2.0"].map((name) => ref("tag", name));
    expect(sortRefs([...refs, ref("branch", "main")]).map(({ name }) => name)).toEqual([
      "main",
      "v1.10.0",
      "v1.9.0",
      "v1.2.0",
    ]);
  });

  it("shows what each rule takes, what none does and what would clash", () => {
    const other = COMMIT.replace("0", "f");
    const preview = previewRules(rules, [
      ref("branch", "develop"),
      ref("branch", "main"),
      ref("tag", "v1.9.0"),
      ref("tag", "v1.10.0"),
      ref("tag", "prod-1.9.0", other),
      ref("tag", "prod-1.10.0"),
      ref("tag", "vnext"),
    ]);
    expect(preview.rules.map(({ takes }) => takes)).toEqual([2, 2, 1]);
    expect(preview.rules[0]?.latest.map(({ name, names: given }) => [name, given[0]?.name])).toEqual([
      ["v1.10.0", "version-1.10.0"],
      ["v1.9.0", "version-1.9.0"],
    ]);
    expect(preview.left).toEqual({
      branches: 1,
      tags: 1,
      examples: [ref("branch", "main"), ref("tag", "vnext")],
    });
    // The same commit under two Git tags is the same image: no clash.
    expect(preview.clashes).toEqual([{ name: "version-1.9.0", refs: ["v1.9.0", "prod-1.9.0"] }]);
  });
});
