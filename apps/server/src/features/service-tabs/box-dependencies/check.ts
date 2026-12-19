import {
  type DependencyProject,
  type DependencyReport,
  MAX_DEPENDENCY_ENTRIES,
  MAX_DEPENDENCY_PROJECTS,
  type VulnerabilitySeverity,
} from "@opsifier/contract";
import type { AppDeps } from "../../../core/context";
import { AppError } from "../../../core/errors";
import type { ServiceTarget } from "../../services/service";
import { withCopies } from "./copies";
import type { ProjectFindings } from "./manager";
import { PACKAGE_JSON } from "./manifest";
import { adviceOn, nodeMismatch } from "./node-version";
import { type FoundProject, findProjects } from "./projects";
import { projectShell, type ShellOptions, textOf } from "./shell";
import { reasonOf } from "./text";

const RANK: Readonly<Record<VulnerabilitySeverity, number>> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  unknown: 4,
};
const UNAFFECTED = 5;

const nothingWith = (problem: ProjectFindings["problem"]): ProjectFindings => ({
  problem,
  directCount: 0,
  packages: [],
  advisories: [],
  advisoriesProblem: null,
});

/** Keeps the packages with something to say, the worst first, and counts what there is no room for. */
export function toProject({ folder, manager }: FoundProject, findings: ProjectFindings): DependencyProject {
  const advisories = [...findings.advisories].sort(
    (a, b) =>
      RANK[a.severity] - RANK[b.severity] ||
      a.packageName.localeCompare(b.packageName) ||
      a.id.localeCompare(b.id),
  );
  const worst = new Map<string, number>();
  for (const { packageName, severity } of advisories) {
    worst.set(packageName, Math.min(worst.get(packageName) ?? UNAFFECTED, RANK[severity]));
  }
  const rankOf = (name: string) => worst.get(name) ?? UNAFFECTED;
  const packages = findings.packages
    .filter(
      ({ name, compatible, latest, deprecated }) =>
        compatible !== null || latest !== null || deprecated !== null || worst.has(name),
    )
    .sort(
      (a, b) =>
        rankOf(a.name) - rankOf(b.name) ||
        Number(b.direct) - Number(a.direct) ||
        a.name.localeCompare(b.name),
    );
  return {
    folder,
    manager: manager.id,
    problem: findings.problem,
    nodeMismatch: findings.nodeMismatch ?? null,
    directCount: findings.directCount,
    packages: packages.slice(0, MAX_DEPENDENCY_ENTRIES),
    advisories: advisories.slice(0, MAX_DEPENDENCY_ENTRIES),
    advisoriesProblem: findings.advisoriesProblem,
    omitted:
      Math.max(0, packages.length - MAX_DEPENDENCY_ENTRIES) +
      Math.max(0, advisories.length - MAX_DEPENDENCY_ENTRIES),
  };
}

const counted = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

function describe({
  problem,
  nodeMismatch,
  packages,
  advisories,
  advisoriesProblem,
}: DependencyProject): string[] {
  const newer = packages.filter(({ compatible, latest }) => compatible !== null || latest !== null).length;
  return [
    ...(nodeMismatch === null ? [] : [`  ${adviceOn(nodeMismatch)}`]),
    ...(problem?.code === "tool_missing" || problem?.code === "unsupported"
      ? []
      : [
          [
            `  ${counted(newer, "package has", "packages have")} a newer version`,
            ...(advisoriesProblem === null
              ? [counted(advisories.length, "known vulnerability", "known vulnerabilities")]
              : []),
          ].join(", "),
        ]),
    ...(problem === null ? [] : explain(problem)),
    ...(advisoriesProblem === null
      ? []
      : ["  The known vulnerabilities could not be asked for:", ...indented(advisoriesProblem)]),
  ];
}

const indented = (text: string): string[] =>
  text === "" ? ["    no reason given"] : text.split("\n").map((line) => `    ${line}`);

function explain({ code, detail }: NonNullable<DependencyProject["problem"]>): string[] {
  switch (code) {
    case "tool_missing":
      return ["  This box does not have the program it needs: add it to the box's modules"];
    case "unsupported":
      return [`  ${detail} is not a version this can read`];
    case "not_installed":
      return ["  Its packages are not installed, so it could only be compared in part"];
    case "failed":
      return ["  It could not be checked in full:", ...indented(detail)];
  }
}

const labelOf = ({ folder, manager }: FoundProject): string =>
  `${manager.label} project in ${folder === "." ? "the workspace's root" : folder}`;

async function checkProject(
  deps: AppDeps,
  target: ServiceTarget,
  project: FoundProject,
  options: ShellOptions,
): Promise<ProjectFindings> {
  if (!project.available) {
    return nothingWith({ code: "tool_missing", detail: "" });
  }
  const shell = projectShell(deps, target, project, options);
  try {
    const findings = await project.manager.check(shell);
    return project.manager.manifest === PACKAGE_JSON
      ? {
          ...withCopies(project.manager.id, await textOf(shell, shell.lock), findings),
          nodeMismatch: await nodeMismatch(shell),
        }
      : findings;
  } catch (error) {
    // Without a box to ask there is nothing more to check. Anything else is this project's own trouble.
    if (options.signal.aborted || error instanceof AppError) {
      throw error;
    }
    return nothingWith({ code: "failed", detail: reasonOf([(error as Error).message]) ?? "" });
  }
}

/** Asks every project's manager what is newer, and what is known to be vulnerable. Changes nothing. */
export async function checkWorkspace(
  deps: AppDeps,
  target: ServiceTarget,
  options: ShellOptions,
): Promise<Pick<DependencyReport, "projects" | "projectsOmitted">> {
  const { projects: found, unreadable } = await findProjects(deps, target, options.signal);
  const projects: DependencyProject[] = [];
  for (const project of found.slice(0, MAX_DEPENDENCY_PROJECTS)) {
    options.log(`Checking the ${labelOf(project)}`);
    const checked = toProject(project, await checkProject(deps, target, project, options));
    for (const line of describe(checked)) {
      options.log(line);
    }
    projects.push(checked);
  }
  const projectsOmitted = Math.max(0, found.length - MAX_DEPENDENCY_PROJECTS) + unreadable;
  if (projects.length === 0) {
    options.log("No project with a lock file was found in the workspace");
  }
  if (projectsOmitted > 0) {
    options.log(
      `${counted(projectsOmitted, "more project was", "more projects were")} found and not checked`,
    );
  }
  return { projects, projectsOmitted };
}
