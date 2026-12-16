import { describe, expect, it } from "vitest";
import type { Manager } from "./manager";
import { npm } from "./npm";
import { pnpm } from "./pnpm";
import { type Recorded, RecordedProject } from "./testing";
import { yarn } from "./yarn";

/**
 * A project whose manager does what each test says. `installed` is what is in its `node_modules`, for the
 * commands to move and for the panel to find there.
 */
function project(
  { locks: [lock = ""] }: Manager,
  files: Readonly<Record<string, string>>,
  installed: Record<string, string>,
  act: (command: string, files: Map<string, string>) => Recorded | undefined = () => ({}),
) {
  const shell: RecordedProject = new RecordedProject(lock, files, (command) => {
    if (!command.startsWith("node -e ")) {
      return act(command, shell.files) ?? {};
    }
    const [, ...names] = command.split("\n").at(-1)?.split(" ") ?? [];
    return {
      stdout: names.flatMap((name) => (name in installed ? [`${name} ${installed[name]}`] : [])).join("\n"),
    };
  });
  /** What it was told to do, without the panel looking at what came out of it. */
  const told = () => shell.commands.filter((command) => !/^(?:node -e|pnpm list) /.test(command));
  return { shell, told };
}

const manifest = (rest: object = {}) =>
  JSON.stringify({ name: "site", dependencies: { "acme-kit": "^1.0.0", "acme-deep": "^1.0.0" }, ...rest });

const PATCHED = { scripts: { postinstall: "patch-package --error-on-fail" } };
const PATCH_FAILED = [
  "patch-package 8.0.0",
  "**ERROR** Failed to apply patch for package acme-kit at path",
  "    Patch file: patches/acme-kit+1.0.0.patch",
  "patch-package finished with 1 error(s).",
  "error Command failed with exit code 1.",
].join("\n");

const toKit2 = { name: "acme-kit", wanted: "2.0.0", range: "^2.0.0", development: false };
const withinKit1 = { name: "acme-kit", wanted: "1.2.0", range: null, development: false };

describe.each([
  [
    npm,
    "npm install --no-audit --no-fund --no-progress",
    "npm update acme-kit --no-audit --no-fund --no-progress",
  ],
  [
    yarn,
    "yarn install --non-interactive --no-progress",
    "yarn upgrade acme-kit --non-interactive --no-progress",
  ],
  [
    pnpm,
    "pnpm install --no-frozen-lockfile --config.optimistic-repeat-install=false",
    "pnpm update acme-kit --no-save",
  ],
])("an update with $label", (manager, install, upgrade) => {
  it("is what the project's own install leaves, after its files ask for it", async () => {
    const installed = { "acme-kit": "1.0.0" };
    const { shell, told } = project(manager, { "package.json": manifest() }, installed, (command, files) => {
      expect(files.get("package.json")).toContain('"acme-kit":"^2.0.0"');
      installed["acme-kit"] = "2.0.0";
      return command === install ? {} : { exitCode: 1 };
    });
    expect(await manager.update(shell, [toKit2])).toEqual({ ok: true, reason: null, brokenPatches: [] });
    expect(told()).toEqual([install]);
    expect(await manager.versions(shell, ["acme-kit"]).then((versions) => versions.get("acme-kit"))).toBe(
      "2.0.0",
    );
  });

  it("fails when that install puts the package back, and says what else sets its version", async () => {
    const place = { npm: "overrides", pnpm: "pnpm.overrides", yarn: "resolutions" }[manager.id as "npm"];
    const list = { "acme-site>acme-kit": "1.0.0" };
    const { shell } = project(
      manager,
      { "package.json": manifest(manager === pnpm ? { pnpm: { overrides: list } } : { [place]: list }) },
      { "acme-kit": "1.0.0" },
    );
    expect(await manager.update(shell, [toKit2])).toMatchObject({
      ok: false,
      unsettled: true,
      reason: `The project's own install puts acme-kit back at 1.0.0.
The project also sets its version here:
package.json, ${place}: "acme-site>acme-kit" is "1.0.0"`,
    });
  });

  it("within the project's own range ends with that same install", async () => {
    const { shell, told } = project(manager, { "package.json": manifest() }, { "acme-kit": "1.2.0" });
    expect(await manager.update(shell, [withinKit1])).toMatchObject({ ok: true });
    expect(told()).toEqual([upgrade, install]);
    expect(shell.files.get("package.json")).toBe(manifest());
  });

  it("names the patches it leaves without effect, though a strict script made the install fail", async () => {
    const { shell } = project(
      manager,
      { "package.json": manifest(PATCHED) },
      { "acme-kit": "2.0.0" },
      () => ({ stdout: PATCH_FAILED, exitCode: 1 }),
    );
    expect(await manager.update(shell, [toKit2])).toEqual({
      ok: true,
      reason: null,
      brokenPatches: ["patches/acme-kit+1.0.0.patch"],
    });
  });

  it("is a failure when another script fails after them, whose reason starts with the patches", async () => {
    const { shell } = project(
      manager,
      { "package.json": manifest(PATCHED) },
      { "acme-kit": "2.0.0" },
      () => ({
        stdout: `${PATCH_FAILED}\nsh: node-gyp: not found\nerror Command failed with exit code 127.`,
        exitCode: 127,
      }),
    );
    const { ok, reason } = await manager.update(shell, [toKit2]);
    expect(ok).toBe(false);
    expect(reason?.split("\n")[0]).toBe("acme-kit+1.0.0.patch does not apply.");
  });
});

describe("a project before its first update", () => {
  it("is installed from its lock file, which stays as it is", async () => {
    for (const [manager, command] of [
      [npm, "npm install --no-save --no-audit --no-fund --no-progress"],
      [yarn, "yarn install --pure-lockfile --non-interactive --no-progress"],
      [pnpm, "pnpm install --config.optimistic-repeat-install=false"],
    ] as const) {
      const { shell, told } = project(manager, { "package.json": manifest() }, {});
      expect(await manager.prepare?.(shell, () => {})).toEqual({ ok: true, reason: null, brokenPatches: [] });
      expect(told()).toEqual([command]);
    }
  });

  it("says when it asks for another Node.js, whether or not its manager minds", async () => {
    const files = { "package.json": manifest({ engines: { node: ">=99" } }) };
    const advice =
      "This project asks for Node.js >=99, and this box has 24.0.0. This panel has no version that suits it.";
    const log: string[] = [];
    const tolerant = project(npm, files, {}, (command) =>
      command === "node --version" ? { stdout: "v24.0.0" } : {},
    );
    expect(await npm.prepare?.(tolerant.shell, (line) => log.push(line))).toMatchObject({ ok: true });
    expect(log).toEqual(["Installing the project as it is", `  ${advice}`]);

    const strict = project(yarn, files, {}, (command) =>
      command === "node --version"
        ? { stdout: "v24.0.0" }
        : {
            exitCode: 1,
            stderr: `error site@1.0.0: The engine "node" is incompatible with this module. Expected version ">=99". Got "24.0.0"
error Found incompatible module.
info Visit https://yarnpkg.com/en/docs/cli/install for documentation about this command.`,
          },
    );
    const { ok, reason } = (await yarn.prepare?.(strict.shell, () => {})) ?? {};
    expect(ok).toBe(false);
    expect(reason?.split("\n")[0]).toBe(advice);
    expect(reason).toContain('Expected version ">=99"');
  });
});

describe("a package that needs another Node.js than the box's", () => {
  it.each([
    [npm, "npm error code EBADENGINE\nnpm error engine Unsupported engine"],
    [yarn, 'error acme-kit@2.0.0: The engine "node" is incompatible with this module.'],
    [pnpm, "Error: ERR_PNPM_UNSUPPORTED_ENGINE\n\n  × Unsupported engine for /workspace"],
  ])("is refused by $label, and the reason starts with what to do", async (manager, stdout) => {
    const { shell } = project(manager, { "package.json": manifest() }, {}, () => ({ stdout, exitCode: 1 }));
    const { reason } = await manager.update(shell, [toKit2]);
    expect(reason?.split("\n")[0]).toBe(
      "This needs another Node.js than this box has. It is chosen in the box's modules, and deploying the box again brings its newest build.",
    );
  });
});

describe("the version a package is at", () => {
  it("is the one in its folder, whatever the lock file says", async () => {
    const lock = 'acme-kit@^1.0.0:\n  version "1.2.0"\n\nacme-deep@^1.0.0:\n  version "1.0.1"\n';
    const { shell } = project(
      yarn,
      { "package.json": manifest(), "yarn.lock": lock },
      { "acme-kit": "1.0.0" },
    );
    expect(await yarn.versions(shell, ["acme-kit", "acme-deep"])).toEqual(
      new Map([
        ["acme-kit", "1.0.0"],
        ["acme-deep", "1.0.1"],
      ]),
    );
  });
});
