import { describe, expect, it } from "vitest";
import { beyondReach, isNewer, widened } from "./versions";

describe("widening what a manifest allows", () => {
  it.each([
    ["^1.0", "2.1.3", "^2.1.3"],
    ["^1.0 || ^2.0", "3.0.0", "^3.0.0"],
    [">=1.2 <2", "2.0.0", "^2.0.0"],
    ["1.x", "2.0.0", "^2.0.0"],
    ["*", "2.0.0", "^2.0.0"],
    // An exact version was a choice, and stays one.
    ["1.2.3", "2.0.0", "2.0.0"],
    ["=1.2.3", "2.0.0", "2.0.0"],
    ["v1.2.3", "v2.0.0", "2.0.0"],
    // So is how much a tilde lets move.
    ["~1.2", "2.4.6", "~2.4"],
    ["~1.2.3", "2.4.6", "~2.4.6"],
    ["~1.2.3", "2.0.0-beta.1", "~2.0.0-beta.1"],
    ["~1.2 || ~1.4", "2.4.6", "^2.4.6"],
  ])("%s to allow %s becomes %s", (constraint, version, expected) => {
    expect(widened(constraint, version, "composer")).toBe(expected);
    expect(widened(constraint, version, "npm")).toBe(expected);
  });

  it("knows what an incomplete version means to each manager", () => {
    expect(widened("1.2", "2.4.6", "composer")).toBe("2.4.6");
    expect(widened("1.2", "2.4.6", "yarn")).toBe("^2.4.6");
    expect(widened("18", "19.1.0", "npm")).toBe("^19.1.0");
  });

  it.each([
    "git+https://github.com/acme/kit.git",
    "github:acme/kit#main",
    "acme/kit",
    "file:../kit",
    "npm:@acme/kit@^1.0.0",
    "workspace:*",
    "https://example.com/kit.tgz",
  ])("leaves %s alone, which follows no version", (constraint) => {
    expect(widened(constraint, "2.0.0", "npm")).toBeNull();
  });

  it("never writes something that is not a release's number", () => {
    expect(widened("^1.0", "dev-main", "composer")).toBeNull();
    expect(widened("^1.0", "git", "npm")).toBeNull();
    expect(widened("^1.0", "2.0.0 || rm", "npm")).toBeNull();
  });
});

describe("comparing versions", () => {
  it.each([
    ["1.2.4", "1.2.3", true],
    ["10.0.0", "9.9.9", true],
    ["v2.0.0", "1.9.0", true],
    ["2.0.0", "2.0.0-rc.1", true],
    ["2.0.0-rc.1", "2.0.0", false],
    ["1.2.3", "1.2.3", false],
    ["1.2.3", "1.2.4", false],
    ["2.0.0", "dev-main 387c4ed", false],
    ["dev-main 99aabbc", "dev-main 387c4ed", false],
  ])("%s is newer than %s: %s", (candidate, than, expected) => {
    expect(isNewer(candidate, than)).toBe(expected);
  });

  it("only calls out of reach what is newer than what the project can have already", () => {
    const at = { constraint: "^1.0", current: "1.0.0", compatible: "1.4.0" };
    expect(beyondReach("2.0.0", at)).toBe("2.0.0");
    expect(beyondReach("1.4.0", at)).toBeNull();
    // The registry's `latest` can be behind a newer release of another line.
    expect(beyondReach("1.3.0", at)).toBeNull();
    expect(beyondReach("2.0.0", { ...at, constraint: null })).toBeNull();
    expect(beyondReach("2.0.0", { ...at, constraint: "file:../kit" })).toBeNull();
  });
});
