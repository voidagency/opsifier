import { isDeepStrictEqual } from "node:util";
import { type DependencyAdvisory, type DependencyPackage, isPackageName } from "@opsifier/contract";
import { z } from "zod";
import type { WorkspaceRun } from "../../box/workspace-run";
import { matches } from "../../dependency-watch/audit";
import { readToolOutput } from "./audit-output";
import { asksForPatches, PATCHES_PLUGIN, skippedPatches } from "./composer-patches";
import { type Attempt, attemptOf, INSTALLING_FIRST, type Manager, type UpdateRequest } from "./manager";
import type { Wanted } from "./manifest";
import { networkFailureIn } from "./network";
import { type ProjectShell, textOf } from "./shell";
import { clip, jsonIn, reasonOf, severityOf, webLink } from "./text";
import { beyondReach } from "./versions";

const MAX_NAME = 214;
const MAX_VERSION = 100;
const MAX_TEXT = 300;

const QUIET = ["--no-interaction", "--no-ansi"];
const CHANGE = [...QUIET, "--no-progress"];

const text = z.string().optional().catch(undefined);
const requirements = z.record(z.string(), z.string()).optional().catch(undefined);

const manifestFile = z.object({ require: requirements, "require-dev": requirements });

const lockedPackage = z.object({
  name: z.string(),
  version: z.string(),
  source: z.object({ reference: text }).nullish().catch(undefined),
  dist: z.object({ reference: text }).nullish().catch(undefined),
});
const lockFile = z.object({
  packages: z.array(z.unknown()).optional().catch(undefined),
  "packages-dev": z.array(z.unknown()).optional().catch(undefined),
});

const outdatedReport = z.object({ locked: z.array(z.unknown()) });
const outdatedPackage = z.object({
  name: z.string(),
  latest: text,
  warning: text,
  abandoned: z.union([z.boolean(), z.string()]).optional().catch(undefined),
});

/** PHP writes an empty map as an empty list. */
const mapOf = <T extends z.ZodType>(value: T) =>
  z.record(z.string(), value).or(z.array(z.unknown()).transform(() => ({}) as Record<string, z.infer<T>>));
const advisory = z.object({
  advisoryId: text,
  title: text,
  cve: z.string().nullish().catch(undefined),
  link: z.string().nullish().catch(undefined),
  affectedVersions: text,
  severity: z.string().nullish().catch(undefined),
});
const auditReport = z.object({
  // A version released without an index of its own comes as a map of its position to the advisory.
  advisories: mapOf(z.union([z.array(z.unknown()), z.record(z.string(), z.unknown())])),
  abandoned: mapOf(z.string().nullable()).optional().catch(undefined),
});

/** What a locked package is at, written as Composer prints it: a branch comes with its commit. */
function lockedVersion(entry: z.infer<typeof lockedPackage>): string {
  const branch = entry.version.startsWith("dev-") || entry.version.endsWith("-dev");
  const commit = entry.source?.reference ?? entry.dist?.reference;
  return branch && commit !== undefined && commit.length === 40
    ? `${entry.version} ${commit.slice(0, 7)}`
    : entry.version;
}

interface Locked {
  version: string;
  development: boolean;
}

export function readComposerLock(raw: string): Map<string, Locked> {
  const parsed = lockFile.safeParse(jsonIn(raw));
  const locked = new Map<string, Locked>();
  if (!parsed.success) {
    return locked;
  }
  for (const [list, development] of [
    [parsed.data.packages, false],
    [parsed.data["packages-dev"], true],
  ] as const) {
    for (const item of list ?? []) {
      const entry = lockedPackage.safeParse(item);
      if (entry.success && isPackageName("composer", entry.data.name)) {
        locked.set(entry.data.name.toLowerCase(), {
          version: lockedVersion(entry.data).slice(0, MAX_VERSION),
          development,
        });
      }
    }
  }
  return locked;
}

/** What the project asks for by name. PHP itself and its extensions are named there too, without a `/`. */
export function readComposerManifest(raw: string): Map<string, Wanted> | null {
  const parsed = manifestFile.safeParse(jsonIn(raw));
  if (!parsed.success) {
    return null;
  }
  const wanted = new Map<string, Wanted>();
  for (const [list, development] of [
    [parsed.data.require, false],
    [parsed.data["require-dev"], true],
  ] as const) {
    for (const [name, constraint] of Object.entries(list ?? {})) {
      if (isPackageName("composer", name)) {
        wanted.set(name.toLowerCase(), { constraint: constraint.slice(0, MAX_VERSION), development });
      }
    }
  }
  return wanted;
}

const UPGRADE = /^\s+- Upgrading (\S+) \((.+) => (.+?)\)/;

/** What an update would move, read from its list of changes to the lock file. */
export function readUpgrades(lines: readonly string[]): Map<string, string> {
  const upgrades = new Map<string, string>();
  const start = lines.findIndex((line) => line.startsWith("Lock file operations"));
  if (start === -1) {
    return upgrades;
  }
  // The same packages follow once more, as what would be installed.
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("Installing dependencies") || line.startsWith("Package operations")) {
      break;
    }
    const [, name, , to] = UPGRADE.exec(line) ?? [];
    if (name !== undefined && to !== undefined && isPackageName("composer", name)) {
      upgrades.set(name.toLowerCase(), to.slice(0, MAX_VERSION));
    }
  }
  return upgrades;
}

/** Composer frames an error between the place it comes from and the way to call the command. */
const ERROR_ORIGIN = /^In \S+\.php line \d+:$/;
const NOISE =
  /^(?:Loading composer repositories|Updating dependencies|Warning: Accessing|Writing lock file|Use the option --with-all-dependencies)/;

/** The lines that say why Composer stopped, out of everything it printed. */
export function composerReason(tail: readonly string[]): readonly string[] {
  const unresolved = tail.findIndex((line) => line.startsWith("Your requirements could not be resolved"));
  if (unresolved !== -1) {
    return tail.slice(unresolved + 1).filter((line) => !NOISE.test(line));
  }
  const origin = tail.findLastIndex((line) => ERROR_ORIGIN.test(line));
  if (origin !== -1) {
    const end = tail.findIndex((line, index) => index > origin && line.includes(" [--"));
    return tail.slice(origin + 1, end === -1 ? undefined : end);
  }
  return tail.filter((line) => !NOISE.test(line)).slice(-4);
}

function advisoriesOf(report: z.infer<typeof auditReport>): DependencyAdvisory[] {
  const found: DependencyAdvisory[] = [];
  for (const [name, list] of Object.entries(report.advisories)) {
    for (const item of Array.isArray(list) ? list : Object.values(list)) {
      const entry = advisory.safeParse(item);
      const id = entry.success ? (clip(entry.data.cve, 60) ?? clip(entry.data.advisoryId, 60)) : null;
      if (entry.success && id !== null && isPackageName("composer", name)) {
        found.push({
          id,
          packageName: name.toLowerCase(),
          severity: severityOf(entry.data.severity),
          title: clip(entry.data.title, MAX_TEXT),
          affected: clip(entry.data.affectedVersions, MAX_TEXT),
          url: webLink(entry.data.link),
        });
      }
    }
  }
  return found;
}

/**
 * The versions the project allows as it is, all its packages moving together: the same question as a
 * plain `composer update`, answered without changing anything. Composer refuses to answer while the only
 * version a project allows of a package has a known vulnerability. That is said by the advisories, so
 * here it must not hide the updates of everything else.
 */
async function askUpgrades(
  shell: ProjectShell,
): Promise<{ upgrades: Map<string, string>; reason: string | null }> {
  const command = ["composer", "update", "--dry-run", ...CHANGE];
  let run = await shell.listen(command);
  if (run.exitCode !== 0) {
    const second = await shell.listen([...command, "--no-security-blocking"]);
    run = second.exitCode === 0 ? second : run;
  }
  return { upgrades: readUpgrades(run.tail), reason: attemptOf(run, composerReason).reason };
}

const NO_PATCH_PROGRAM =
  "Composer needs the program patch to apply the project's own patches, and this box was built without it. Deploy the box again to add it.";

/** Ends an install, or an update, which is one as well, with the patches it went on without. */
function installedBy(run: Pick<WorkspaceRun, "exitCode" | "tail">): Attempt {
  const attempt = attemptOf(run, composerReason);
  if (!attempt.ok) {
    return attempt;
  }
  const skipped = skippedPatches(run.tail);
  const untried = new Map([...skipped].flatMap(([patch, why]) => (why === null ? [] : [[patch, why]])));
  const cut = [...untried.values()].find((why) => networkFailureIn([why]) !== null);
  // It may well apply: nobody knows, and installing again is what tells.
  return cut === undefined
    ? { ...attempt, brokenPatches: [...skipped.keys()], untriedPatches: untried }
    : { ok: false, reason: `The network failed: ${cut}`, unsettled: true };
}

export const coreSet = new Set([
  "drupal/core-recommended",
  "drupal/core-composer-scaffold",
  "drupal/core",
  "drupal/core-dev",
]);
const symfony = (name: string) => name.startsWith("symfony/");
// A partial list is useful for a check, but cannot prove that a solver left unrelated packages alone.
const coreEntry = z.looseObject({
  name: z.string().refine((name) => isPackageName("composer", name)),
  version: z.string(),
  require: z.record(z.string(), z.string()).optional(),
});
const coreLock = z.object({
  packages: z.array(coreEntry),
  "packages-dev": z.array(coreEntry).optional(),
});

function corePackages(raw: string) {
  const lock = coreLock.parse(JSON.parse(raw));
  const packages = new Map<string, { entry: z.infer<typeof coreEntry>; development: boolean }>();
  for (const key of ["packages", "packages-dev"] as const) {
    for (const entry of lock[key] ?? []) {
      const name = entry.name.toLowerCase();
      if (packages.has(name)) throw new Error("Duplicate package in composer.lock.");
      packages.set(name, { entry, development: key === "packages-dev" });
    }
  }
  return packages;
}

async function updateCore(
  shell: ProjectShell,
  requests: readonly UpdateRequest[],
  before: ReturnType<typeof corePackages>,
) {
  const target = requests[0]?.wanted;
  const refuse = (reason: string) => ({ ok: false, reason, unsettled: true });
  if (!target || requests.some((r) => !coreSet.has(r.name) || r.wanted !== target))
    return refuse("Choose one Drupal core version for the whole group.");
  const present = [...coreSet].filter((name) => before.has(name));
  if (!present.length || requests.some((r) => !present.includes(r.name)))
    return refuse("Check the locked Drupal packages again.");
  const result = installedBy(
    await shell.run([
      "composer",
      "update",
      ...present.map((name) => `${name}:${target}`),
      "--with-all-dependencies",
      "--minimal-changes",
      ...CHANGE,
    ]),
  );
  if (!result.ok) return result;
  const after = corePackages(await textOf(shell, "composer.lock"));
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    if (coreSet.has(name)) {
      const entry = after.get(name)?.entry;
      if (entry?.version !== target) return refuse(`${name} did not reach ${target}.`);
      for (const [dependency, range] of Object.entries(entry.require ?? {})) {
        if (!symfony(dependency)) continue;
        const installed = after.get(dependency)?.entry.version;
        if (!installed || matches("composer", range, installed) !== true)
          return refuse(`Check the Symfony requirements of ${name} in composer.lock.`);
      }
    } else if (!symfony(name) && !isDeepStrictEqual(before.get(name), after.get(name))) {
      return refuse(`The solver also changed ${name}. Review this separately.`);
    }
  }
  const audit = await shell.ask([
    "composer",
    "audit",
    "--locked",
    "--format=json",
    "--abandoned=report",
    ...QUIET,
  ]);
  try {
    if (audit.truncated || audit.exitCode !== 0) return refuse("The locked audit failed.");
    const data = readToolOutput(audit.exitCode, audit.tail, audit.stdout.toString("utf8"), false);
    z.object({ advisories: z.union([z.strictObject({}), z.array(z.never())]) }).parse(data);
  } catch {
    return refuse("The locked audit failed or still reports vulnerabilities.");
  }
  return result;
}

export const composer: Manager = {
  id: "composer",
  label: "Composer",
  program: "composer",
  manifest: "composer.json",
  locks: ["composer.lock"],
  // Where the second version of the patches' plugin keeps what it resolved.
  otherFiles: ["patches.lock.json"],

  async check(shell) {
    const wanted = readComposerManifest(await textOf(shell, "composer.json")) ?? new Map<string, Wanted>();
    const locked = readComposerLock(await textOf(shell, "composer.lock"));

    const outdated = await shell.ask([
      "composer",
      "outdated",
      "--direct",
      "--locked",
      "--format=json",
      ...QUIET,
    ]);
    const list = outdatedReport.safeParse(jsonIn(outdated.stdout.toString("utf8")));
    if (!list.success) {
      return {
        problem: { code: "failed", detail: attemptOf(outdated, composerReason).reason ?? "" },
        directCount: wanted.size,
        packages: [],
        advisories: [],
        advisoriesProblem: null,
      };
    }
    const newest = new Map<string, z.infer<typeof outdatedPackage>>();
    for (const item of list.data.locked) {
      const entry = outdatedPackage.safeParse(item);
      if (entry.success) {
        newest.set(entry.data.name.toLowerCase(), entry.data);
      }
    }

    const { upgrades, reason } = await askUpgrades(shell);

    const audit = await shell.ask(["composer", "audit", "--locked", "--format=json", ...QUIET]);
    const report = auditReport.safeParse(jsonIn(audit.stdout.toString("utf8")));
    const advisories = report.success ? advisoriesOf(report.data) : [];
    const abandoned = report.success ? (report.data.abandoned ?? {}) : {};

    const packages: DependencyPackage[] = [];
    for (const [name, entry] of locked) {
      const direct = wanted.get(name);
      const seen = newest.get(name);
      const constraint = direct?.constraint ?? null;
      const current = entry.version;
      const compatible = upgrades.get(name) ?? null;
      const replacement = Object.hasOwn(abandoned, name) ? abandoned[name] : seen?.abandoned;
      packages.push({
        name,
        direct: direct !== undefined,
        development: direct?.development ?? entry.development,
        constraint,
        current,
        compatible,
        latest: beyondReach(clip(seen?.latest, MAX_VERSION), { constraint, current, compatible }),
        deprecated:
          replacement === undefined || replacement === false
            ? null
            : {
                message: null,
                replacement: typeof replacement === "string" ? clip(replacement, MAX_NAME) : null,
              },
      });
    }
    return {
      problem: reason === null ? null : { code: "failed", detail: reason },
      directCount: wanted.size,
      packages,
      advisories,
      advisoriesProblem: report.success ? null : (attemptOf(audit, composerReason).reason ?? ""),
    };
  },

  async prepare(shell, log) {
    const plugin = readComposerLock(await textOf(shell, "composer.lock")).get(PATCHES_PLUGIN);
    if (plugin === undefined) {
      // An update is already a whole install, and says by itself what is wrong with it.
      return { ok: true, reason: null };
    }
    const needsProgram =
      plugin.version.startsWith("1.") && asksForPatches(await textOf(shell, "composer.json"));
    if (needsProgram && (await shell.ask(["patch", "--version"])).exitCode !== 0) {
      return { ok: false, reason: NO_PATCH_PROGRAM };
    }
    log(INSTALLING_FIRST);
    return installedBy(await shell.run(["composer", "install", ...CHANGE]));
  },

  async update(shell, requests) {
    const group = requests.some((p) => coreSet.has(p.name));
    const before = group ? corePackages(await textOf(shell, "composer.lock")) : null;
    for (const development of [false, true]) {
      const widened = requests.filter(
        (request): request is UpdateRequest & { range: string } =>
          request.range !== null && request.development === development,
      );
      if (widened.length > 0) {
        // Only writes the manifest: the packages all move in the one update that follows.
        const written = await shell.run([
          "composer",
          "require",
          ...(development ? ["--dev"] : []),
          ...widened.map(({ name, range }) => `${name}:${range}`),
          "--no-update",
          ...CHANGE,
        ]);
        if (written.exitCode !== 0) {
          return attemptOf(written, composerReason);
        }
      }
    }
    if (before) return updateCore(shell, requests, before);
    const names = requests.map(({ name, exact, wanted }) => (exact ? `${name}:${wanted}` : name));
    return installedBy(
      await shell.run(["composer", "update", ...names, "--with-all-dependencies", ...CHANGE]),
    );
  },

  async versions(shell, names) {
    const locked = readComposerLock(await textOf(shell, "composer.lock"));
    return new Map(
      names.flatMap((name) => {
        const version = locked.get(name)?.version;
        return version === undefined ? [] : [[name, version]];
      }),
    );
  },

  async reinstall(shell) {
    return attemptOf(await shell.run(["composer", "install", ...CHANGE]), composerReason);
  },

  async explain(shell, name, version) {
    const run = await shell.ask(["composer", "why-not", name, version, "--locked", ...QUIET]);
    return reasonOf(
      run.stdout
        .toString("utf8")
        .split("\n")
        .filter((line) => line.trim() !== "" && !line.startsWith("Not finding what you were looking for"))
        .map((line) => line.replace(/\s+/g, " ").trim()),
    );
  },
};
