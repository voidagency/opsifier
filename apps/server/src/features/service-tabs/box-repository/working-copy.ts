import {
  accountEmail,
  type BoxRepositoryStatus,
  type BoxWorkingCopy,
  isBranchName,
  isRepositoryPath,
  MAX_REPOSITORY_BRANCHES,
  MAX_REPOSITORY_CHANGES,
  MAX_REPOSITORY_COMMITS,
  MAX_REPOSITORY_DIFF_BYTES,
  type RepositoryBranch,
  type RepositoryChange,
  type RepositoryCommit,
  type RepositoryDiff,
  type RepositoryOperation,
} from "@opsifier/contract";
import { notFound } from "../../../core/errors";
import { readableLine } from "../../box/workspace-run";
import { describeGitFailure } from "../source/build/git";
import { tryRepositoryKey } from "../source/identity";
import { GitRefusal, type WorkspaceGit } from "./workspace-git";

const LOCAL = "refs/heads/";
export const TRACKED = "refs/remotes/origin/";
const STATUS = ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--no-renames"];
const isNoRepository = (said: readonly string[]): boolean =>
  /not a git repository|cannot change to|no such file or directory/i.test(said.join("\n"));

export interface ChangedFile extends RepositoryChange {
  /** Git doesn't know this file yet, so it has to be told before a commit can take it. */
  untracked: boolean;
}

export interface WorkspaceState {
  /** Null when no branch is checked out. */
  branch: string | null;
  /** Null until the first commit. */
  head: string | null;
  files: ChangedFile[];
}

/** Fields of an entry before its path, for each kind of entry. */
const FIELDS_BEFORE_PATH: Readonly<Record<string, number>> = { "1": 8, "2": 9, u: 10 };

function kindOf(code: string, entry: string, submodule: string): RepositoryChange["kind"] {
  if (entry === "u") {
    return "conflicted";
  }
  if (submodule.startsWith("S")) {
    return "submodule";
  }
  // The first letter is what is staged, the second what the folder has on top of it.
  return code.includes("D") ? "deleted" : code.includes("A") ? "added" : "modified";
}

/** A file as it can be shown and chosen. A name that can't be either stands as close to itself as it can. */
function changedFile(path: string, kind: RepositoryChange["kind"], untracked: boolean): ChangedFile {
  const readable = isRepositoryPath(path);
  return {
    path: readable ? path : readableLine(path),
    kind,
    untracked,
    committable: readable && (kind === "added" || kind === "modified" || kind === "deleted"),
  };
}

/**
 * `git status --porcelain=v2 -z --branch`, where every entry ends with a NUL and paths are as they are.
 * A file taken out of the index and still in the folder comes twice, as removed and as unknown: what a
 * commit of it would record is the file that is there.
 */
export function parseStatus(output: string): WorkspaceState {
  const files = new Map<string, ChangedFile>();
  let branch: string | null = null;
  let head: string | null = null;
  const entries = output.split("\0");
  for (let at = 0; at < entries.length; at += 1) {
    const entry = entries[at] ?? "";
    const [type = "", ...fields] = entry.split(" ");
    if (type === "#") {
      const [name, value = ""] = fields;
      if (name === "branch.oid" && value !== "(initial)") {
        head = value;
      } else if (name === "branch.head" && value !== "(detached)") {
        branch = value;
      }
    } else if (type === "?") {
      const path = entry.slice(2);
      const nested = path.endsWith("/");
      const known = files.get(path);
      files.set(
        path,
        nested
          ? changedFile(path.slice(0, -1), "nested", true)
          : changedFile(path, known === undefined ? "added" : "modified", true),
      );
    } else {
      const before = FIELDS_BEFORE_PATH[type];
      if (before !== undefined) {
        const path = fields.slice(before - 1).join(" ");
        const [code = "", submodule = ""] = fields;
        // Added and gone again: there is nothing of it in the last commit nor in the folder.
        if (code !== "AD") {
          files.set(path, changedFile(path, kindOf(code, type, submodule), false));
        }
        // A rename, which is not asked for, would be followed by the name the file had.
        at += type === "2" ? 1 : 0;
      }
    }
  }
  return {
    branch,
    head,
    files: [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  };
}

export async function readState(git: WorkspaceGit): Promise<WorkspaceState> {
  const { exitCode, stdout, tail } = await git.run(STATUS);
  if (exitCode !== 0) {
    throw new Error(
      isNoRepository(tail)
        ? "There is no repository in this folder. Clone it first."
        : `The repository could not be read: ${describeGitFailure(tail)}`,
    );
  }
  return parseStatus(stdout.toString("utf8"));
}

/** The branches here and, as of the last time the repository was read, those it has, with their commits. */
export interface KnownBranches {
  local: ReadonlyMap<string, string>;
  tracked: ReadonlyMap<string, string>;
}

export async function readBranches(git: WorkspaceGit): Promise<KnownBranches> {
  const output = await git.ask([
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(refname)%00%(objectname)%00%(symref)",
    LOCAL,
    TRACKED,
  ]);
  const local = new Map<string, string>();
  const tracked = new Map<string, string>();
  for (const line of output.split("\n")) {
    const [ref = "", commit = "", symbolic = ""] = line.split("\0");
    if (ref.startsWith(LOCAL)) {
      local.set(ref.slice(LOCAL.length), commit);
    } else if (ref.startsWith(TRACKED) && symbolic === "") {
      tracked.set(ref.slice(TRACKED.length), commit);
    }
  }
  return { local, tracked };
}

/** The most telling first: a rebase that stops on a conflict also leaves the marks of a cherry-pick. */
const OPERATION_MARKS: ReadonlyArray<readonly [string, RepositoryOperation]> = [
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry_pick"],
  ["REVERT_HEAD", "revert"],
  ["BISECT_LOG", "bisect"],
];
const FIND_MARKS =
  'cd "$1" && cd "$(git rev-parse --absolute-git-dir)" && shift && for mark; do [ ! -e "$mark" ] || echo "$mark"; done';

/** What was started in the console and isn't over, which a commit or a switch from here would cut across. */
export async function readOperation(git: WorkspaceGit): Promise<RepositoryOperation | null> {
  const { stdout } = await git.script(
    FIND_MARKS,
    OPERATION_MARKS.map(([mark]) => mark),
  );
  const found = stdout.toString("utf8").split("\n");
  return OPERATION_MARKS.find(([mark]) => found.includes(mark))?.[1] ?? null;
}

interface RepositorySettings {
  /** As `host/path`, whatever else its address says: people put passwords in those. */
  origin: string | null;
  hasOrigin: boolean;
  identity: BoxWorkingCopy["identity"];
}

export async function readSettings(git: WorkspaceGit): Promise<RepositorySettings> {
  const { stdout } = await git.run([
    "config",
    "-z",
    "--get-regexp",
    "^(user\\.name|user\\.email|remote\\.origin\\.url)$",
  ]);
  const values = new Map(
    stdout
      .toString("utf8")
      .split("\0")
      .map((entry) => {
        const end = entry.indexOf("\n");
        return end === -1 ? ([entry, ""] as const) : ([entry.slice(0, end), entry.slice(end + 1)] as const);
      }),
  );
  const name = readableLine(values.get("user.name") ?? "")
    .trim()
    .slice(0, 100);
  const email = accountEmail.safeParse(values.get("user.email"));
  return {
    origin: tryRepositoryKey(values.get("remote.origin.url")),
    hasOrigin: values.has("remote.origin.url"),
    identity: name !== "" && email.success ? { name, email: email.data } : null,
  };
}

/** How far two commits are from each other: what only the first has, and what only the second has. */
export async function distance(
  git: WorkspaceGit,
  from: string,
  to: string,
): Promise<{ ahead: number; behind: number }> {
  const counts = (await git.ask(["rev-list", "--left-right", "--count", `${from}...${to}`]))
    .trim()
    .split(/\s+/);
  return { ahead: Number(counts[0] ?? 0), behind: Number(counts[1] ?? 0) };
}

/** What the repository has no branch with, as far as the box knows. */
const NOT_SENT = ["HEAD", "--not", "--remotes=origin"];

async function readWaitingCommits(
  git: WorkspaceGit,
): Promise<{ commits: RepositoryCommit[]; omitted: number }> {
  const output = await git.ask([
    "log",
    "-z",
    "--no-show-signature",
    "--format=%H%n%cI%n%an%n%s",
    `--max-count=${MAX_REPOSITORY_COMMITS}`,
    ...NOT_SENT,
  ]);
  const commits = output
    .split("\0")
    .filter((entry) => entry.trim() !== "")
    .map((entry) => {
      const [sha = "", committedAt = "", author = "", ...subject] = entry.trim().split("\n");
      return { sha, committedAt, author: readableLine(author), subject: readableLine(subject.join(" ")) };
    });
  const total =
    commits.length < MAX_REPOSITORY_COMMITS
      ? commits.length
      : Number((await git.ask(["rev-list", "--count", ...NOT_SENT])).trim());
  return { commits, omitted: Math.max(0, total - commits.length) };
}

/** The branch checked out, then those here, then those only the repository has, the latest first in each. */
function listBranches({ local, tracked }: KnownBranches, current: string | null): RepositoryBranch[] {
  const names = new Set([...(current === null ? [] : [current]), ...local.keys(), ...tracked.keys()]);
  return [...names]
    .filter((name) => name === current || isBranchName(name))
    .slice(0, MAX_REPOSITORY_BRANCHES)
    .map((name) => ({ name, local: local.has(name) || name === current, remote: tracked.has(name) }));
}

/**
 * Everything the panel shows about the repository in this folder, read in the box and changing nothing
 * there. `linked` is the repository the box is linked to, as `host/path`.
 */
export async function readRepositoryStatus(
  git: WorkspaceGit,
  linked: string | null,
): Promise<BoxRepositoryStatus> {
  const { folder } = git;
  const status = await git.run(STATUS);
  if (status.exitCode !== 0) {
    return {
      folder,
      workingCopy: null,
      problem: {
        code: isNoRepository(status.tail) ? "no_repository" : "failed",
        detail: describeGitFailure(status.tail),
      },
    };
  }
  const { branch, head, files } = parseStatus(status.stdout.toString("utf8"));
  const [branches, operation, settings, waiting] = await Promise.all([
    readBranches(git),
    readOperation(git),
    readSettings(git),
    head === null ? { commits: [], omitted: 0 } : readWaitingCommits(git),
  ]);
  const follows = branch !== null && branches.tracked.has(branch) ? branch : null;
  const { ahead, behind } =
    follows === null || head === null
      ? { ahead: 0, behind: 0 }
      : await distance(git, "HEAD", `${TRACKED}${follows}`);
  return {
    folder,
    problem: null,
    workingCopy: {
      branch,
      head,
      follows,
      ahead,
      behind,
      operation,
      origin: settings.origin,
      matchesLink: linked === null || settings.origin === null ? null : settings.origin === linked,
      changes: files
        .slice(0, MAX_REPOSITORY_CHANGES)
        .map(({ path, kind, committable }) => ({ path, kind, committable })),
      changesOmitted: Math.max(0, files.length - MAX_REPOSITORY_CHANGES),
      commits: waiting.commits,
      commitsOmitted: waiting.omitted,
      branches: listBranches(branches, branch),
      identity: settings.identity,
    },
  };
}

const DIFF = [
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--no-renames",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];
const BINARY = /^(?:Binary files .* differ|GIT binary patch)$/m;

/** What changed in one file since the last commit. Only a file that {@link readState} lists is read. */
export async function readFileDiff(git: WorkspaceGit, path: string): Promise<RepositoryDiff> {
  const { head, files } = parseStatus(
    await git.ask(["--literal-pathspecs", ...STATUS, "--", path]).catch((error: unknown) => {
      throw error instanceof GitRefusal ? notFound("There is no repository in this folder any more.") : error;
    }),
  );
  const file = files.find((candidate) => candidate.path === path);
  if (file === undefined || file.kind === "nested") {
    throw notFound("This file has no changes to show.");
  }
  // A file that Git has never had is compared with nothing at all, which ends with 1 for "different".
  const fresh = head === null || file.kind === "added";
  const { exitCode, stdout, truncated, tail } = await git.run(
    fresh
      ? [...DIFF, "--no-index", "--", "/dev/null", path]
      : ["--literal-pathspecs", ...DIFF, "HEAD", "--", path],
    { maxOutputBytes: MAX_REPOSITORY_DIFF_BYTES },
  );
  if (!truncated && exitCode !== 0 && !(fresh && exitCode === 1)) {
    throw notFound(`This file's changes can't be read: ${describeGitFailure(tail)}`);
  }
  const whole = stdout.toString("utf8");
  const text = truncated ? whole.slice(0, whole.lastIndexOf("\n") + 1) : whole;
  const header = text.split("\n@@", 1)[0] ?? "";
  return { path, kind: file.kind, binary: BINARY.test(header), truncated, text };
}
