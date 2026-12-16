import { describe, expect, it } from "vitest";
import { allowVersions, pinsOn } from "./pins";
import { RecordedProject } from "./testing";

const project = (files: Readonly<Record<string, string>>) =>
  new RecordedProject("lock", files, () => undefined);

const manifest = (rest: object) =>
  `${JSON.stringify(
    {
      name: "site",
      dependencies: { "acme-kit": "^1.0.0", "@acme/kit": "~3.0.0" },
      devDependencies: { "acme-test": "5.0.0" },
      ...rest,
    },
    null,
    2,
  )}\n`;

const toKit2 = { name: "acme-kit", wanted: "2.0.0", range: "^2.0.0" };

describe("what a project asks for", () => {
  it("is changed in the list the package is in, and nowhere else", async () => {
    const shell = project({ "package.json": manifest({ peerDependencies: { "acme-test": "^5.0.0" } }) });
    const moves = [toKit2, { name: "acme-test", wanted: "6.0.0", range: "6.0.0" }];
    expect(await allowVersions(shell, "npm", moves)).toBeNull();
    expect(shell.files.get("package.json")).toBe(
      manifest({
        dependencies: { "acme-kit": "^2.0.0", "@acme/kit": "~3.0.0" },
        devDependencies: { "acme-test": "6.0.0" },
        peerDependencies: { "acme-test": "^5.0.0" },
      }),
    );
  });

  it("says so when the project no longer asks for the package, and writes nothing", async () => {
    const before = manifest({});
    const shell = project({ "package.json": before });
    const moves = [toKit2, { name: "acme-gone", wanted: "2.0.0", range: "^2.0.0" }];
    expect(await allowVersions(shell, "yarn", moves)).toBe(
      "package.json no longer asks for acme-gone. Check the packages again.",
    );
    expect(shell.files.get("package.json")).toBe(before);
  });
});

describe("the version a project fixes", () => {
  it.each([
    ["its own name", { "acme-kit": "1.0.0" }, { "acme-kit": "2.0.0" }],
    ["its name wherever it is", { "**/acme-kit": "1.0.0" }, { "**/acme-kit": "2.0.0" }],
    ["a range, which stays one", { "acme-kit": "^1.0.0" }, { "acme-kit": "^2.0.0" }],
  ])("moves along in Yarn's resolutions, by %s", async (_what, before, after) => {
    const shell = project({ "package.json": manifest({ resolutions: before }) });
    expect(await allowVersions(shell, "yarn", [toKit2])).toBeNull();
    expect(JSON.parse(shell.files.get("package.json") ?? "")).toMatchObject({
      dependencies: { "acme-kit": "^2.0.0" },
      resolutions: after,
    });
  });

  it.each([
    ["for one package that asks for it", { "acme-site/acme-kit": "1.0.0" }],
    ["of another package with a scope", { "@acme/kit": "3.0.0" }],
    ["of a package whose name only contains it", { "acme-kit-extra": "1.0.0" }],
  ])("stays as it is when it is %s", async (_what, resolutions) => {
    const shell = project({ "package.json": manifest({ resolutions }) });
    expect(await allowVersions(shell, "yarn", [toKit2])).toBeNull();
    expect(JSON.parse(shell.files.get("package.json") ?? "")).toMatchObject({ resolutions });
  });

  it("is what the project itself asks for in npm's overrides, which refuses anything else", async () => {
    const shell = project({
      "package.json": manifest({
        overrides: { "acme-kit": { ".": "1.0.0", "acme-deep": "1.0.0" }, "acme-test": "$acme-test" },
      }),
    });
    const moves = [toKit2, { name: "acme-test", wanted: "6.0.0", range: "6.0.0" }];
    expect(await allowVersions(shell, "npm", moves)).toBeNull();
    expect(JSON.parse(shell.files.get("package.json") ?? "")).toMatchObject({
      dependencies: { "acme-kit": "^2.0.0" },
      devDependencies: { "acme-test": "6.0.0" },
      overrides: { "acme-kit": { ".": "^2.0.0", "acme-deep": "1.0.0" }, "acme-test": "$acme-test" },
    });
  });

  it("moves along in pnpm's own file, whose comments stay", async () => {
    const shell = project({
      "package.json": manifest({}),
      "pnpm-workspace.yaml": "overrides:\n  acme-kit: 1.0.0 # for acme-site\n  acme-site>acme-kit: 1.0.0\n",
    });
    expect(await allowVersions(shell, "pnpm", [toKit2])).toBeNull();
    expect(shell.files.get("pnpm-workspace.yaml")).toBe(
      "overrides:\n  acme-kit: 2.0.0 # for acme-site\n  acme-site>acme-kit: 1.0.0\n",
    );
  });

  it("moves along where pnpm read it before version 11", async () => {
    const shell = project({ "package.json": manifest({ pnpm: { overrides: { "acme-kit": "1.0.0" } } }) });
    expect(await allowVersions(shell, "pnpm", [toKit2])).toBeNull();
    expect(JSON.parse(shell.files.get("package.json") ?? "")).toMatchObject({
      pnpm: { overrides: { "acme-kit": "2.0.0" } },
    });
    expect(shell.files.has("pnpm-workspace.yaml")).toBe(false);
  });

  it("moves for an update the project's own range already allows, unless it allows it too", async () => {
    const within = { name: "acme-kit", wanted: "1.2.0", range: null };
    const exact = project({ "package.json": manifest({ resolutions: { "acme-kit": "1.0.0" } }) });
    expect(await allowVersions(exact, "yarn", [within])).toBeNull();
    expect(exact.files.get("package.json")).toBe(manifest({ resolutions: { "acme-kit": "1.2.0" } }));

    const before = manifest({ resolutions: { "acme-kit": "^1.0.0" } });
    const wide = project({ "package.json": before });
    expect(await allowVersions(wide, "yarn", [within])).toBeNull();
    expect(wide.files.get("package.json")).toBe(before);
  });

  it("stops the update when it is something else than a version, and writes nothing", async () => {
    const before = manifest({ resolutions: { "acme-kit": "npm:acme-fork@1.0.0" } });
    const shell = project({ "package.json": before });
    expect(await allowVersions(shell, "yarn", [toKit2])).toBe(
      'The project also sets what acme-kit is, to something that is not a version. Change it first, in the box.\npackage.json, resolutions: "acme-kit" is "npm:acme-fork@1.0.0"',
    );
    expect(shell.files.get("package.json")).toBe(before);
  });
});

describe("saying where a project fixes a version", () => {
  it("names each place that is about the package, for everyone or for some", async () => {
    const shell = project({
      "package.json": manifest({
        pnpm: { overrides: { "acme-kit@<2": "2.0.1", "acme-site>acme-kit": "1.0.0", "@acme/kit": "3.0.0" } },
      }),
      "pnpm-workspace.yaml": "overrides:\n  acme-kit: 1.0.0\n",
    });
    expect(await pinsOn(shell, "pnpm", "acme-kit")).toEqual([
      "The project also sets its version here:",
      'pnpm-workspace.yaml, overrides: "acme-kit" is "1.0.0"',
      'package.json, pnpm.overrides: "acme-kit@<2" is "2.0.1"',
      'package.json, pnpm.overrides: "acme-site>acme-kit" is "1.0.0"',
    ]);
  });

  it("tells npm's nested ones by all of their names", async () => {
    const shell = project({
      "package.json": manifest({ overrides: { "acme-site": { "acme-kit": "1.0.0" } } }),
    });
    expect(await pinsOn(shell, "npm", "acme-kit")).toEqual([
      "The project also sets its version here:",
      'package.json, overrides: "acme-site > acme-kit" is "1.0.0"',
    ]);
  });

  it("says nothing when it doesn't", async () => {
    const shell = project({ "package.json": manifest({ resolutions: { "@acme/kit": "3.0.0" } }) });
    expect(await pinsOn(shell, "yarn", "acme-kit")).toBeNull();
    expect(await pinsOn(project({}), "yarn", "acme-kit")).toBeNull();
  });
});
