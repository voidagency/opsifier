import type { cloneBoxRepositoryRequest } from "@opsifier/contract";
import type { z } from "zod";
import { formatSize } from "../../server/disk";
import { repositoryKey } from "../source/identity";
import { shortSha } from "./commit";
import { counted, type Exchange, followHeads, nameOrigin, takeIn } from "./exchange";
import { explainRefusal, filesInTheWay, named } from "./refusals";
import { type GitCall, type WorkspaceGit, whatGitSaid } from "./workspace-git";

const CHECKOUT_TIMEOUT_MS = 10 * 60_000;
/** Only ever made by the panel, so whatever is left in one is the panel's to remove. */
const UNFINISHED = ".opsifier-clone";

const IS_THERE = '[ -e "$1/.git" ] || [ -L "$1/.git" ]';
const START_OVER = 'rm -rf -- "$1/$2" && mkdir -p -- "$1/$2"';
const PUT_IN_PLACE = '[ ! -e "$1/.git" ] && mv -- "$1/$2/.git" "$1/.git" && rmdir -- "$1/$2"';
const TAKE_AWAY =
  'rm -rf -- "$1/$2" && mkdir -- "$1/$2" && mv -- "$1/.git" "$1/$2/.git" && rm -rf -- "$1/$2"';
const CLEAN_UP = 'rm -rf -- "$1/$2"';
/** Tidying up is not something to leave half done because the Action was cancelled. */
const REGARDLESS: GitCall = { signal: null };

async function inFolder(git: WorkspaceGit, what: string, script: string, call?: GitCall): Promise<void> {
  const done = await git.script(script, [UNFINISHED], call);
  if (done.exitCode !== 0) {
    throw new Error(`${what} failed: ${whatGitSaid(done)}`);
  }
}

/**
 * Puts the repository in the box's folder. It is made aside and moved into place once whole, so nothing
 * half done is ever there. Files that were in the folder stay, and those the repository has too stop it,
 * unless `replace` gives them up.
 */
export async function cloneRepository(
  { git, remote, reach, log }: Exchange,
  { branch, replace }: z.output<typeof cloneBoxRepositoryRequest>,
): Promise<void> {
  const there = await git.script(IS_THERE);
  if (there.exitCode === 0) {
    throw new Error("There is already a repository in this folder. Nothing was changed.");
  }
  log(`Reading ${repositoryKey(remote.url)}`);
  const aside = git.in(git.folder === "." ? UNFINISHED : `${git.folder}/${UNFINISHED}`);
  try {
    await inFolder(git, "Making room in the workspace", START_OVER);
    const { heads, chosen } = await reach(async (repository) => {
      const found = await repository.heads();
      if (branch !== null && found.branches.size > 0 && !found.branches.has(branch)) {
        throw new Error(`The repository has no branch called ${branch}. Nothing was changed.`);
      }
      const [first] = found.branches.keys();
      const start =
        branch ?? found.defaultBranch ?? (found.branches.has("main") ? "main" : (first ?? "main"));
      await aside.ask(["init", "--quiet", "--template=", `--initial-branch=${start}`]);
      await nameOrigin(aside, remote.url);
      if (found.branches.size > 0) {
        await repository.fetch([...found.branches.keys()], []);
        const { file, bytes } = await repository.pack();
        log(
          `Putting ${formatSize(bytes)} in the box, with ${counted(found.branches.size, "branch", "branches")}`,
        );
        await takeIn(aside, file);
      }
      return { heads: found, chosen: start };
    });
    await followHeads(aside, heads, new Map(), () => undefined);
    await inFolder(git, "Putting the repository in place", PUT_IN_PLACE);
    if (heads.branches.size === 0) {
      log(`The repository is empty. The first commit made here will start its branch ${chosen}.`);
      return;
    }
    await checkOut(git, chosen, replace).catch(async (error: unknown) => {
      await inFolder(git, "Taking the repository away again", TAKE_AWAY, REGARDLESS);
      throw error;
    });
    const at = (await git.ask(["rev-parse", "HEAD"])).trim();
    log(`Checked out ${chosen} at ${shortSha(at)}`);
    await warnOfWhatStaysOut(git, log);
  } finally {
    // Whatever stopped this, a cancel included, the folder made for it goes.
    await inFolder(git, "Cleaning up", CLEAN_UP, REGARDLESS).catch(() => undefined);
  }
}

async function checkOut(git: WorkspaceGit, branch: string, replace: boolean): Promise<void> {
  const force = replace ? ["--force"] : [];
  const done = await git.run(
    ["switch", "--quiet", ...force, "--create", branch, "--track", `origin/${branch}`],
    { timeoutMs: CHECKOUT_TIMEOUT_MS },
  );
  if (done.exitCode !== 0) {
    const files = filesInTheWay(done.tail);
    throw files.length === 0
      ? explainRefusal(`Checking ${branch} out`, done)
      : new Error(
          `The workspace already has ${named(files)}, which the repository has too. Nothing was changed. Clone again and choose to replace them, or move them away first.`,
        );
  }
}

/** Both are fetched apart from the repository, with access of their own, which the panel doesn't have. */
async function warnOfWhatStaysOut(git: WorkspaceGit, log: (line: string) => void): Promise<void> {
  const submodules = await git.run(["cat-file", "-e", "HEAD:.gitmodules"]);
  if (submodules.exitCode === 0) {
    log("This repository has submodules. Their folders are empty: bring them in from the console.");
  }
  const large = await git.run(["grep", "--quiet", "filter=lfs", "HEAD", "--", "*.gitattributes"]);
  if (large.exitCode === 0) {
    log("Some files are kept in Git LFS. Here they are only the small files that stand for them.");
  }
}
