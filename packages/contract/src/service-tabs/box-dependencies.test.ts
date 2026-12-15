import { describe, expect, it } from "vitest";
import {
  isPackageName,
  isReleaseVersion,
  updateBoxDependenciesRequest,
  versionJump,
} from "./box-dependencies";

describe("a package's name", () => {
  it.each([
    ["composer", "acme/kit"],
    ["composer", "Acme/kit_2.x-dev"],
    ["npm", "kit"],
    ["npm", "@acme/kit.js"],
    ["yarn", "_kit"],
  ] as const)("%s knows %s", (manager, name) => {
    expect(isPackageName(manager, name)).toBe(true);
  });

  it.each([
    ["composer", "kit"],
    ["composer", "acme/kit:^2.0"],
    ["composer", "--working-dir=/"],
    ["npm", "kit@latest"],
    ["npm", "-g"],
    ["npm", "../kit"],
    ["npm", "@acme/kit/lib"],
    ["pnpm", "kit other"],
    ["npm", "a".repeat(215)],
  ] as const)("%s does not take %s for one", (manager, name) => {
    expect(isPackageName(manager, name)).toBe(false);
  });

  it("is asked for once, within what the project allows unless said otherwise", () => {
    const request = (...packages: unknown[]) =>
      updateBoxDependenciesRequest.safeParse({ folder: ".", manager: "npm", packages });
    expect(request({ name: "kit" }).data?.packages).toEqual([{ name: "kit", to: "compatible" }]);
    expect(request({ name: "kit" }, { name: "kit", to: "latest" }).success).toBe(false);
    expect(request().success).toBe(false);
  });
});

describe("a version", () => {
  it.each(["1.2.3", "v1.2.3", "1.2", "18", "8.4.22.1", "2.0.0-beta.1", "1.0.0+build.5"])(
    "%s is a release's",
    (version) => {
      expect(isReleaseVersion(version)).toBe(true);
    },
  );

  it.each(["dev-main", "^1.2.3", "1.x", "1.2.3 || 2.0.0", "git", "", "latest"])("%s is not", (version) => {
    expect(isReleaseVersion(version)).toBe(false);
  });

  it.each([
    ["1.2.3", "2.0.0", "major"],
    ["1.2.3", "1.3.0", "minor"],
    ["1.2.3", "1.2.4", "patch"],
    ["8.4.22", "8.4.22.1", "patch"],
    // Below 1.0.0 the first number that isn't zero is the one that breaks things.
    ["0.4.1", "0.5.0", "major"],
    ["0.4.1", "0.4.2", "patch"],
    ["0.9.0", "1.0.0", "major"],
    ["1.2.3", "1.2.3", null],
    ["2.0.0", "1.9.0", null],
    ["dev-main", "2.0.0", null],
  ])("%s to %s is a %s step", (from, to, expected) => {
    expect(versionJump(from, to)).toBe(expected);
  });
});
