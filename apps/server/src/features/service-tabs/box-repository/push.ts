import { createWriteStream } from "node:fs";
import { Transform } from "node:stream";
import { finished } from "node:stream/promises";
import type { pushBoxRepositoryRequest } from "@opsifier/contract";
import type { z } from "zod";
import { formatSize } from "../../server/disk";
import { repositoryKey } from "../source/identity";
import { shortSha } from "./commit";
import { type Exchange, openBranch } from "./exchange";
import { TRANSFER_TIMEOUT_MS } from "./remote";
import { TRACKED } from "./working-copy";
import { type WorkspaceGit, whatGitSaid } from "./workspace-git";

/** What a box may send at once. Git hosts refuse a push well before this. */
const MAX_SENT_BYTES = 1024 ** 3;

/** Writes down what the box answers. One that never stops answering is stopped at the limit. */
async function collect(git: WorkspaceGit, args: readonly string[], file: string): Promise<void> {
  const enough = new AbortController();
  let size = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > MAX_SENT_BYTES) {
        enough.abort(
          new Error(
            `These commits weigh more than ${formatSize(MAX_SENT_BYTES)}. Push them from the console.`,
          ),
        );
      }
      done(null, enough.signal.aborted ? undefined : chunk);
    },
  });
  const target = createWriteStream(file, { mode: 0o600 });
  const written = finished(target);
  // With nowhere left to write, the box would wait for its answer to be read until the time is up.
  written.catch((error: unknown) => enough.abort(error));
  counter.pipe(target);
  try {
    const done = await git.run(args, {
      stdout: counter,
      signal: enough.signal,
      timeoutMs: TRANSFER_TIMEOUT_MS,
    });
    if (done.exitCode !== 0) {
      throw new Error(`The box could not prepare its commits: ${whatGitSaid(done)}`);
    }
  } finally {
    counter.end();
    await written;
  }
}

/** Refused before anything is prepared, when the repository would refuse it in the end. */
async function assertFollows(git: WorkspaceGit, tip: string, branch: string): Promise<void> {
  const { exitCode } = await git.run(["merge-base", "--is-ancestor", tip, "HEAD"]);
  if (exitCode !== 0) {
    throw new Error(
      `${branch} has commits on the repository that this box does not have. Nothing was pushed. Pull them first, or push to another branch.`,
    );
  }
}

/**
 * Sends the branch that is checked out to a branch of the repository. The box hands its commits to the
 * panel, which checks they are the ones the person saw, writes down what is in them, and sends them
 * with a credential the box never sees. Never by force, and never to delete anything.
 */
export async function pushBranch(
  exchange: Exchange,
  { to, commit }: z.output<typeof pushBoxRepositoryRequest>,
): Promise<void> {
  const { git, reach, remote, log } = exchange;
  const { branch, head } = await openBranch(exchange);
  if (head !== commit) {
    throw new Error(
      "The branch is not on the commit that was shown any more. Nothing was pushed: look at its commits again.",
    );
  }
  const sentAlready =
    (await git.ask(["rev-list", "--max-count=1", "HEAD", "--not", "--remotes=origin"])).trim() === "";
  await reach(async (repository) => {
    const { branches } = await repository.heads();
    const there = branches.get(to);
    if (there === commit) {
      log(`${to} is already at ${shortSha(commit)} on the repository`);
      return;
    }
    if (there !== undefined) {
      await assertFollows(git, there, to);
    }
    log(`Pushing ${shortSha(commit)} to ${to} on ${repositoryKey(remote.url)}`);
    if (sentAlready) {
      await repository.hold(commit, there);
    } else {
      await collect(
        git,
        ["bundle", "create", "--quiet", "-", "HEAD", "--not", "--remotes=origin"],
        repository.inbox,
      );
      await repository.receive(commit, there);
      await repository.describe(commit, log);
    }
    await repository.send(commit, to);
    log(
      there === undefined
        ? `Created the branch ${to} on the repository, at ${shortSha(commit)}`
        : `${to} went from ${shortSha(there)} to ${shortSha(commit)} on the repository`,
    );
  });
  await git.ask(["update-ref", `${TRACKED}${to}`, commit]);
  const followed = await git.run(["config", "--get", `branch.${branch}.merge`]);
  if (to === branch && followed.exitCode !== 0) {
    await git.ask(["config", `branch.${branch}.remote`, "origin"]);
    await git.ask(["config", `branch.${branch}.merge`, `refs/heads/${to}`]);
  }
}
