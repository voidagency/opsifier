import type { DependencyUpdate } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { packagesMoved } from "./update-message";

const moved = { reason: null, brokenPatches: [] };

const update = (overrides: Partial<DependencyUpdate> = {}): DependencyUpdate => ({
  actionId: "u1",
  finishedAt: "2026-12-15T10:00:00.000Z",
  folder: "theme",
  manager: "npm",
  results: [
    { ...moved, name: "left", from: "1.0.0", wanted: "1.1.0", to: "1.1.0", outcome: "updated" },
    {
      ...moved,
      name: "right",
      from: "2.0.0",
      wanted: "2.1.0",
      to: "2.0.0",
      outcome: "failed",
      reason: "No.",
    },
  ],
  ...overrides,
});

const names = (...given: Parameters<typeof packagesMoved>) => packagesMoved(...given).map(({ name }) => name);

describe("the packages a commit carries", () => {
  it("are those the last update moved, when its lock file is in the commit", () => {
    expect(names(update(), ".", ["README.md", "theme/package-lock.json"])).toEqual(["left"]);
  });

  it("are found from the folder the repository is in", () => {
    expect(names(update({ folder: "site/theme" }), "site", ["theme/package-lock.json"])).toEqual(["left"]);
    expect(names(update({ folder: "site" }), "site", ["package-lock.json"])).toEqual(["left"]);
    // The same name, in another folder of the workspace.
    expect(names(update({ folder: "theme" }), "site", ["theme/package-lock.json"])).toEqual([]);
  });

  it("are none without the lock file, or without an update", () => {
    expect(names(update(), ".", ["theme/package.json"])).toEqual([]);
    expect(names(null, ".", ["theme/package-lock.json"])).toEqual([]);
  });

  it("go by each manager's own lock file", () => {
    expect(names(update({ folder: ".", manager: "composer" }), ".", ["composer.lock"])).toEqual(["left"]);
    expect(names(update({ folder: ".", manager: "pnpm" }), ".", ["pnpm-lock.yaml"])).toEqual(["left"]);
    expect(names(update({ folder: ".", manager: "yarn" }), ".", ["yarn.lock"])).toEqual(["left"]);
    expect(names(update({ folder: ".", manager: "yarn" }), ".", ["package-lock.json"])).toEqual([]);
  });
});
