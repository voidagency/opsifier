import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AppDeps } from "../../../core/context";
import { type ToolResult, ToolTimeoutError } from "../../../core/tools";
import type { StoredRepository } from "../../box/spec";
import { REPOSITORY_TOKEN_CONTEXT } from "../../box/spec";
import { readableLine } from "../../box/workspace-run";
import { knownHostLines } from "../../known-hosts/service";
import { formatSize } from "../../server/disk";
import { exceedsTreeSize, MAX_UNPACKED_BYTES, watchTreeSize } from "../source/build/archive";
import {
  describeGitFailure,
  type GitFailureKind,
  type GitRemote,
  GitSourceError,
  gitFailureKind,
  runGit,
  withGitSession,
} from "../source/build/git";
import { sshHostOf } from "../source/identity";
import { PANEL_IDENTITY } from "./workspace-git";

const ANSWER_TIMEOUT_MS = 30_000;
export const TRANSFER_TIMEOUT_MS = 15 * 60_000;
/** Commits or branches named one by one in a command. With more than that, everything is asked for. */
const MAX_NAMED = 200;
const MAX_BUNDLE_HEADER_BYTES = 1024 * 1024;
const MAX_DESCRIBED_COMMITS = 50;
const MAX_DESCRIBED_LINES = 300;
/** The tree with nothing in it, which Git knows without being told. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const CHECK_BRANCH = "opsifier-access-check";
const ALL_BRANCHES = "+refs/heads/*:refs/remotes/origin/*";
/** Git never makes another one. `HEAD` would stand for something else once it is in the box. */
const USABLE_BRANCH = /^(?!HEAD$)[^\p{Cc}\s\u{fffd}:*?[\\^~]+$/u;

/** What the repository has at this moment. */
export interface RemoteHeads {
  /** Null when it is empty, or when its default branch was never made. */
  defaultBranch: string | null;
  /** Each branch, and the commit it is on. */
  branches: ReadonlyMap<string, string>;
}

/**
 * The repository as the panel reaches it, through a copy of its own that only lasts for one operation.
 * Every commit goes through it, both ways, so the credential never gets near the box.
 */
export interface RemoteRepository {
  heads(): Promise<RemoteHeads>;
  /** Asks for the right to write without writing anything. Null when it is there, or why it isn't. */
  refusesWriting(): Promise<string | null>;
  /** Brings branches here. `from` are commits the box has: what came before them is left out. */
  fetch(branches: readonly string[], from: readonly string[]): Promise<void>;
  /** What {@link fetch} brought, as one file the box's Git can take in. */
  pack(): Promise<{ file: string; bytes: number }>;
  /** Somewhere to put what the box sends, for {@link receive}. */
  inbox: string;
  /**
   * Takes in a commit the box sent, with what it needs of the repository around it. `tip` is where the
   * branch it goes to is now, if the repository has that branch.
   */
  receive(commit: string, tip?: string): Promise<void>;
  /** Makes sure a commit the repository already has can be sent to another of its branches, now on `tip`. */
  hold(commit: string, tip?: string): Promise<void>;
  /** Writes down what is about to be sent, read from the panel's copy. */
  describe(commit: string, log: (line: string) => void): Promise<void>;
  /** Sends one commit to one branch, never by force. */
  send(commit: string, branch: string): Promise<void>;
}

export interface RemoteOptions {
  signal?: AbortSignal;
  /** Given what the repository's server says, which is where it tells how to go on. */
  log?: (line: string) => void;
  /** How much the copy may take up on disk. */
  maxBytes?: number;
  /** Tests point this at `file:` to use a local repository. Nothing else ever sets it. */
  allowProtocols?: string;
}

type RemoteDeps = Pick<AppDeps, "config" | "secrets" | "tools">;

/** What the panel needs to reach a box's repository, with whichever credential its address calls for. */
export function remoteOf(deps: Pick<AppDeps, "db" | "secrets">, repository: StoredRepository): GitRemote {
  const { url, sshKey, token } = repository;
  if (url.startsWith("https://")) {
    return {
      url,
      sealedKey: null,
      token: token === null ? null : deps.secrets.unseal(token.sealedToken, REPOSITORY_TOKEN_CONTEXT),
      ...(token === null ? {} : { username: token.username }),
      knownHosts: "",
    };
  }
  const { host, port } = sshHostOf(url);
  return {
    url,
    sealedKey: sshKey?.sealedPrivateKey ?? null,
    token: null,
    knownHosts: knownHostLines(deps, host, port),
  };
}

const because = (detail: string): string => (detail === "" ? "" : ` (${detail})`);

/** What Git says of an HTTPS server that asks who is there, when it was given nobody to name. */
const NOBODY_TO_NAME = /could not read (?:username|password)/i;

/** A failure to reach or read the repository, with what can be done about it. */
export function explainRemoteFailure(kind: GitFailureKind, detail: string): string {
  if (/returned error: 30[1278]|redirect/i.test(detail)) {
    return `The repository has another address than this one${because(detail)}. Use the one it redirects to, which is often the same with .git at the end.`;
  }
  if (NOBODY_TO_NAME.test(detail)) {
    return "The repository asks for an account, and this box has no token for it. Check the address, then add a token that can use this repository.";
  }
  switch (kind) {
    case "access":
      return `The repository refused access, or isn't at that address${because(detail)}. Check the address, and that this box's key or token still works there.`;
    case "network":
      return `The repository could not be reached${because(detail)}. Check that this server can reach it, then try again.`;
    case "size":
      return `The repository is too large to bring here${because(detail)}.`;
    case "ref-missing":
      return `The repository does not have what was asked for${because(detail)}. It may have changed a moment ago: try again.`;
    case "unreachable":
      return `The repository could not be read${because(detail)}.`;
  }
}

const remoteFailure = ({ tail }: ToolResult): GitSourceError => {
  const kind = gitFailureKind(tail);
  return new GitSourceError(kind, explainRemoteFailure(kind, describeGitFailure(tail)));
};

const MOVED_ON = /\((?:fetch first|non-fast-forward|stale info)\)/;
const DECLINED = /\[remote rejected\] \((.+)\)/;
/** GitHub, GitLab and Bitbucket, about a key or a token that may read and no more. */
const READ_ONLY =
  /read[ -]?only|write access|not allowed to (?:push|upload)|denied to|permission to .+ denied|insufficient (?:scope|permission)/i;
const FROM_SERVER = /^remote:\s*/;

/** Why a push did not go through. The server's own words come with it: they often say what to do. */
export function explainPushFailure(tail: readonly string[], branch: string): string {
  const said = tail.join("\n");
  if (MOVED_ON.test(said)) {
    return `${branch} has commits on the repository that this box does not have. Nothing was pushed. Pull them first, or push to another branch.`;
  }
  const server = tail
    .filter((line) => FROM_SERVER.test(line))
    .map((line) => readableLine(line.replace(FROM_SERVER, "")).trim())
    .filter((line) => line !== "");
  const declined = DECLINED.exec(said)?.[1];
  if (declined !== undefined) {
    const words = server.length === 0 ? declined : server.slice(0, 4).join(" ").slice(0, 400);
    return `The repository refused these commits on ${branch}: ${words}. Nothing was pushed. If this branch is protected, push to another one and open a pull request.`;
  }
  const detail = describeGitFailure(tail);
  if (READ_ONLY.test(said)) {
    return `This box's key or token can read the repository and not write to it${because(detail)}. Give it write access there, then push again.`;
  }
  return explainRemoteFailure(gitFailureKind(tail), detail);
}

/** The text in front of a bundle's pack: what it holds, and the commits it starts from. */
export async function readBundleHeader(
  file: string,
): Promise<{ refs: ReadonlyMap<string, string>; from: string[] }> {
  const handle = await open(file, "r");
  let header: string;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(MAX_BUNDLE_HEADER_BYTES));
    const start = buffer.subarray(0, bytesRead);
    const end = start.indexOf("\n\n");
    if (!start.subarray(0, 20).toString("latin1").startsWith("# v") || end === -1) {
      throw new Error("What the box handed over is not something Git can read. Try again.");
    }
    header = start.subarray(0, end).toString("utf8");
  } finally {
    await handle.close();
  }
  const refs = new Map<string, string>();
  const from: string[] = [];
  for (const line of header.split("\n")) {
    const [, base, commit, ref] = /^(-?)([0-9a-f]{40,64})(?: (.*))?$/.exec(line) ?? [];
    if (commit !== undefined && base === "-") {
      from.push(commit);
    } else if (commit !== undefined) {
      refs.set(ref ?? "", commit);
    }
  }
  return { refs, from };
}

/** Opens a box's repository for one operation, and leaves nothing of it on the server afterwards. */
export function withRemote<T>(
  deps: RemoteDeps,
  remote: GitRemote,
  options: RemoteOptions,
  use: (repository: RemoteRepository) => Promise<T>,
): Promise<T> {
  return withGitSession(deps, remote, options, async ({ dir, redact, env: base }) => {
    const copy = join(dir, "copy.git");
    const inbox = join(dir, "from-box.bundle");
    const session = {
      dir,
      redact,
      env: {
        ...base,
        LC_ALL: "C",
        GIT_AUTHOR_NAME: PANEL_IDENTITY.name,
        GIT_AUTHOR_EMAIL: PANEL_IDENTITY.email,
        GIT_COMMITTER_NAME: PANEL_IDENTITY.name,
        GIT_COMMITTER_EMAIL: PANEL_IDENTITY.email,
      },
    };
    const maxBytes = options.maxBytes ?? MAX_UNPACKED_BYTES;
    const budget = new AbortController();
    const tooLarge = () =>
      new GitSourceError("size", explainRemoteFailure("size", `more than ${formatSize(maxBytes)}`));
    const stopWatching = watchTreeSize([dir], maxBytes, () => budget.abort(tooLarge()));
    const signal =
      options.signal === undefined ? budget.signal : AbortSignal.any([budget.signal, options.signal]);

    const run = async (
      args: readonly string[],
      timeoutMs = ANSWER_TIMEOUT_MS,
      onLine?: (line: string) => void,
    ): Promise<ToolResult> => {
      try {
        return await runGit(deps, session, args, { signal, timeoutMs, onLine });
      } catch (error) {
        throw error instanceof ToolTimeoutError
          ? new GitSourceError("network", explainRemoteFailure("network", "it took too long to answer"))
          : error;
      }
    };
    const inCopy = (args: readonly string[], timeoutMs?: number, onLine?: (line: string) => void) =>
      run([`--git-dir=${copy}`, ...args], timeoutMs, onLine);
    const must = async (what: string, result: Promise<ToolResult>): Promise<ToolResult> => {
      const done = await result;
      if (done.exitCode !== 0) {
        throw new Error(
          `${what} failed: ${describeGitFailure(done.tail) || `git exited with ${done.exitCode}`}`,
        );
      }
      return done;
    };

    let prepared: Promise<ToolResult> | undefined;
    const prepare = (): Promise<ToolResult> => {
      // `--template=` keeps git's sample hooks out of a folder that holds what others wrote.
      prepared ??= must("Preparing a copy", run(["init", "--quiet", "--bare", "--template=", "--", copy]));
      return prepared;
    };
    const bring = (refspecs: readonly string[], extra: readonly string[] = []): Promise<ToolResult> =>
      inCopy(
        ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", ...extra, "--", remote.url, ...refspecs],
        TRANSFER_TIMEOUT_MS,
      );
    const bringCommits = async (commits: readonly string[], extra?: readonly string[]): Promise<boolean> =>
      commits.length <= MAX_NAMED &&
      (
        await bring(
          commits.map((commit) => `${commit}:refs/opsifier/known/${commit}`),
          extra,
        )
      ).exitCode === 0;
    /** These commits alone, as the point the rest starts from. A server may refuse to be asked for them. */
    const startFrom = (commits: readonly string[]): Promise<boolean> => bringCommits(commits, ["--depth=1"]);
    /**
     * Commits of the repository that others follow. Git only moves a branch on when it can see the way
     * there from its `tip`, so when that is not one of them, all there is in between comes too.
     */
    const bringBases = async (commits: readonly string[], tip?: string): Promise<void> => {
      const brought =
        tip === undefined || commits.includes(tip)
          ? await startFrom(commits)
          : (await startFrom([tip])) && (await bringCommits(commits));
      if (!brought) {
        const all = await bring([ALL_BRANCHES]);
        if (all.exitCode !== 0) {
          throw remoteFailure(all);
        }
      }
    };

    let known: readonly string[] = [];
    const repository: RemoteRepository = {
      inbox,

      async heads() {
        const branches = new Map<string, string>();
        let defaultBranch: string | null = null;
        const result = await run(
          ["ls-remote", "--symref", "--", remote.url, "HEAD", "refs/heads/*"],
          ANSWER_TIMEOUT_MS,
          (line) => {
            const named = /^ref: refs\/heads\/(.+)\tHEAD$/.exec(line)?.[1];
            const [, commit, branch] = /^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/.exec(line) ?? [];
            if (named !== undefined) {
              defaultBranch = named;
            } else if (commit !== undefined && branch !== undefined && USABLE_BRANCH.test(branch)) {
              branches.set(branch, commit);
            }
          },
        );
        if (result.exitCode !== 0) {
          throw remoteFailure(result);
        }
        return {
          defaultBranch: defaultBranch !== null && branches.has(defaultBranch) ? defaultBranch : null,
          branches,
        };
      },

      async refusesWriting() {
        await prepare();
        const made = await must(
          "Preparing the check",
          inCopy(["commit-tree", "-m", "Opsifier checks that it may write here", EMPTY_TREE]),
        );
        const commit = made.tail.at(-1)?.trim() ?? "";
        const { exitCode, tail } = await inCopy([
          "push",
          "--dry-run",
          "--porcelain",
          "--",
          remote.url,
          `${commit}:refs/heads/${CHECK_BRANCH}`,
        ]);
        return exitCode === 0 ? null : explainPushFailure(tail, CHECK_BRANCH);
      },

      async fetch(branches, from) {
        await prepare();
        known = from.length > 0 && (await startFrom(from)) ? from : [];
        const result = await bring(
          branches.length > MAX_NAMED
            ? [ALL_BRANCHES]
            : branches.map((branch) => `+refs/heads/${branch}:refs/remotes/origin/${branch}`),
        );
        if (result.exitCode !== 0) {
          throw remoteFailure(result);
        }
        // The watch looks now and then, and a fast link can bring a lot in between.
        if (await exceedsTreeSize([dir], maxBytes)) {
          throw tooLarge();
        }
      },

      async pack() {
        const file = join(dir, "for-box.bundle");
        await must(
          "Packing the branches",
          inCopy(
            [
              "bundle",
              "create",
              "--quiet",
              file,
              "--remotes",
              ...(known.length === 0 ? [] : ["--not", ...known]),
            ],
            TRANSFER_TIMEOUT_MS,
          ),
        );
        return { file, bytes: (await stat(file)).size };
      },

      async receive(commit, tip) {
        const { refs, from } = await readBundleHeader(inbox);
        if (refs.get("HEAD") !== commit) {
          throw new Error("The box has another commit than the one to push. Look at it again, then push.");
        }
        await prepare();
        if (from.length > 0) {
          await bringBases(from, tip);
        }
        const { exitCode, tail } = await inCopy(["bundle", "unbundle", inbox], TRANSFER_TIMEOUT_MS);
        if (exitCode !== 0) {
          throw new Error(
            /prerequisite/i.test(tail.join("\n"))
              ? "These commits follow others that the repository does not have. Pull from it first, and check that this box is linked to the right one."
              : `What the box handed over could not be read: ${describeGitFailure(tail)}`,
          );
        }
        known = from;
      },

      async hold(commit, tip) {
        await prepare();
        await bringBases([commit], tip);
        const { exitCode } = await inCopy(["cat-file", "-e", `${commit}^{commit}`]);
        if (exitCode !== 0) {
          throw new Error("The repository does not have this commit any more. Pull from it first.");
        }
        known = [commit];
      },

      async describe(commit, log) {
        // A name with an accent in it is written as it is, rather than in Git's codes.
        await inCopy(["config", "core.quotePath", "false"]);
        let lines = 0;
        await inCopy(
          [
            "log",
            "--no-color",
            "--stat=100",
            "--format=%h %an: %s",
            `--max-count=${MAX_DESCRIBED_COMMITS}`,
            commit,
            ...(known.length === 0 ? [] : ["--not", ...known]),
          ],
          TRANSFER_TIMEOUT_MS,
          (line) => {
            const text = readableLine(line);
            lines += 1;
            if (text.trim() !== "" && lines <= MAX_DESCRIBED_LINES) {
              log(text);
            }
          },
        );
      },

      async send(commit, branch) {
        const { exitCode, tail } = await inCopy(
          ["push", "--porcelain", "--", remote.url, `${commit}:refs/heads/${branch}`],
          TRANSFER_TIMEOUT_MS,
          (line) => {
            const text = FROM_SERVER.test(line) ? readableLine(line).trimEnd() : "";
            if (text !== "" && text !== "remote:") {
              options.log?.(text);
            }
          },
        );
        if (exitCode !== 0) {
          throw new GitSourceError(gitFailureKind(tail), explainPushFailure(tail, branch));
        }
      },
    };

    try {
      return await use(repository);
    } finally {
      stopWatching();
    }
  });
}
