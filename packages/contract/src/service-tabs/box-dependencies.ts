import { z } from "zod";
import { workspaceFolder } from "./box-modules";
import { vulnerabilitySeverity } from "./vulnerabilities";

/** The package managers whose projects a box can check and update, in the order a folder is asked. */
export const dependencyManagers = ["composer", "npm", "pnpm", "yarn"] as const;
export const dependencyManager = z.enum(dependencyManagers);
export type DependencyManager = z.infer<typeof dependencyManager>;

/** Projects read in one workspace. Those past it are counted, never silently left out. */
export const MAX_DEPENDENCY_PROJECTS = 10;
/** Packages and advisories kept for each project, worst first. */
export const MAX_DEPENDENCY_ENTRIES = 1000;
/** Packages one update can be asked for. */
export const MAX_DEPENDENCY_UPDATES = 100;
const MAX_PACKAGE_NAME_CHARS = 214;

const COMPOSER_NAME = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/i;
const NPM_NAME = /^(?:@[a-z0-9_][a-z0-9._~-]*\/)?[a-z0-9_][a-z0-9._~-]*$/i;

/** A package's name as its manager writes it. Nothing it accepts can be read as an option. */
export const isPackageName = (manager: DependencyManager, name: string): boolean =>
  name.length <= MAX_PACKAGE_NAME_CHARS && (manager === "composer" ? COMPOSER_NAME : NPM_NAME).test(name);

const RELEASE = /^v?(\d{1,9}(?:\.\d{1,9}){0,3})(?:[-+][0-9A-Za-z.+-]{1,64})?$/;

/** Whether this is a release's number, such as `10.3.1` or `v2.0.0-beta.1`, and not a branch or a range. */
export const isReleaseVersion = (version: string): boolean => RELEASE.test(version);

const numbersOf = (version: string): number[] | null =>
  RELEASE.exec(version)?.[1]?.split(".").map(Number) ?? null;

export const versionJumps = ["major", "minor", "patch"] as const;
export type VersionJump = (typeof versionJumps)[number];

/**
 * How big the step between two releases is. Below 1.0.0 the first number that isn't zero plays the
 * major's part, as package managers read it. Null when either is not a release, or nothing moved up.
 */
export function versionJump(from: string, to: string): VersionJump | null {
  const before = numbersOf(from);
  const after = numbersOf(to);
  if (before === null || after === null) {
    return null;
  }
  const length = Math.max(before.length, after.length, 3);
  const at = Array.from({ length }, (_, index) => index).find(
    (index) => (before[index] ?? 0) !== (after[index] ?? 0),
  );
  if (at === undefined || (after[at] ?? 0) < (before[at] ?? 0)) {
    return null;
  }
  const leading = before.findIndex((number) => number !== 0);
  const major = leading === -1 ? 2 : Math.min(leading, 2);
  return at <= major ? "major" : at === major + 1 && at < 2 ? "minor" : "patch";
}

/** A package with something to say: a newer version, a known vulnerability, or nobody behind it any more. */
export const dependencyPackage = z.object({
  copies: z
    .array(
      z.object({
        version: z.string(),
        path: z.string(),
        direct: z.boolean(),
        advisories: z.array(z.string()),
      }),
    )
    .optional(),
  name: z.string(),
  /** Asked for by the project itself. Otherwise another package brought it in. */
  direct: z.boolean(),
  /** Only there for development. */
  development: z.boolean(),
  /** The versions the project's manifest allows. Null for a package it does not name. */
  constraint: z.string().nullable(),
  /** The version the project is locked to. */
  current: z.string(),
  /** The newest version the project allows as it is. Null when that is the one it has. */
  compatible: z.string().nullable(),
  /** The newest version of all, when the project does not get it as it stands: it would have to allow it first, or move another package that holds this one back. */
  latest: z.string().nullable(),
  /**
   * Its authors no longer stand behind it: an abandoned Composer package, or a version deprecated on an
   * npm registry. They may say why, and name what replaces it.
   */
  deprecated: z.object({ message: z.string().nullable(), replacement: z.string().nullable() }).nullable(),
});
export type DependencyPackage = z.infer<typeof dependencyPackage>;

/** One known vulnerability of a version the project is locked to. */
export const dependencyAdvisory = z.object({
  /** The CVE when it has one, otherwise the identifier its source gives it. */
  id: z.string(),
  packageName: z.string(),
  severity: vulnerabilitySeverity,
  title: z.string().nullable(),
  /** The versions it affects. */
  affected: z.string().nullable(),
  /** The advisory's page. Always http or https. */
  url: z.string().nullable(),
});
export type DependencyAdvisory = z.infer<typeof dependencyAdvisory>;

/**
 * Why a project's list is missing or incomplete. `tool_missing` is a manager this box does not have,
 * `unsupported` a version or a format that is not read, `not_installed` a project whose packages are not
 * installed, which its manager only compares in part, and `failed` whatever the manager itself said.
 */
export const dependencyProblemCodes = ["tool_missing", "unsupported", "not_installed", "failed"] as const;
export const dependencyProblem = z.object({
  code: z.enum(dependencyProblemCodes),
  /** In the manager's own words, where it said something. */
  detail: z.string(),
});
export type DependencyProblem = z.infer<typeof dependencyProblem>;

/** A project that asks for another Node.js than its box has. Some managers then refuse to do anything in it. */
export const dependencyNodeMismatch = z.object({
  /** The versions the project's manifest asks for, as it writes them. */
  wanted: z.string(),
  /** The version the box has. */
  current: z.string(),
  /** A version that suits the project and that a box can have. Null when there is none yet. */
  available: z.string().nullable(),
});
export type DependencyNodeMismatch = z.infer<typeof dependencyNodeMismatch>;

/** A folder of the workspace with a manager's manifest and lock file in it. */
export const dependencyProject = z.object({
  /** Relative to the workspace, where `.` is the workspace itself. */
  folder: workspaceFolder,
  manager: dependencyManager,
  /** Null when all of it was checked. What could be read in spite of a problem is still here. */
  problem: dependencyProblem.nullable(),
  /** Null when the box's Node.js suits the project, or when it does not say which it needs. */
  nodeMismatch: dependencyNodeMismatch.nullable().default(null),
  /** How many packages the project asks for by name. */
  directCount: z.number().int().nonnegative(),
  packages: z.array(dependencyPackage),
  advisories: z.array(dependencyAdvisory),
  /** Why the advisories are not known, in the manager's own words. Null when they are. */
  advisoriesProblem: z.string().nullable(),
  /** Entries past {@link MAX_DEPENDENCY_ENTRIES}, counted and not kept. */
  omitted: z.number().int().nonnegative(),
});
export type DependencyProject = z.infer<typeof dependencyProject>;

/** What the last check found, in every project of the workspace. */
export const dependencyReport = z.object({
  /** The Action that ran it, for its log. */
  actionId: z.string(),
  checkedAt: z.iso.datetime(),
  projects: z.array(dependencyProject),
  /** Projects past {@link MAX_DEPENDENCY_PROJECTS}, found and not checked. */
  projectsOmitted: z.number().int().nonnegative(),
  /** Made up by the fake driver, never by a real package manager. */
  simulated: z.boolean(),
});
export type DependencyReport = z.infer<typeof dependencyReport>;

/**
 * What became of one package. `unchanged` is a manager that accepted the update and kept the version it
 * had, `skipped` one the update never got to.
 */
export const dependencyOutcomes = ["updated", "unchanged", "failed", "skipped"] as const;
export const dependencyOutcome = z.enum(dependencyOutcomes);
export type DependencyOutcome = z.infer<typeof dependencyOutcome>;

export const dependencyUpdateResult = z.object({
  name: z.string(),
  from: z.string(),
  /** The version it was asked to reach. */
  wanted: z.string(),
  /** The version it is at now. */
  to: z.string(),
  outcome: dependencyOutcome,
  review: z.array(z.string()).optional(),
  /**
   * Why it did not get there, in the manager's own words. Refused over `brokenPatches`, its first line only
   * says that, and those after it why some of them could not be tried.
   */
  reason: z.string().nullable(),
  /**
   * The project's own patches that don't apply to the version it was asked to reach, by their file, or their
   * address for one that Composer downloads. It was refused for them, or updated in spite of them when that
   * was asked for, and they are to be made again.
   */
  brokenPatches: z.array(z.string()).default([]),
});
export type DependencyUpdateResult = z.infer<typeof dependencyUpdateResult>;

/** The last update run in a box, package by package. */
export const dependencyUpdate = z.object({
  actionId: z.string(),
  finishedAt: z.iso.datetime(),
  folder: workspaceFolder,
  manager: dependencyManager,
  results: z.array(dependencyUpdateResult),
});
export type DependencyUpdate = z.infer<typeof dependencyUpdate>;

/** GET /api/v1/projects/{project}/services/{service}/box/dependencies */
export const boxDependencies = z.object({
  /** The managers run in the box, so it has to be running. Null when it is, otherwise why not. */
  unavailable: z.enum(["not_deployed", "not_running"]).nullable(),
  report: dependencyReport.nullable(),
  lastUpdate: dependencyUpdate.nullable(),
});
export type BoxDependencies = z.infer<typeof boxDependencies>;

export const dependencyTargets = ["compatible", "latest"] as const;
export const dependencyTarget = z.enum(dependencyTargets);
export type DependencyTarget = z.infer<typeof dependencyTarget>;

/**
 * POST .../box/dependencies/update: the packages to update, each on its own. An exact version must
 * fit the current manifest. Older servers reject the unfamiliar target rather than updating further.
 */
export const updateBoxDependenciesRequest = z.object({
  folder: workspaceFolder,
  manager: dependencyManager,
  packages: z
    .array(
      z
        .object({
          name: z.string().min(1, "Required").max(MAX_PACKAGE_NAME_CHARS, "This is too long"),
          /** `latest` widens what the project's manifest allows, which can need changes to its code. */
          to: z.enum(["compatible", "latest", "exact"]).default("compatible"),
          version: z
            .string()
            .regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}$/)
            .optional(),
        })
        .refine(
          (p) => (p.to === "exact") === (p.version !== undefined),
          "Exact updates require a release number.",
        ),
    )
    .min(1, "Choose at least one package")
    .max(MAX_DEPENDENCY_UPDATES, `Update at most ${MAX_DEPENDENCY_UPDATES} packages at once`)
    .refine(
      (packages) => new Set(packages.map(({ name }) => name)).size === packages.length,
      "Lists the same package twice",
    ),
  /**
   * Keeps an update after which patches of the project's own no longer apply. Without it, such an update is
   * put back, so that no change made to a package on purpose is lost unnoticed.
   */
  allowBrokenPatches: z.boolean().default(false),
});
export type UpdateBoxDependenciesRequest = z.input<typeof updateBoxDependenciesRequest>;
