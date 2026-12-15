import { describe, expect, it } from "vitest";
import { composer } from "./composer";
import { type Recorded, RecordedProject } from "./testing";

// Everything below is what Composer 2.11 printed for a project of made-up packages, cut to what is read.

const MANIFEST = JSON.stringify({
  name: "acme/site",
  require: {
    php: ">=8.3",
    "ext-gd": "*",
    "acme/logger": "^1.0",
    "acme/pinned": "~1.2.3",
    "acme/recommended": "^10.2",
    "acme/vuln": "^1.2",
    "acme/old": "^1.0",
    "acme/edge": "dev-main",
  },
  "require-dev": { "acme/uptodate": "^5.0" },
});

const LOCK = JSON.stringify({
  packages: [
    { name: "acme/core", version: "10.2.1", type: "library" },
    {
      name: "acme/edge",
      version: "dev-main",
      source: { type: "git", reference: "387c4ed72848775d238143ae837f40678a2f3a66" },
    },
    { name: "acme/logger", version: "1.0.0" },
    { name: "acme/old", version: "1.0.0" },
    { name: "acme/pinned", version: "1.2.3" },
    { name: "acme/recommended", version: "10.2.1" },
    { name: "acme/vuln", version: "1.2.0" },
  ],
  "packages-dev": [{ name: "acme/uptodate", version: "5.0.0" }],
});

const outdated = (name: string, version: string, latest: string, status: string) => ({
  name,
  "direct-dependency": true,
  source: null,
  version,
  latest,
  "latest-status": status,
  abandoned: false,
});

const OUTDATED = JSON.stringify({
  locked: [
    outdated("acme/logger", "1.0.0", "2.0.0", "update-possible"),
    outdated("acme/pinned", "1.2.3", "1.3.0", "update-possible"),
    outdated("acme/recommended", "10.2.1", "11.0.0", "update-possible"),
    outdated("acme/vuln", "1.2.0", "1.2.1", "semver-safe-update"),
    { ...outdated("acme/old", "1.0.0", "1.0.0", "up-to-date"), abandoned: "acme/logger" },
    { ...outdated("acme/edge", "dev-main 387c4ed", "dev-main 99aabbc", "semver-safe-update") },
  ],
});

const DRY_RUN = `Loading composer repositories with package information
Updating dependencies
Lock file operations: 0 installs, 6 updates, 0 removals
  - Upgrading acme/core (10.2.1 => 10.3.0)
  - Upgrading acme/edge (dev-main 387c4ed => dev-main 99aabbc)
  - Upgrading acme/logger (1.0.0 => 1.1.0)
  - Upgrading acme/pinned (1.2.3 => 1.2.4)
  - Upgrading acme/recommended (10.2.1 => 10.3.0)
  - Upgrading acme/vuln (1.2.0 => 1.2.1)
Installing dependencies from lock file (including require-dev)
Package operations: 0 installs, 1 update, 0 removals
  - Upgrading acme/core (10.2.0 => 9.9.9)
Package acme/old is abandoned, you should avoid using it. Use acme/logger instead.
`;

const AUDIT = JSON.stringify({
  advisories: {
    "acme/vuln": [
      {
        advisoryId: "ACME-2026-0001",
        packageName: "acme/vuln",
        affectedVersions: "<1.2.1",
        title: "Remote code execution in the vuln library",
        cve: "CVE-2026-10001",
        link: "https://example.com/advisories/ACME-2026-0001",
        severity: "high",
      },
    ],
  },
  abandoned: { "acme/old": "acme/logger" },
  filter: [],
  cooldown: [],
});

const INSECURE = `Loading composer repositories with package information
Updating dependencies
Your requirements could not be resolved to an installable set of packages.

  Problem 1
    - Root composer.json requires acme/vuln 1.2.0, found acme/vuln[1.2.0] but these were not loaded, because they are affected by security advisories ("ACME-2026-0001").

Use the option --with-all-dependencies (-W) to allow upgrades, downgrades and removals for packages currently locked to specific versions.
`;

const project = (answers: Partial<Record<"outdated" | "dryRun" | "secondRun" | "audit", Recorded>> = {}) =>
  new RecordedProject("composer.lock", { "composer.json": MANIFEST, "composer.lock": LOCK }, (command) => {
    if (command.startsWith("composer outdated")) {
      return answers.outdated ?? { stdout: OUTDATED, stderr: "Warning: Accessing a registry over http" };
    }
    if (command.includes("--no-security-blocking")) {
      return answers.secondRun ?? { stderr: DRY_RUN };
    }
    if (command.startsWith("composer update --dry-run")) {
      return answers.dryRun ?? { stderr: DRY_RUN };
    }
    return command.startsWith("composer audit")
      ? (answers.audit ?? { stdout: AUDIT, exitCode: 1 })
      : undefined;
  });

describe("checking a Composer project", () => {
  it("tells what the project allows from what it would have to allow first", async () => {
    const { packages, directCount, problem } = await composer.check(project());
    expect(problem).toBeNull();
    // PHP and its extensions are asked for in the same list, and are not packages.
    expect(directCount).toBe(7);
    const byName = new Map(packages.map((entry) => [entry.name, entry]));
    expect(byName.get("acme/recommended")).toEqual({
      name: "acme/recommended",
      direct: true,
      development: false,
      constraint: "^10.2",
      current: "10.2.1",
      compatible: "10.3.0",
      latest: "11.0.0",
      deprecated: null,
    });
    expect(byName.get("acme/vuln")).toMatchObject({ compatible: "1.2.1", latest: null });
    expect(byName.get("acme/core")).toMatchObject({ direct: false, constraint: null, compatible: "10.3.0" });
    expect(byName.get("acme/uptodate")).toMatchObject({ development: true, compatible: null, latest: null });
    expect(byName.get("acme/old")).toMatchObject({
      deprecated: { message: null, replacement: "acme/logger" },
    });
  });

  it("says which commit a branch is at, and never calls its next commit a release", async () => {
    const { packages } = await composer.check(project());
    expect(packages.find(({ name }) => name === "acme/edge")).toMatchObject({
      current: "dev-main 387c4ed",
      compatible: "dev-main 99aabbc",
      latest: null,
    });
  });

  it("reads the advisories, by their CVE where they have one", async () => {
    const { advisories, advisoriesProblem } = await composer.check(project());
    expect(advisoriesProblem).toBeNull();
    expect(advisories).toEqual([
      {
        id: "CVE-2026-10001",
        packageName: "acme/vuln",
        severity: "high",
        title: "Remote code execution in the vuln library",
        affected: "<1.2.1",
        url: "https://example.com/advisories/ACME-2026-0001",
      },
    ]);
  });

  it("accepts the empty lists PHP writes for empty maps", async () => {
    const { advisories, advisoriesProblem } = await composer.check(
      project({ audit: { stdout: '{"advisories":[],"abandoned":[]}' } }),
    );
    expect(advisories).toEqual([]);
    expect(advisoriesProblem).toBeNull();
  });

  it("still finds the updates when a version the project is stuck on has a known vulnerability", async () => {
    const shell = project({ dryRun: { stderr: INSECURE, exitCode: 2 } });
    const { packages, problem } = await composer.check(shell);
    expect(problem).toBeNull();
    expect(packages.find(({ name }) => name === "acme/logger")).toMatchObject({ compatible: "1.1.0" });
  });

  it("keeps what it could read when the project's requirements contradict each other", async () => {
    const refusal = { stderr: INSECURE, exitCode: 2 };
    const { packages, problem } = await composer.check(project({ dryRun: refusal, secondRun: refusal }));
    expect(problem?.code).toBe("failed");
    expect(problem?.detail).toMatch(/^Problem 1\n {2}- Root composer\.json requires acme\/vuln 1\.2\.0/);
    expect(problem?.detail).not.toContain("--with-all-dependencies");
    expect(packages.find(({ name }) => name === "acme/logger")).toMatchObject({
      compatible: null,
      latest: "2.0.0",
    });
  });

  it("repeats Composer's own error, without where in its code it comes from", async () => {
    const { problem, packages } = await composer.check(
      project({
        outdated: {
          exitCode: 1,
          stderr: `
In JsonFile.php line 401:

  "./composer.json" does not contain valid JSON
  Parse error on line 3

outdated [--outdated] [--all] [--locked] [--] [<package>]
`,
        },
      }),
    );
    expect(problem).toEqual({
      code: "failed",
      detail: '"./composer.json" does not contain valid JSON\nParse error on line 3',
    });
    expect(packages).toEqual([]);
  });

  it("says the box ran out of memory when Composer was killed", async () => {
    const killed = { exitCode: 137, stderr: "Updating dependencies" };
    const { problem } = await composer.check(project({ dryRun: killed, secondRun: killed }));
    expect(problem?.detail).toContain("more memory");
  });
});

describe("updating with Composer", () => {
  const updating = () =>
    new RecordedProject("composer.lock", { "composer.json": MANIFEST, "composer.lock": LOCK }, () => ({}));

  it("widens the manifest first, each package in the list it is in, and then updates them together", async () => {
    const shell = updating();
    const attempt = await composer.update(shell, [
      { name: "acme/logger", range: "^2.0.0", development: false },
      { name: "acme/uptodate", range: "^6.0.0", development: true },
      { name: "acme/pinned", range: null, development: false },
    ]);
    expect(attempt.ok).toBe(true);
    const quiet = "--no-interaction --no-ansi --no-progress";
    expect(shell.commands).toEqual([
      `composer require acme/logger:^2.0.0 --no-update ${quiet}`,
      `composer require --dev acme/uptodate:^6.0.0 --no-update ${quiet}`,
      `composer update acme/logger acme/uptodate acme/pinned --with-all-dependencies ${quiet}`,
    ]);
  });

  it("explains a package that stayed where it was", async () => {
    const shell = new RecordedProject("composer.lock", {}, () => ({
      exitCode: 1,
      stderr: "Warning: Accessing a registry over http",
      stdout: `acme/conflict 1.1.0 requires acme/logger (^2.0)
acme/site     -     requires acme/logger (^1.0)
Not finding what you were looking for? Try calling \`composer require "acme/conflict:1.1.0" --dry-run\` to get another view on the problem.
`,
    }));
    expect(await composer.explain(shell, "acme/conflict", "1.1.0")).toBe(
      "acme/conflict 1.1.0 requires acme/logger (^2.0)\nacme/site - requires acme/logger (^1.0)",
    );
  });
});
