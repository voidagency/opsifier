import type { RepositoryOperation } from "@opsifier/contract";
import { readableLine, type WorkspaceRun } from "../../box/workspace-run";
import type { WorkspaceState } from "./working-copy";
import { whatGitSaid } from "./workspace-git";

const MAX_NAMED_FILES = 10;
/** Git names the files on lines of their own, each after a tab. */
const IN_THE_WAY = /would be (?:overwritten|removed) by/;

/** The files Git would have had to overwrite, when that is why it stopped. It touches none of them. */
export function filesInTheWay(said: readonly string[]): string[] {
  if (!said.some((line) => IN_THE_WAY.test(line))) {
    return [];
  }
  return said
    .filter((line) => /^\s+\S/.test(line) && !/^\s*\(/.test(line))
    .map((line) => readableLine(line).trim());
}

/** `a, b and 3 more`. */
export function named(names: readonly string[]): string {
  const shown = names.slice(0, MAX_NAMED_FILES);
  const rest = names.length - shown.length;
  return `${shown.join(", ")}${rest === 0 ? "" : ` and ${rest} more`}`;
}

/** Why Git refused to change the files here, with the files themselves when they are the reason. */
export function explainRefusal(what: string, refusal: Pick<WorkspaceRun, "exitCode" | "tail">): Error {
  const files = filesInTheWay(refusal.tail);
  if (files.length > 0) {
    return new Error(
      `${what} would overwrite changes that are in no commit yet: ${named(files)}. Nothing was changed. Commit them first, or undo them in the console.`,
    );
  }
  return new Error(`${what} failed: ${whatGitSaid(refusal)}`);
}

const OPERATION_NAMES: Readonly<Record<RepositoryOperation, string>> = {
  merge: "A merge",
  rebase: "A rebase",
  cherry_pick: "A cherry-pick",
  revert: "A revert",
  bisect: "A bisect",
};

export function assertNothingStarted(operation: RepositoryOperation | null): void {
  if (operation !== null) {
    throw new Error(
      `${OPERATION_NAMES[operation]} was started in this repository and is not finished. Finish it or abort it in the console first.`,
    );
  }
}

/** Only a branch with nothing left half done on it is worked on from here. */
export function requireQuietBranch(state: WorkspaceState, operation: RepositoryOperation | null): string {
  assertNothingStarted(operation);
  if (state.branch === null) {
    throw new Error("No branch is checked out in this repository, only a commit. Switch to a branch first.");
  }
  return state.branch;
}
