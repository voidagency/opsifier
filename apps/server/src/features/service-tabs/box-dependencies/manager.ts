import type {
  DependencyAdvisory,
  DependencyManager,
  DependencyNodeMismatch,
  DependencyPackage,
  DependencyProblem,
} from "@opsifier/contract";
import { networkFailureIn } from "./network";
import { type ProjectShell, wasKilled } from "./shell";
import { reasonOf } from "./text";

/** What a manager can say of one project. */
export interface ProjectFindings {
  problem: DependencyProblem | null;
  /** The Node.js it asks for when that is not the box's. */
  nodeMismatch?: DependencyNodeMismatch | null;
  directCount: number;
  packages: DependencyPackage[];
  advisories: DependencyAdvisory[];
  advisoriesProblem: string | null;
}

export interface UpdateRequest {
  exact?: boolean;
  name: string;
  /** The version it has to reach. */
  wanted: string;
  /** The versions the manifest has to allow from now on. Null to stay within those it allows. */
  range: string | null;
  development: boolean;
}

/** How one command ended. `reason` is the manager's own, and only there when it failed. */
export interface Attempt {
  review?: string[];
  ok: boolean;
  reason: string | null;
  /** The whole of what the reason is the start of. */
  said?: string;
  /**
   * Set when it may have left other packages installed than the lock file says: it was cut short, or its
   * manager does not undo what it had started.
   */
  unsettled?: boolean;
  /** The project's own patches that don't apply to what is installed now, by their file or address. */
  brokenPatches?: readonly string[];
  /** Why some of those were not even tried, such as one that can't be downloaded. */
  untriedPatches?: ReadonlyMap<string, string>;
}

/** One package manager, in its own commands. Nothing outside of these files knows what any of them prints. */
export interface Manager {
  id: DependencyManager;
  label: string;
  /** What it is called on the command line, and so what has to be installed. */
  program: string;
  manifest: string;
  /** The lock files it keeps, the one it prefers first. */
  locks: readonly string[];
  /** What else an update may have to change, in the projects that have it. */
  otherFiles?: readonly string[];
  check(shell: ProjectShell): Promise<ProjectFindings>;
  /**
   * Installs the project as it is before its first update, for one whose updates are judged by what such
   * an install leaves: what is wrong with the project is found out then, and no update takes the blame for
   * it. Says so first, under {@link INSTALLING_FIRST}.
   */
  prepare?(shell: ProjectShell, log: (line: string) => void): Promise<Attempt>;
  /** Updates these packages, all or none, whatever else has to move with them. */
  update(shell: ProjectShell, requests: readonly UpdateRequest[]): Promise<Attempt>;
  /** The version the project is at, for those of the names it knows. */
  versions(shell: ProjectShell, names: readonly string[]): Promise<Map<string, string>>;
  /** Installs what the lock file says, for after the files were put back. */
  reinstall(shell: ProjectShell): Promise<Attempt>;
  /** Why a version it accepted to update to is not the one it chose. */
  explain(shell: ProjectShell, name: string, version: string): Promise<string | null>;
}

export const INSTALLING_FIRST = "Installing the project as it is";

export const OUT_OF_MEMORY = "It was killed before it could finish. The box may need more memory.";

/** For a manager that replaces packages as it goes, and stops where it is when one of them fails. */
export const unsettledBy = (attempt: Attempt): Attempt =>
  attempt.ok ? attempt : { ...attempt, unsettled: true };

/** The outcome of a command that says what went wrong on its last lines, unless `reason` finds better. */
export function attemptOf(
  run: { exitCode: number | null; tail: readonly string[] },
  reason: (tail: readonly string[]) => readonly string[],
): Attempt {
  if (run.exitCode === 0) {
    return { ok: true, reason: null };
  }
  if (wasKilled(run)) {
    return { ok: false, reason: OUT_OF_MEMORY, unsettled: true };
  }
  const said = reason(run.tail);
  // It can be a package's own program that the network failed, far above what its manager ends on.
  const network = networkFailureIn(run.tail);
  const lines =
    network === null || networkFailureIn(said) !== null ? said : [`The network failed: ${network}`, ...said];
  return {
    ok: false,
    reason: reasonOf(lines) ?? `It ended with code ${run.exitCode ?? "unknown"}.`,
    said: lines.join("\n"),
  };
}
