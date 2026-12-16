import { describe, expect, it } from "vitest";
import { npm } from "./npm";
import { pnpm } from "./pnpm";
import { type Recorded, RecordedProject } from "./testing";
import { yarn } from "./yarn";

// What npm 10, pnpm 10 and Yarn 1 printed for the same project of made-up packages, cut to what is read.

const MANIFEST = JSON.stringify({
  name: "site",
  dependencies: {
    "acme-logger": "^1.0.0",
    "acme-vuln": "1.2.0",
    "acme-fork": "github:acme/fork#main",
  },
  devDependencies: { "acme-old": "^5.0.0" },
});

/** What a project answers when it is asked for the versions it has installed, with nothing installed. */
const NOTHING_INSTALLED = (command: string): Recorded | undefined =>
  command.startsWith("node -e ") ? {} : undefined;

const byName = <T extends { name: string }>(packages: readonly T[]) =>
  new Map(packages.map((entry) => [entry.name, entry]));

describe("npm", () => {
  const LOCK = JSON.stringify({
    name: "site",
    lockfileVersion: 3,
    packages: {
      "": { name: "site" },
      "node_modules/acme-logger": { version: "1.0.0" },
      "node_modules/acme-vuln": { version: "1.2.0" },
      "node_modules/acme-fork": { version: "1.0.0" },
      "node_modules/acme-old": { version: "5.0.0", dev: true, deprecated: "No longer maintained" },
      "node_modules/acme-deep": { version: "2.1.0", dev: true },
      "node_modules/acme-old/node_modules/acme-deep": { version: "1.9.0", dev: true },
    },
  });
  const OUTDATED = JSON.stringify({
    "acme-logger": { current: "1.0.0", wanted: "1.1.0", latest: "2.0.0", dependent: "site" },
    "acme-vuln": { current: "1.2.0", wanted: "1.2.0", latest: "1.2.1", dependent: "site" },
    "acme-fork": { current: "1.0.0", wanted: "git", latest: "git", dependent: "site" },
  });
  const AUDIT = JSON.stringify({
    auditReportVersion: 2,
    vulnerabilities: {
      "acme-vuln": {
        name: "acme-vuln",
        severity: "critical",
        isDirect: true,
        via: [
          {
            source: 1000001,
            name: "acme-vuln",
            title: "Prototype pollution in acme-vuln",
            url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
            severity: "critical",
            range: "<1.2.1",
          },
        ],
      },
      "acme-deep": {
        name: "acme-deep",
        severity: "moderate",
        isDirect: false,
        via: [{ source: 1000002, title: "A slow pattern", severity: "moderate", range: "<2.1.4" }],
      },
      "acme-old": { name: "acme-old", severity: "moderate", isDirect: true, via: ["acme-deep"] },
    },
  });

  const project = (answers: Readonly<Record<string, Recorded>> = {}) =>
    new RecordedProject(
      "package-lock.json",
      { "package.json": MANIFEST, "package-lock.json": LOCK },
      (command) =>
        answers[command] ??
        NOTHING_INSTALLED(command) ??
        {
          "npm outdated --json": { stdout: OUTDATED, exitCode: 1 },
          "npm audit --json": { stdout: AUDIT, exitCode: 1 },
          "npm outdated --json acme-deep": {
            stdout: JSON.stringify({
              "acme-deep": [
                { current: "2.1.0", wanted: "2.1.4", latest: "3.0.0", dependent: "site" },
                { current: "1.9.0", wanted: "1.9.0", latest: "3.0.0", dependent: "acme-old" },
              ],
            }),
            exitCode: 1,
          },
          "sh -c [ -d node_modules ]": {},
        }[command],
    );

  it("tells what the project allows from what it would have to allow first", async () => {
    const { packages, directCount, problem } = await npm.check(project());
    expect(problem).toBeNull();
    expect(directCount).toBe(4);
    const found = byName(packages);
    expect(found.get("acme-logger")).toMatchObject({ compatible: "1.1.0", latest: "2.0.0" });
    // An exact version allows nothing newer.
    expect(found.get("acme-vuln")).toMatchObject({ compatible: null, latest: "1.2.1" });
    expect(found.get("acme-fork")).toMatchObject({ compatible: null, latest: null });
    expect(found.get("acme-old")).toMatchObject({
      development: true,
      deprecated: { message: "No longer maintained", replacement: null },
    });
  });

  it("asks by name about a vulnerable package another one brought in, and gives each of its versions", async () => {
    const { packages, advisories } = await npm.check(project());
    expect(byName(packages).get("acme-deep")).toEqual({
      name: "acme-deep",
      direct: false,
      development: true,
      constraint: null,
      current: "1.9.0, 2.1.0",
      compatible: "2.1.4",
      latest: null,
      deprecated: null,
    });
    // A package that is only vulnerable through another has no advisory of its own.
    expect(advisories.map(({ id, packageName, severity }) => [id, packageName, severity])).toEqual([
      ["GHSA-aaaa-bbbb-cccc", "acme-vuln", "critical"],
      ["1000002", "acme-deep", "medium"],
    ]);
  });

  it("says when nothing is installed, where npm compares only in part", async () => {
    const { problem, packages } = await npm.check(project({ "sh -c [ -d node_modules ]": { exitCode: 1 } }));
    expect(problem).toEqual({ code: "not_installed", detail: "" });
    expect(byName(packages).get("acme-logger")).toMatchObject({ current: "1.0.0", compatible: "1.1.0" });
  });

  it("reads the lock file of npm 6, which is a tree", async () => {
    const shell = project();
    shell.files.set(
      "package-lock.json",
      JSON.stringify({
        lockfileVersion: 1,
        dependencies: {
          "acme-logger": { version: "1.0.0" },
          "acme-old": { version: "5.0.0", dev: true, dependencies: { "acme-deep": { version: "1.9.0" } } },
        },
      }),
    );
    expect(await npm.versions(shell, ["acme-logger", "acme-deep", "acme-vuln"])).toEqual(
      new Map([
        ["acme-logger", "1.0.0"],
        ["acme-deep", "1.9.0"],
      ]),
    );
  });

  it("takes an empty answer for a project with nothing newer", async () => {
    const { problem, packages } = await npm.check(
      project({ "npm outdated --json": { stdout: "", exitCode: 0 } }),
    );
    expect(problem).toBeNull();
    expect(byName(packages).get("acme-logger")).toMatchObject({ compatible: null, latest: null });
  });

  it("repeats the error npm answers in place of a list", async () => {
    const { problem } = await npm.check(
      project({
        "npm outdated --json": {
          exitCode: 1,
          stdout: JSON.stringify({
            error: {
              code: "ECONNREFUSED",
              summary: "request to http://127.0.0.1:4999/npm/acme-logger failed",
              detail: "If you are behind a proxy, please make sure that the\n'proxy' config is set properly.",
            },
          }),
        },
      }),
    );
    expect(problem?.code).toBe("failed");
    expect(problem?.detail).toMatch(
      /^request to http:\/\/127\.0\.0\.1:4999\/npm\/acme-logger failed\nIf you/,
    );
  });

  it("keeps the updates when only the advisories could not be asked for", async () => {
    const { problem, advisoriesProblem, packages } = await npm.check(
      project({
        "npm audit --json": {
          exitCode: 1,
          stdout: JSON.stringify({ message: "the registry is away", error: { summary: "", detail: "" } }),
        },
      }),
    );
    expect(problem).toBeNull();
    expect(advisoriesProblem).toBe("the registry is away");
    expect(byName(packages).get("acme-logger")).toMatchObject({ compatible: "1.1.0" });
  });

  it("gives npm's reason without its trace", async () => {
    const shell = new RecordedProject("package-lock.json", {}, () => ({
      exitCode: 1,
      stderr: `npm error code E404
npm error 404 Not Found - GET http://127.0.0.1:4874/npm/acme-vuln/-/acme-vuln-1.2.1.tgz - gone
npm error 404
npm error 404  'acme-vuln@http://127.0.0.1:4874/npm/acme-vuln' is not in this registry.
npm error 404 Note that you can also install from a
npm error 404 tarball, folder, http url, or git url.
npm error A complete log of this run can be found in: /home/box/.npm/_logs/debug-0.log
`,
    }));
    const attempt = await npm.update(shell, [
      { name: "acme-vuln", wanted: "1.2.1", range: null, development: false },
    ]);
    expect(shell.commands).toEqual(["npm update acme-vuln --no-audit --no-fund --no-progress"]);
    expect(attempt).toMatchObject({
      ok: false,
      reason:
        "404 Not Found - GET http://127.0.0.1:4874/npm/acme-vuln/-/acme-vuln-1.2.1.tgz - gone\n404  'acme-vuln@http://127.0.0.1:4874/npm/acme-vuln' is not in this registry.",
    });
  });
});

describe("pnpm", () => {
  const entry = (wanted: string, latest: string, dependencyType = "dependencies", isDeprecated = false) => ({
    current: wanted,
    latest,
    wanted,
    isDeprecated,
    dependencyType,
  });
  const ADVISORY = {
    id: 1000001,
    title: "Prototype pollution in acme-vuln",
    module_name: "acme-vuln",
    cves: ["CVE-2026-20002"],
    github_advisory_id: "GHSA-aaaa-bbbb-cccc",
    vulnerable_versions: "<1.2.1",
    patched_versions: ">=1.2.1",
    severity: "critical",
    url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
    findings: [{ version: "1.2.0", paths: ["acme-vuln"] }],
  };

  const project = (answers: Readonly<Record<string, Recorded>> = {}) =>
    new RecordedProject("pnpm-lock.yaml", { "package.json": MANIFEST }, (command) =>
      command in answers
        ? answers[command]
        : {
            "pnpm outdated --format json": {
              exitCode: 1,
              stdout: JSON.stringify({
                "acme-logger": entry("1.0.0", "2.0.0"),
                "acme-old": entry("5.0.0", "5.0.0", "devDependencies", true),
                // What pnpm 12 lists too.
                node: entry("24.1.0", "26.0.0", "runtime"),
              }),
            },
            "pnpm outdated --compatible --format json": {
              exitCode: 1,
              stdout: JSON.stringify({ "acme-logger": entry("1.0.0", "1.1.0") }),
            },
            "pnpm audit --json": {
              exitCode: 1,
              stdout: JSON.stringify({
                advisories: {
                  1000001: ADVISORY,
                  1000002: {
                    ...ADVISORY,
                    module_name: "acme-deep",
                    cves: [],
                    findings: [{ version: "2.1.0" }, { version: "1.9.0" }],
                  },
                },
              }),
            },
            "pnpm list --json --depth 0": {
              stdout: JSON.stringify([{ name: "site", dependencies: { "acme-vuln": { version: "1.2.0" } } }]),
            },
          }[command],
    );

  it("puts both of its lists together with the advisories", async () => {
    const { packages, advisories, problem } = await pnpm.check(project());
    expect(problem).toBeNull();
    const found = byName(packages);
    expect(found.get("acme-logger")).toMatchObject({
      current: "1.0.0",
      compatible: "1.1.0",
      latest: "2.0.0",
    });
    expect(found.get("acme-old")).toMatchObject({ deprecated: { message: null, replacement: null } });
    expect(found.get("acme-vuln")).toMatchObject({ direct: true, current: "1.2.0", compatible: null });
    expect(found.get("acme-deep")).toMatchObject({ direct: false, current: "1.9.0, 2.1.0" });
    expect(found.has("node")).toBe(false);
    expect(advisories.map(({ id }) => id)).toEqual(["CVE-2026-20002", "GHSA-aaaa-bbbb-cccc"]);
  });

  it("reads its errors where it writes them, on its standard output", async () => {
    const { problem } = await pnpm.check(
      project({
        "pnpm outdated --format json": {
          exitCode: 1,
          stdout: ` WARN  deprecated acme-old@5.0.0
 ERR_PNPM_OUTDATED_NO_LOCKFILE  No lockfile in directory "/workspace". Run \`pnpm install\` to generate one.
`,
        },
      }),
    );
    expect(problem).toEqual({
      code: "failed",
      detail:
        'ERR_PNPM_OUTDATED_NO_LOCKFILE  No lockfile in directory "/workspace". Run `pnpm install` to generate one.',
    });
  });

  it("repeats why its audit did not answer", async () => {
    const { advisoriesProblem } = await pnpm.check(
      project({
        "pnpm audit --json": {
          exitCode: 1,
          stdout:
            '{"error":{"code":"ERR_PNPM_AUDIT_BAD_RESPONSE","message":"The audit endpoint answered 500."}}',
        },
      }),
    );
    expect(advisoriesProblem).toBe("The audit endpoint answered 500.");
  });

  it("draws what led to an error from version 11 on, which is read as sentences", async () => {
    const shell = new RecordedProject("pnpm-lock.yaml", {}, () => ({
      exitCode: 1,
      stdout: `✓ Lockfile passes supply-chain policies (verified 564ms ago)
Error: ERR_PNPM_NO_MATCHING_VERSION

  × installing dependencies
  ├─▶ Failed to resolve dependency tree: No matching version found for
  │   acme-logger@9.0.0 while fetching it from https://registry.example.com/
  │   
  │   Failed to resolve acme-logger@9.0.0
  ╰─▶ No matching version found for acme-logger@9.0.0 while fetching it from https://
      registry.example.com/
  help: The latest release of acme-logger is "2.0.0".
        
        Other releases are:
          * beta: 3.0.0-beta.2
        
        If you need the full list of all 32 published versions run "pnpm view
        acme-logger versions".
`,
    }));
    const { reason } = await pnpm.update(shell, [
      { name: "acme-logger", wanted: "9.0.0", range: null, development: false },
    ]);
    expect(reason).toBe(`ERR_PNPM_NO_MATCHING_VERSION
Failed to resolve dependency tree: No matching version found for acme-logger@9.0.0 while fetching it from https://registry.example.com/
Failed to resolve acme-logger@9.0.0
help: The latest release of acme-logger is "2.0.0".`);
  });

  it("leaves the manifest's ranges alone when they allow the update, and what is installed in doubt when it fails", async () => {
    const shell = new RecordedProject("pnpm-lock.yaml", {}, () => ({
      exitCode: 1,
      stdout: `Packages: +1 -1
 ERR_PNPM_FETCH_404  GET http://127.0.0.1:4874/npm/acme-logger.tgz: Not Found - 404

This error happened while installing a direct dependency of /workspace
`,
    }));
    const attempt = await pnpm.update(shell, [
      { name: "acme-logger", wanted: "1.1.0", range: null, development: false },
    ]);
    expect(shell.commands).toEqual(["pnpm update acme-logger --no-save"]);
    expect(attempt).toMatchObject({
      ok: false,
      reason: "ERR_PNPM_FETCH_404  GET http://127.0.0.1:4874/npm/acme-logger.tgz: Not Found - 404",
      unsettled: true,
    });
  });
});

describe("Yarn", () => {
  const LOCK = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1


acme-logger@^1.0.0, acme-logger@^1.0.1:
  version "1.0.0"
  resolved "http://127.0.0.1:4874/npm/acme-logger/-/acme-logger-1.0.0.tgz#aaaa"

"@acme/kit@^3.0.0":
  version "3.1.0"

acme-vuln@1.2.0:
  version "1.2.0"
`;
  const line = (type: string, data: unknown) => JSON.stringify({ type, data });
  const ADVISORY = line("auditAdvisory", {
    resolution: { id: 1000001, path: "acme-vuln", dev: false },
    advisory: {
      id: 1000001,
      module_name: "acme-vuln",
      cves: ["CVE-2026-20002"],
      severity: "critical",
      title: "Prototype pollution in acme-vuln",
      url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
      vulnerable_versions: "<1.2.1",
      findings: [{ version: "1.2.0" }],
    },
  });

  const project = (answers: Readonly<Record<string, Recorded>> = {}) =>
    new RecordedProject("yarn.lock", { "package.json": MANIFEST, "yarn.lock": LOCK }, (command) =>
      command in answers
        ? answers[command]
        : (NOTHING_INSTALLED(command) ??
          {
            "yarn --version": { stdout: "1.22.22\n" },
            "yarn outdated --json": {
              exitCode: 1,
              stdout: [
                line("info", "Color legend : ..."),
                line("table", {
                  head: ["Package", "Current", "Wanted", "Latest", "Package Type", "URL"],
                  body: [["acme-logger", "1.0.0", "1.1.0", "2.0.0", "dependencies", "https://example.com"]],
                }),
              ].join("\n"),
            },
            "yarn audit --json": {
              exitCode: 16,
              // Once for each way that leads to the package.
              stdout: [ADVISORY, ADVISORY, line("auditSummary", {})].join("\n"),
            },
          }[command]),
    );

  it("reads its table, its advisories and the versions of its lock file", async () => {
    const { packages, advisories, problem, advisoriesProblem } = await yarn.check(project());
    expect([problem, advisoriesProblem]).toEqual([null, null]);
    const found = byName(packages);
    expect(found.get("acme-logger")).toMatchObject({
      current: "1.0.0",
      compatible: "1.1.0",
      latest: "2.0.0",
    });
    expect(found.get("acme-vuln")).toMatchObject({ current: "1.2.0", compatible: null, latest: null });
    expect(advisories).toHaveLength(1);
    expect(await yarn.versions(project(), ["acme-logger", "acme-vuln", "acme-old"])).toEqual(
      new Map([
        ["acme-logger", "1.0.0"],
        ["acme-vuln", "1.2.0"],
      ]),
    );
  });

  it("does not take a project's own newer Yarn for the one it can read", async () => {
    const shell = project({ "yarn --version": { stdout: "4.9.2\n" } });
    expect((await yarn.check(shell)).problem).toEqual({ code: "unsupported", detail: "Yarn 4.9.2" });
    expect(shell.commands).toEqual(["yarn --version"]);
  });

  it("repeats its error without the trace of its own code", async () => {
    const { problem } = await yarn.check(
      project({
        "yarn outdated --json": {
          exitCode: 1,
          stderr: line(
            "error",
            "Outdated lockfile. Please run `yarn install` and try again.\n    at Generator.next",
          ),
        },
      }),
    );
    expect(problem).toEqual({
      code: "failed",
      detail: "Outdated lockfile. Please run `yarn install` and try again.",
    });
  });
});
