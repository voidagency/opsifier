import type { commitBoxRepositoryRequest, switchBoxBranchRequest } from "@opsifier/contract";
import type { z } from "zod";
import { readableLine } from "../../box/workspace-run";
import { assertNothingStarted, explainRefusal, named, requireQuietBranch } from "./refusals";
import { readBranches, readOperation, readState } from "./working-copy";
import { type WorkspaceGit, whatGitSaid } from "./workspace-git";

const CHANGE_TIMEOUT_MS = 5 * 60_000;
const MAX_LISTED_FILES = 100;

export const shortSha = (sha: string): string => sha.slice(0, 10);

const asInput = (paths: readonly string[]): string => paths.map((path) => `${path}\0`).join("");
/** Paths come on stdin, so there can be any number of them, and none can be read as an option. */
const FROM_INPUT = ["--pathspec-from-file=-", "--pathspec-file-nul"];

async function listCommitted(git: WorkspaceGit, log: (line: string) => void): Promise<void> {
  const output = await git.ask([
    "diff-tree",
    "-r",
    "-z",
    "--root",
    "--no-commit-id",
    "--no-renames",
    "--name-status",
    "HEAD",
  ]);
  const fields = output.split("\0").filter((field) => field !== "");
  const files = fields.flatMap((field, index) =>
    index % 2 === 0 ? [`  ${field} ${readableLine(fields[index + 1] ?? "")}`] : [],
  );
  for (const line of files.slice(0, MAX_LISTED_FILES)) {
    log(line);
  }
  if (files.length > MAX_LISTED_FILES) {
    log(`  and ${files.length - MAX_LISTED_FILES} more`);
  }
}

/**
 * Commits the chosen files as they are in the folder now, and nothing else: what is staged for other
 * files stays staged. Refused when the branch is not the one the files were chosen on any more.
 */
export async function commitFiles(
  git: WorkspaceGit,
  { paths, message, author, branch, head }: z.output<typeof commitBoxRepositoryRequest>,
  log: (line: string) => void,
): Promise<void> {
  const state = await readState(git);
  const current = requireQuietBranch(state, await readOperation(git));
  if (current !== branch || state.head !== head) {
    throw new Error(
      "The branch is not where it was when these files were chosen. Nothing was committed: look at the changes again.",
    );
  }
  const changed = new Map(state.files.map((file) => [file.path, file]));
  const chosen = paths.map((path) => ({ path, file: changed.get(path) }));
  const gone = chosen.filter(({ file }) => file === undefined).map(({ path }) => path);
  if (gone.length > 0) {
    throw new Error(
      `Nothing was committed: ${named(gone)} ${gone.length === 1 ? "has" : "have"} no changes any more. Look at the changes again.`,
    );
  }
  const stuck = chosen.filter(({ file }) => file?.committable === false).map(({ path }) => path);
  if (stuck.length > 0) {
    throw new Error(`Nothing was committed: ${named(stuck)} can only be handled in the console.`);
  }

  // Git has to know a new file before it takes it in a commit of chosen ones.
  const fresh = chosen.filter(({ file }) => file?.untracked === true).map(({ path }) => path);
  const tell = { stdin: asInput(fresh), timeoutMs: CHANGE_TIMEOUT_MS };
  try {
    if (fresh.length > 0) {
      const added = await git.run(["--literal-pathspecs", "add", ...FROM_INPUT], tell);
      if (added.exitCode !== 0) {
        throw explainRefusal("Adding the new files", added);
      }
    }
    await makeCommit(git, { paths, message, author });
  } catch (error) {
    if (fresh.length > 0) {
      // Even when the Action was cancelled: what nobody committed is left as it was found.
      await git.run(["--literal-pathspecs", "reset", "--quiet", ...FROM_INPUT], { ...tell, signal: null });
    }
    throw error;
  }
  const made = (await git.ask(["rev-parse", "HEAD"])).trim();
  log(`Committed ${shortSha(made)} on ${current}: ${readableLine(message.split("\n", 1)[0] ?? "")}`);
  await listCommitted(git, log);
}

async function makeCommit(
  git: WorkspaceGit,
  {
    paths,
    message,
    author,
  }: Pick<z.output<typeof commitBoxRepositoryRequest>, "paths" | "message" | "author">,
): Promise<void> {
  const { exitCode, stdout, tail } = await git.run(
    [
      "--literal-pathspecs",
      "commit",
      "--quiet",
      "--only",
      "--no-verify",
      "--no-gpg-sign",
      "--cleanup=whitespace",
      `--message=${message}`,
      ...FROM_INPUT,
    ],
    {
      stdin: asInput(paths),
      timeoutMs: CHANGE_TIMEOUT_MS,
      env: [
        `GIT_AUTHOR_NAME=${author.name}`,
        `GIT_AUTHOR_EMAIL=${author.email}`,
        `GIT_COMMITTER_NAME=${author.name}`,
        `GIT_COMMITTER_EMAIL=${author.email}`,
      ],
    },
  );
  if (exitCode !== 0) {
    // Why there is nothing to commit comes on the other output.
    const said = [...stdout.toString("utf8").split("\n").map(readableLine), ...tail];
    throw new Error(`Nothing was committed: ${whatGitSaid({ exitCode, tail: said })}`);
  }
}

/**
 * Checks another branch out, or makes one from where the box is. Changes that are in no commit come
 * along, and Git refuses when that would lose one.
 */
export async function switchBranch(
  git: WorkspaceGit,
  { name, create }: z.output<typeof switchBoxBranchRequest>,
  log: (line: string) => void,
): Promise<void> {
  const state = await readState(git);
  assertNothingStarted(await readOperation(git));
  if (state.branch === name) {
    throw new Error(`${name} is the branch that is checked out already.`);
  }
  const { local, tracked } = await readBranches(git);
  const known = local.has(name) || tracked.has(name);
  if (create && known) {
    throw new Error(`There is already a branch called ${name}. Switch to it instead.`);
  }
  if (!create && !known) {
    throw new Error(`There is no branch called ${name} here. Pull from the repository first.`);
  }
  const how = create
    ? ["--create", name]
    : local.has(name)
      ? ["--no-guess", name]
      : ["--create", name, "--track", `origin/${name}`];
  const switched = await git.run(["switch", "--quiet", ...how], { timeoutMs: CHANGE_TIMEOUT_MS });
  if (switched.exitCode !== 0) {
    throw explainRefusal(`Switching to ${name}`, switched);
  }
  log(create ? `Created the branch ${name} and switched to it` : `Switched to ${name}`);
}
