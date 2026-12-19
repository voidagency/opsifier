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
      { name: "acme/logger", wanted: "2.0.0", range: "^2.0.0", development: false },
      { name: "acme/uptodate", wanted: "6.0.0", range: "^6.0.0", development: true },
      { name: "acme/pinned", wanted: "1.1.0", range: null, development: false },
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

// What Composer 2.11 printed around cweagans/composer-patches, 1.7.3 and then 2.0.0.
describe("the patches of a Composer project", () => {
  const QUIET = "--no-interaction --no-ansi --no-progress";
  const KIT = { name: "acme/kit", wanted: "2.0.0", range: null, development: false };
  const applied = `Package operations: 0 installs, 1 update, 0 removals
  - Upgrading acme/kit (1.0.0 => 2.0.0): Extracting archive
  - Applying patches for acme/kit
    patches/loop.patch (Let it loop)
`;
  const skipped = (why = "Cannot apply patch patches/loop.patch") =>
    `${applied}   Could not apply patch! Skipping. The error was: ${why}

Generating autoload files
`;

  const patched = (
    answer: (command: string) => Recorded | undefined,
    { plugin = "1.7.3", patches = { "acme/kit": { "Let it loop": "patches/loop.patch" } } as unknown } = {},
  ) =>
    new RecordedProject(
      "composer.lock",
      {
        "composer.json": JSON.stringify({ name: "acme/site", extra: { patches } }),
        "composer.lock": JSON.stringify({
          packages: [
            { name: "acme/kit", version: "1.0.0" },
            { name: "cweagans/composer-patches", version: plugin },
          ],
        }),
      },
      (command) => answer(command) ?? (command === "patch --version" ? { stdout: "GNU patch 2.8.1" } : {}),
    );

  it("are named when an update leaves them without effect, though Composer ends well", async () => {
    const attempt = await composer.update(
      patched(() => ({ stderr: skipped() })),
      [KIT],
    );
    expect(attempt).toMatchObject({ ok: true, brokenPatches: ["patches/loop.patch"] });
    expect(
      await composer.update(
        patched(() => ({ stderr: applied })),
        [KIT],
      ),
    ).toMatchObject({ ok: true, brokenPatches: [] });
  });

  it("come with the reason when one can't be downloaded", async () => {
    const why = 'The "https://example.com/12.diff" file could not be downloaded (HTTP/1.1 404 Not Found)';
    const attempt = await composer.update(
      patched(() => ({ stderr: skipped(why) })),
      [KIT],
    );
    expect(attempt.untriedPatches?.get("patches/loop.patch")).toBe(why);
  });

  it("fail the update when it is the network that kept one away", async () => {
    const why = 'The "https://example.com/12.diff" file could not be downloaded: Connection timed out';
    const attempt = await composer.update(
      patched(() => ({ stderr: skipped(why) })),
      [KIT],
    );
    expect(attempt).toEqual({ ok: false, reason: `The network failed: ${why}`, unsettled: true });
  });

  it("stop Composer in a project that asks for it, which says so in its own words", async () => {
    const usage = "update [--with WITH] [--prefer-source] [--] [<packages>...]";
    const strict = `${skipped()}
In Patches.php line 331:

  Cannot apply patch Let it loop (patches/loop.patch)!

${usage}
`;
    const second = `  - Patching acme/kit

In Patches.php line 288:

  No available patcher was able to apply patch patches/loop.patch to acme/kit

${usage}
`;
    for (const [stderr, reason] of [
      [strict, "Cannot apply patch Let it loop (patches/loop.patch)!"],
      [second, "No available patcher was able to apply patch patches/loop.patch to acme/kit"],
    ]) {
      const attempt = await composer.update(
        patched(() => ({ stderr, exitCode: 1 })),
        [KIT],
      );
      expect(attempt).toMatchObject({ ok: false, reason });
      // It would stop there again, so there is nothing to keep anyway.
      expect(attempt.brokenPatches).toBeUndefined();
    }
  });

  it("are tried on the project as it is first, which tells those that already don't apply", async () => {
    const log: string[] = [];
    const shell = patched((command) =>
      command.startsWith("composer install") ? { stderr: skipped() } : undefined,
    );
    const attempt = await composer.prepare?.(shell, (line) => log.push(line));
    expect(attempt).toMatchObject({ ok: true, brokenPatches: ["patches/loop.patch"] });
    expect(shell.commands).toEqual(["patch --version", `composer install ${QUIET}`]);
    expect(log).toEqual(["Installing the project as it is"]);
  });

  it("need a program that a box built before has not, and nothing is updated without it", async () => {
    const shell = patched((command) => (command === "patch --version" ? { exitCode: 127 } : undefined));
    const attempt = await composer.prepare?.(shell, () => {});
    expect(attempt?.ok).toBe(false);
    expect(attempt?.reason).toContain("Deploy the box again to add it.");
    expect(shell.commands).toEqual(["patch --version"]);
  });

  it.each([
    ["the second version, which has its own", { plugin: "2.0.0" }],
    ["a project that asks for none", { patches: [] }],
  ])("do not need that program with %s", async (_name, options) => {
    const shell = patched(() => undefined, options);
    expect(await composer.prepare?.(shell, () => {})).toMatchObject({ ok: true });
    expect(shell.commands).toEqual([`composer install ${QUIET}`]);
  });

  it("ask nothing of a project without the plugin", async () => {
    const log: string[] = [];
    const shell = project();
    expect(await composer.prepare?.(shell, (line) => log.push(line))).toEqual({ ok: true, reason: null });
    expect([...shell.commands, ...log]).toEqual([]);
  });
});

describe("Drupal core", () => {
  const names = [
    "drupal/core",
    "drupal/core-recommended",
    "drupal/core-composer-scaffold",
    "drupal/core-dev",
  ];
  const lock = (version: string, extra = "1.0.0") =>
    JSON.stringify({
      packages: [
        ...names.map((name) => ({ name, version })),
        { name: "symfony/http-kernel", version: version === "10.6.24" ? "6.4.2" : "6.4.1" },
        { name: "other/module", version: extra },
      ],
    });
  it.each([
    "ok",
    "misaligned",
    "unrelated",
    "unavailable",
    "repository error",
    "ignored advisory",
    "malformed",
    "symfony mismatch",
    "symfony missing",
    "reference changed",
  ])("checks locked versions and the locked audit (%s)", async (mode) => {
    const shell: RecordedProject = new RecordedProject(
      "composer.lock",
      { "composer.lock": lock("10.6.23") },
      (cmd): Recorded => {
        if (cmd.startsWith("composer update ")) {
          shell.files.set(
            "composer.lock",
            lock(mode === "misaligned" ? "10.6.23" : "10.6.24", mode === "unrelated" ? "1.0.1" : "1.0.0"),
          );
          const next = JSON.parse(shell.files.get("composer.lock") ?? "null");
          next.packages[1].require = {
            "symfony/http-kernel": mode === "symfony mismatch" ? "~v7.1.0" : "~v6.4.2",
          };
          if (mode === "symfony missing") next.packages.splice(4, 1);
          if (mode === "reference changed") next.packages[5].source = { reference: "b".repeat(40) };
          shell.files.set("composer.lock", JSON.stringify(next));
          return {};
        }
        if (cmd.startsWith("composer audit --locked")) {
          if (mode === "ignored advisory")
            return { stdout: '{"advisories":[],"ignored-advisories":{"other/module":[{}]}}' };
          if (mode === "malformed") return { stdout: '{"advisories":[{}]}' };
          if (mode === "repository error")
            return { stdout: '{"advisories":[],"errors":["registry unavailable"]}' };
          return { stdout: '{"advisories":[]}', exitCode: mode === "unavailable" ? 2 : 0 };
        }
        throw Error("Unexpected command");
      },
    );
    const result = await composer.update(shell, [
      { name: "drupal/core-recommended", wanted: "10.6.24", range: null, development: false },
    ]);
    for (const name of names) expect(shell.commands[0]).toContain(`${name}:10.6.24`);
    expect(result.ok).toBe(mode === "ok");
    if (mode === "ok") expect(shell.commands[1]).toContain("audit --locked");
  });
});
