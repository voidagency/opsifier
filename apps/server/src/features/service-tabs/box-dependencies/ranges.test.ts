import { describe, expect, it } from "vitest";
import { allows } from "./ranges";

describe("what a range allows", () => {
  it.each([
    [">=26.15.0", "26.15.0", true],
    [">=26.15.0", "26.13.0", false],
    [">= 26.15.0", "27.0.0", true],
    [">=20 <23", "22.24.0", true],
    [">=20 <23", "23.0.0", false],
    ["^22.11 || ^24.0.0 || >=26", "24.24.0", true],
    ["^22.11 || ^24.0.0 || >=26", "25.1.0", false],
    ["^18.17.0 || >=20.5.0", "18.16.1", false],
    ["22", "22.24.0", true],
    ["22.x", "23.0.0", false],
    ["22.1", "22.1.9", true],
    ["22.1", "22.2.0", false],
    ["v22.1.0", "22.1.0", true],
    ["=22.1.0", "22.1.1", false],
    ["*", "1.2.3", true],
    ["", "1.2.3", true],
    ["x", "1.2.3", true],
    // The first number that isn't zero is the one a `^` keeps.
    ["^1.2.3", "1.9.0", true],
    ["^1.2.3", "2.0.0", false],
    ["^0.2.3", "0.2.9", true],
    ["^0.2.3", "0.3.0", false],
    ["^0.0.3", "0.0.4", false],
    ["^0.0", "0.0.9", true],
    ["^0.0", "0.1.0", false],
    ["^0.x", "0.9.0", true],
    ["^1.x", "1.9.0", true],
    ["~1.2.3", "1.2.9", true],
    ["~1.2.3", "1.3.0", false],
    ["~1", "1.9.0", true],
    ["~> 1.2", "1.2.5", true],
    [">1.2", "1.2.9", false],
    [">1.2", "1.3.0", true],
    [">1.2.3", "1.2.4", true],
    ["<1.2", "1.1.9", true],
    ["<1.2", "1.2.0", false],
    ["<=1.2", "1.2.9", true],
    ["<=1.2.3", "1.2.4", false],
    ["1.2.3 - 2.3.4", "2.3.4", true],
    ["1.2 - 2", "2.9.0", true],
    ["1.2 - 2", "3.0.0", false],
  ])("%s allows %s: %s", (range, version, expected) => {
    expect(allows(range, version)).toBe(expected);
  });

  it.each([
    ["^2.0.0", "2.1.0-beta.1", false],
    [">=1", "2.0.0-beta.1", false],
    ["^2.0.0-beta.2", "2.0.0-beta.10", true],
    ["^2.0.0-beta.2", "2.0.0-beta.1", false],
    ["^2.0.0-beta.2", "2.0.0-rc", true],
    ["^2.0.0-beta.2", "2.0.0", true],
    ["^2.0.0-beta.2", "2.1.0-beta.3", false],
    ["2.0.0-canary.4", "2.0.0-canary.4", true],
    ["<2.0.0", "2.0.0-beta.1", false],
  ])("is as careful with pre-releases as the managers are: %s allows %s: %s", (range, version, expected) => {
    expect(allows(range, version)).toBe(expected);
  });

  it.each([
    ["latest", "1.2.3"],
    ["npm:acme@1", "1.2.3"],
    ["github:acme/kit", "1.2.3"],
    [">=1 <oops", "1.2.3"],
    ["^1.0.0", "main"],
    ["^1.0.0", "1.2"],
    [">*", "1.2.3"],
  ])("does not pretend to read %s against %s", (range, version) => {
    expect(allows(range, version)).toBeNull();
  });
});
