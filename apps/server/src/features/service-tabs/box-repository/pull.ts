import { formatSize } from "../../server/disk";
import { repositoryKey } from "../source/identity";
import { counted, type Exchange, followHeads, openBranch, takeIn } from "./exchange";
import { explainRefusal } from "./refusals";
import { distance, readBranches, TRACKED } from "./working-copy";
import type { WorkspaceGit } from "./workspace-git";

const CHECKOUT_TIMEOUT_MS = 10 * 60_000;
/** Commits the panel starts from when it brings the latest, so that it doesn't bring everything. */
const MAX_STARTING_POINTS = 20;
const MAX_LISTED_LINES = 200;

/** Which of these commits the box doesn't have. */
async function missingFrom(git: WorkspaceGit, commits: Iterable<string>): Promise<Set<string>> {
  const asked = [...new Set(commits)];
  if (asked.length === 0) {
    return new Set();
  }
  const output = await git.ask(["cat-file", "--batch-check=%(objectname)"], {
    stdin: asked.map((commit) => `${commit}\n`).join(""),
  });
  return new Set(
    output
      .split("\n")
      .filter((line) => line.endsWith(" missing"))
      .map((line) => line.slice(0, -" missing".length)),
  );
}

/**
 * Brings the repository's branches up to date in the box, then moves the branch that is checked out
 * when all it has to do is follow. When both sides have commits of their own, it stays where it is:
 * putting them together can take decisions, which are made in the console.
 */
export async function pullLatest(exchange: Exchange): Promise<void> {
  const { git, reach, remote, log } = exchange;
  const { branch, head } = await openBranch(exchange);
  log(`Reading ${repositoryKey(remote.url)}`);
  await reach(async (repository) => {
    const heads = await repository.heads();
    const { tracked } = await readBranches(git);
    const missing = await missingFrom(git, heads.branches.values());
    const wanted = [...heads.branches].filter(([, commit]) => missing.has(commit)).map(([name]) => name);
    if (wanted.length > 0) {
      const from = [...wanted, branch, heads.defaultBranch ?? branch].flatMap(
        (name) => tracked.get(name) ?? [],
      );
      await repository.fetch(wanted, [...new Set(from)].slice(0, MAX_STARTING_POINTS));
      const { file, bytes } = await repository.pack();
      log(`Bringing ${formatSize(bytes)} to the box`);
      await takeIn(git, file);
    }
    await followHeads(git, heads, tracked, log);
  });

  const { tracked } = await readBranches(git);
  if (!tracked.has(branch)) {
    log(`The repository has no branch called ${branch}, so there is nothing to bring into it.`);
    return;
  }
  const upstream = `${TRACKED}${branch}`;
  const { ahead, behind } =
    head === null
      ? { ahead: 0, behind: Number(await git.ask(["rev-list", "--count", upstream])) }
      : await distance(git, "HEAD", upstream);
  if (behind === 0) {
    log(
      ahead === 0
        ? `${branch} is up to date`
        : `${branch} has everything the repository has, and ${counted(ahead, "commit", "commits")} to push`,
    );
    return;
  }
  if (ahead > 0) {
    throw new Error(
      `${branch} and the repository each have commits the other doesn't: ${ahead} here, ${behind} there. They are in the box now. Merge them in the console (git merge origin/${branch}), then push.`,
    );
  }
  const moved = await git.run(["merge", "--ff-only", "--no-autostash", "--stat", upstream], {
    timeoutMs: CHECKOUT_TIMEOUT_MS,
  });
  if (moved.exitCode !== 0) {
    throw explainRefusal(`Bringing ${branch} up to date`, moved);
  }
  for (const line of moved.stdout.toString("utf8").trimEnd().split("\n").slice(0, MAX_LISTED_LINES)) {
    log(line);
  }
  log(`${branch} is up to date, with ${counted(behind, "new commit", "new commits")}`);
}
