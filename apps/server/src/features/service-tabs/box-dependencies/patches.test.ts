import { describe, expect, it } from "vitest";
import { brokenPatches, patchFolderIn, stoppedByPatches, unappliedIn } from "./patches";
import { type Recorded, RecordedProject } from "./testing";

// What patch-package 8 printed for a package that had moved, without the paragraphs of advice.
const FAILED = `patch-package 8.0.0
Applying patches...

**ERROR** Failed to apply patch for package acme-kit at path
  
    node_modules/acme-kit

  This error was caused because acme-kit has changed since you
  made the patch file for it. This introduced conflicts with your patch,

  Info:
    Patch file: patches/acme-kit+1.0.0.patch
    Patch was made for version: 1.0.0
    Installed version: 2.0.0

---
patch-package finished with 1 error(s).`.split("\n");

const APPLIED = ["patch-package 8.0.0", "Applying patches...", "acme-kit@1.0.0 ✔"];

describe("reading what patch-package printed", () => {
  it("names the patches that did not apply, by their file", () => {
    expect(unappliedIn(FAILED)).toEqual(["acme-kit+1.0.0.patch"]);
    expect(
      unappliedIn([
        "**ERROR** Failed to apply patch for package @acme/deep at path",
        "    Patch file: tools/patches/@acme+deep+3.0.0.patch",
        // Several patches of one package are applied in turn.
        "Failed to apply patch file acme-kit+1.0.0+002+colours.patch.",
      ]),
    ).toEqual(["@acme+deep+3.0.0.patch", "acme-kit+1.0.0+002+colours.patch"]);
  });

  it("names the patches of a package that is no longer there", () => {
    expect(
      unappliedIn([
        "Error: Patch file found for package deep which is not present at node_modules/@acme/kit/node_modules/@acme/deep",
      ]),
    ).toEqual(["@acme+kit++@acme+deep+*.patch"]);
  });

  it("takes nothing from a run that applied them all, whatever files it named", () => {
    expect(unappliedIn([...APPLIED, "Created file patches/acme-kit+1.0.0.patch"])).toEqual([]);
  });
});

describe("telling an install that only its patches stopped", () => {
  const closing: Array<[string, string[]]> = [
    [
      "npm",
      [
        "npm error code 1",
        "npm error path /workspace",
        "npm error command failed",
        "npm error command sh -c patch-package --error-on-fail",
      ],
    ],
    [
      "Yarn",
      [
        "error Command failed with exit code 1.",
        "info Visit https://yarnpkg.com/en/docs/cli/install for documentation about this command.",
      ],
    ],
    [
      "pnpm",
      [
        ". postinstall: Failed",
        "Error: ERR_PNPM_EXECUTOR_LIFECYCLE_SCRIPT_FAILED",
        "",
        "  × installing dependencies",
        "  ╰─▶ /workspace postinstall: `patch-package --error-on-fail` exited with exit",
        "      status: 1",
      ],
    ],
  ];

  it.each(closing)("has nothing after them but what %s says on its way out", (_manager, lines) => {
    expect(stoppedByPatches([...FAILED, ...lines])).toBe(true);
  });

  it("is not one that another script stopped, before or after them", () => {
    const [, npmLines] = closing[0] as [string, string[]];
    expect(stoppedByPatches(npmLines)).toBe(false);
    expect(stoppedByPatches([...FAILED, "> node build.js", "Cannot find module 'acme'", ...npmLines])).toBe(
      false,
    );
    expect(stoppedByPatches([...APPLIED, "patch-package finished with 1 warning(s).", ...npmLines])).toBe(
      false,
    );
  });
});

describe("the folder of a project's patches", () => {
  it.each([
    ["patch-package", "patches"],
    ["patch-package --patch-dir tools/patches", "tools/patches"],
    ["husky && patch-package --error-on-fail --patch-dir='./tools/patches/' && tsc", "tools/patches"],
    ["patch-package && deploy --patch-dir elsewhere", "patches"],
  ])("with %j is %s", (postinstall, folder) => {
    expect(patchFolderIn(JSON.stringify({ scripts: { postinstall } }))).toBe(folder);
  });

  it("is the usual one when nothing says where it is", () => {
    expect(patchFolderIn("{}")).toBe("patches");
    expect(patchFolderIn("not JSON")).toBe("patches");
  });
});

describe("the patches that don't apply after an install", () => {
  const project = (manifest: object, answer: Recorded = {}) =>
    new RecordedProject("lock", { "package.json": JSON.stringify(manifest) }, () => answer);
  const WITH_IT = {
    scripts: { postinstall: "patch-package" },
    devDependencies: { "patch-package": "^8.0.0" },
  };

  it("are those the install itself named", async () => {
    const shell = project(WITH_IT);
    expect(await brokenPatches(shell, FAILED)).toEqual(["patches/acme-kit+1.0.0.patch"]);
    expect(shell.commands).toEqual([]);
  });

  it("are asked for when the install said nothing, as it may not run them at all", async () => {
    const shell = project(
      { ...WITH_IT, scripts: { patch: "patch-package --patch-dir tools/patches" } },
      { stdout: FAILED.join("\n"), exitCode: 1 },
    );
    expect(await brokenPatches(shell, ["added 2 packages"])).toEqual(["tools/patches/acme-kit+1.0.0.patch"]);
    expect(shell.commands).toEqual([
      "node_modules/.bin/patch-package --error-on-fail --patch-dir tools/patches",
    ]);
  });

  it("are the whole folder when it fails without a name", async () => {
    const shell = project(WITH_IT, { stdout: "It did not work", exitCode: 1 });
    expect(await brokenPatches(shell, [])).toEqual(["patches/"]);
  });

  it.each([
    ["they all apply", { stdout: APPLIED.join("\n") }],
    ["the program is not installed", { stderr: "sh: patch-package: not found", exitCode: 127 }],
  ])("are none when %s", async (_what, answer) => {
    expect(await brokenPatches(project(WITH_IT, answer), [])).toEqual([]);
  });

  it("are not looked for in a project that doesn't use patch-package", async () => {
    const shell = project({ scripts: { postinstall: "tsc" } });
    expect(await brokenPatches(shell, ["added 2 packages"])).toEqual([]);
    expect(shell.commands).toEqual([]);
  });
});
