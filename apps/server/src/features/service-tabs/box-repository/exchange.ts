import { createReadStream } from "node:fs";
import type { GitRemote } from "../source/build/git";
import { repositoryKey } from "../source/identity";
import { shortSha } from "./commit";
import { requireQuietBranch } from "./refusals";
import { type RemoteHeads, type RemoteRepository, TRANSFER_TIMEOUT_MS } from "./remote";
import { readOperation, readSettings, readState, TRACKED } from "./working-copy";
import { type WorkspaceGit, whatGitSaid } from "./workspace-git";

const MAX_LISTED_BRANCHES = 30;

/** Both ends of what goes from a repository to a box, or back. */
export interface Exchange {
  /** Git in the folder of the workspace the repository is in. */
  git: WorkspaceGit;
  remote: GitRemote;
  /** Opens the repository for the length of `use`. */
  reach<T>(use: (repository: RemoteRepository) => Promise<T>): Promise<T>;
  log: (line: string) => void;
}

export const counted = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`;

/** The box's own record of where its repository is, for Git in the console. It names no credential. */
export async function nameOrigin(git: WorkspaceGit, url: string): Promise<void> {
  await git.ask(["config", "remote.origin.url", url]);
  await git.ask(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
}

/** Takes what the panel packed into the box's repository. No branch moves by this. */
export async function takeIn(git: WorkspaceGit, file: string): Promise<void> {
  const done = await git.run(["bundle", "unbundle", "-"], {
    stdin: createReadStream(file),
    timeoutMs: TRANSFER_TIMEOUT_MS,
  });
  if (done.exitCode !== 0) {
    throw new Error(`The box could not take in the repository: ${whatGitSaid(done)}`);
  }
}

const refCommands = (commands: ReadonlyArray<readonly string[]>): string =>
  commands.map((fields) => fields.map((field) => `${field}\0`).join("")).join("");

/** Moves what the box knows of the repository's branches to what they are. Its own branches stay put. */
export async function followHeads(
  git: WorkspaceGit,
  heads: RemoteHeads,
  tracked: ReadonlyMap<string, string>,
  log: (line: string) => void,
): Promise<void> {
  const gone = [...tracked.keys()].filter((name) => !heads.branches.has(name));
  const moved = [...heads.branches].filter(([name, commit]) => tracked.get(name) !== commit);
  // Apart, because a branch that is gone can be in the way of one that came: `a`, then `a/b`.
  if (gone.length > 0) {
    await git.ask(["update-ref", "-z", "--stdin"], {
      stdin: refCommands(gone.map((name) => [`delete ${TRACKED}${name}`, ""])),
    });
  }
  if (moved.length > 0) {
    await git.ask(["update-ref", "-z", "--stdin"], {
      stdin: refCommands(moved.map(([name, commit]) => [`update ${TRACKED}${name}`, commit, ""])),
    });
  }
  const lines = [
    ...moved.map(([name, commit]) => {
      const before = tracked.get(name);
      return before === undefined
        ? `  ${name} is new, at ${shortSha(commit)}`
        : `  ${name} went from ${shortSha(before)} to ${shortSha(commit)}`;
    }),
    ...gone.map((name) => `  ${name} is no longer on the repository`),
  ];
  for (const line of lines.slice(0, MAX_LISTED_BRANCHES)) {
    log(line);
  }
  if (lines.length > MAX_LISTED_BRANCHES) {
    log(`  and ${lines.length - MAX_LISTED_BRANCHES} other branches`);
  }
  if (heads.defaultBranch !== null) {
    await git.ask(["symbolic-ref", `${TRACKED}HEAD`, `${TRACKED}${heads.defaultBranch}`]);
  }
}

function assertSameRepository(origin: string | null, remote: GitRemote): void {
  if (origin !== null && origin !== repositoryKey(remote.url)) {
    throw new Error(
      `The repository in this folder comes from ${origin}, and this box is linked to ${repositoryKey(remote.url)}. Nothing was done.`,
    );
  }
}

/** The branch to work on, in a repository that is the linked one and has nothing left half done. */
export async function openBranch({
  git,
  remote,
}: Exchange): Promise<{ branch: string; head: string | null }> {
  const [state, operation, settings] = await Promise.all([
    readState(git),
    readOperation(git),
    readSettings(git),
  ]);
  assertSameRepository(settings.origin, remote);
  const branch = requireQuietBranch(state, operation);
  if (!settings.hasOrigin) {
    await nameOrigin(git, remote.url);
  }
  return { branch, head: state.head };
}
