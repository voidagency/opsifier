import { z } from "zod";
import { accountEmail } from "../access";
import { workspaceFolder } from "./box-modules";
import { gitRemoteUrl, isValidGitRef } from "./source";

/** Changed files listed, and committed at once. A repository with more is better handled in the console. */
export const MAX_REPOSITORY_CHANGES = 5000;
/** Commits that wait to be sent, the newest first. Those past it are counted. */
export const MAX_REPOSITORY_COMMITS = 50;
export const MAX_REPOSITORY_BRANCHES = 500;
export const MAX_COMMIT_MESSAGE_CHARS = 10_000;
/** How much of one file's difference is sent. */
export const MAX_REPOSITORY_DIFF_BYTES = 256 * 1024;
const MAX_REPOSITORY_PATH_CHARS = 4096;

function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
}

/**
 * A file of a repository, from its root. A name with a line break in it, or that isn't written in UTF-8,
 * can't be shown as it is, so it can't be chosen either: those stay for the console.
 */
export function isRepositoryPath(value: string): boolean {
  return (
    value !== "" &&
    value.length <= MAX_REPOSITORY_PATH_CHARS &&
    !hasControlCharacter(value) &&
    !value.includes("�") &&
    value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
  );
}

export const repositoryPath = z.string().refine(isRepositoryPath, "This is not a file of the repository");

/** A branch that can be made, switched to or sent to. `HEAD` and `refs/…` mean something else to Git. */
export const isBranchName = (value: string): boolean =>
  isValidGitRef(value) && value !== "HEAD" && !value.startsWith("refs/");

export const gitBranch = z
  .string()
  .trim()
  .min(1, "Required")
  .max(200, "This is too long")
  .refine(isBranchName, "Use letters, numbers, dots, dashes and slashes, such as updates/december");

const commitSha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/, "Enter a full commit hash");

/** What the panel keeps about the repository a box works on, and what it holds to reach it. */
export const boxRepositoryLink = z.object({
  url: z.string(),
  /** Where in the workspace the repository is, where `.` is the workspace itself. */
  folder: z.string(),
  /** Decides which of the two credentials is used. */
  transport: z.enum(["ssh", "https"]),
  /** The half that goes on the repository, with write access for this box's commits to be sent. */
  sshKey: z.object({ publicKey: z.string(), fingerprint: z.string(), createdAt: z.string() }).nullable(),
  /** Never the token itself: it can be replaced or deleted, not read back. */
  token: z.object({ username: z.string(), savedAt: z.string() }).nullable(),
});
export type BoxRepositoryLink = z.infer<typeof boxRepositoryLink>;

export const boxRepository = z.object({
  /** Why nothing can be done in the workspace for now: Git runs in the box, so the box has to run. */
  unavailable: z.enum(["not_deployed", "not_running"]).nullable(),
  link: boxRepositoryLink.nullable(),
  /** True on a panel without Docker, which makes everything up. */
  simulated: z.boolean(),
});
export type BoxRepository = z.infer<typeof boxRepository>;

export const saveBoxRepositoryRequest = z.object({
  url: gitRemoteUrl,
  folder: workspaceFolder.default("."),
});
export type SaveBoxRepositoryRequest = z.input<typeof saveBoxRepositoryRequest>;

export const saveBoxRepositoryTokenRequest = z.object({
  username: z
    .string()
    .trim()
    .min(1, "Required")
    .max(255, "This is too long")
    .refine((value) => !hasControlCharacter(value), "This can't contain line breaks"),
  token: z
    .string()
    .trim()
    .min(1, "Required")
    .max(4096, "This is too long")
    .refine((value) => !/\s/.test(value) && !hasControlCharacter(value), "A token has no spaces"),
});
export type SaveBoxRepositoryTokenRequest = z.input<typeof saveBoxRepositoryTokenRequest>;

/** The Git hosts whose ways are known: where a key or a token goes, and what it can do there. */
export type GitHost = "github" | "gitlab" | "bitbucket" | "other";

export function gitHostOf(address: string): GitHost {
  const [, host = ""] = /^(?:[a-z]+:\/\/)?(?:[^/@]*@)?([^/:]+)/i.exec(address) ?? [];
  const name = host.toLowerCase();
  if (name === "github.com" || name.endsWith(".github.com")) {
    return "github";
  }
  if (name === "bitbucket.org" || name.endsWith(".bitbucket.org")) {
    return "bitbucket";
  }
  return name.includes("gitlab") ? "gitlab" : "other";
}

/** The user name that goes with an access token, where the host is known to expect a given one. */
export function tokenUsernameFor(url: string): string {
  const host = /^https:\/\/([^/:]+)/.exec(url)?.[1]?.toLowerCase() ?? "";
  if (host === "github.com") {
    return "x-access-token";
  }
  if (host === "bitbucket.org") {
    return "x-token-auth";
  }
  return host.includes("gitlab") ? "oauth2" : "";
}

/** What the repository answered to the credential a box was given. Nothing is written to find out. */
export const boxRepositoryAccess = z.object({
  read: z.boolean(),
  /** Null when reading already failed, so writing was not tried. A protected branch can still refuse. */
  write: z.boolean().nullable(),
  /** The reason given, in Git's words, when something was refused. */
  detail: z.string(),
  defaultBranch: z.string().nullable(),
  branches: z.array(z.string()),
});
export type BoxRepositoryAccess = z.infer<typeof boxRepositoryAccess>;

export const repositoryChangeKinds = [
  "added",
  "modified",
  "deleted",
  "conflicted",
  /** A submodule that points at another commit, or has changes of its own. */
  "submodule",
  /** A folder that is a repository itself, which this one only sees from outside. */
  "nested",
] as const;
export type RepositoryChangeKind = (typeof repositoryChangeKinds)[number];

export const repositoryChange = z.object({
  path: z.string(),
  kind: z.enum(repositoryChangeKinds),
  /** False for what has to be sorted out in the console first: a conflict, a nested repository. */
  committable: z.boolean(),
});
export type RepositoryChange = z.infer<typeof repositoryChange>;

export const repositoryCommit = z.object({
  sha: z.string(),
  subject: z.string(),
  author: z.string(),
  committedAt: z.string(),
});
export type RepositoryCommit = z.infer<typeof repositoryCommit>;

export const repositoryBranch = z.object({
  name: z.string(),
  local: z.boolean(),
  /** As of the last time the repository was read, not as of now. */
  remote: z.boolean(),
});
export type RepositoryBranch = z.infer<typeof repositoryBranch>;

/** Something started in the console and not finished there. Until it is, the panel changes nothing. */
export const repositoryOperations = ["merge", "rebase", "cherry_pick", "revert", "bisect"] as const;
export type RepositoryOperation = (typeof repositoryOperations)[number];

export const boxWorkingCopy = z.object({
  /** Null when no branch is checked out, only a commit. */
  branch: z.string().nullable(),
  /** Null until the first commit. */
  head: z.string().nullable(),
  /** The branch of the repository this one is compared with. Null when the repository has none for it. */
  follows: z.string().nullable(),
  ahead: z.number().int().min(0),
  behind: z.number().int().min(0),
  operation: z.enum(repositoryOperations).nullable(),
  /** The repository its own settings name, as `host/path`. Null when they name none. */
  origin: z.string().nullable(),
  /** Whether that is the one this box is linked to. Null when there is nothing to compare. */
  matchesLink: z.boolean().nullable(),
  changes: z.array(repositoryChange),
  changesOmitted: z.number().int().min(0),
  /** What no branch of the repository has yet, the newest first. */
  commits: z.array(repositoryCommit),
  commitsOmitted: z.number().int().min(0),
  branches: z.array(repositoryBranch),
  /** The name and address Git is set to sign commits with in this box, if it is. */
  identity: z.object({ name: z.string(), email: z.string() }).nullable(),
});
export type BoxWorkingCopy = z.infer<typeof boxWorkingCopy>;

export const boxRepositoryStatus = z.object({
  folder: z.string(),
  workingCopy: boxWorkingCopy.nullable(),
  /** Why there is none: no repository in the folder, or one that Git can't read, with what it said. */
  problem: z.object({ code: z.enum(["no_repository", "failed"]), detail: z.string() }).nullable(),
});
export type BoxRepositoryStatus = z.infer<typeof boxRepositoryStatus>;

export const repositoryDiffQuery = z.object({ path: repositoryPath });

export const repositoryDiff = z.object({
  path: z.string(),
  kind: z.enum(repositoryChangeKinds),
  /** Nothing to read in it: an image, an archive, a font. */
  binary: z.boolean(),
  /** Only the start of it is here. */
  truncated: z.boolean(),
  /** In the unified format, with its header. */
  text: z.string(),
});
export type RepositoryDiff = z.infer<typeof repositoryDiff>;

export const cloneBoxRepositoryRequest = z.object({
  /** Null for the repository's default branch. */
  branch: gitBranch.nullable().default(null),
  /** Files already in the workspace that the repository has too are replaced by the repository's. */
  replace: z.boolean().default(false),
});
export type CloneBoxRepositoryRequest = z.input<typeof cloneBoxRepositoryRequest>;

export const switchBoxBranchRequest = z.object({
  name: gitBranch,
  /** Makes it, from the commit that is checked out now. */
  create: z.boolean().default(false),
});
export type SwitchBoxBranchRequest = z.input<typeof switchBoxBranchRequest>;

export const commitBoxRepositoryRequest = z.object({
  paths: z
    .array(repositoryPath)
    .min(1, "Choose at least one file")
    .max(MAX_REPOSITORY_CHANGES, "This is too many files for one commit from here")
    .refine((paths) => new Set(paths).size === paths.length, "A file is named twice"),
  message: z
    .string()
    .overwrite((value) => value.replace(/\r\n?/g, "\n").trim())
    .min(1, "Required")
    .max(MAX_COMMIT_MESSAGE_CHARS, "This is too long")
    .refine((value) => !value.includes("\0"), "This contains a character that can't be written"),
  author: z.object({
    // Git drops the punctuation around a name, and refuses one with nothing left.
    name: z
      .string()
      .trim()
      .min(1, "Required")
      .max(100, "This is too long")
      .refine(
        (value) => /[\p{L}\p{N}]/u.test(value) && !/[<>]/.test(value) && !hasControlCharacter(value),
        "Use a name without < or >",
      ),
    email: accountEmail,
  }),
  /** What was checked out when the files were chosen. Nothing is committed anywhere else. */
  branch: z.string().min(1, "Required").max(255, "This is too long"),
  head: commitSha.nullable(),
});
export type CommitBoxRepositoryRequest = z.input<typeof commitBoxRepositoryRequest>;

export const pushBoxRepositoryRequest = z.object({
  /** The branch of the repository that gets the commits. Made when it isn't there yet. */
  to: gitBranch,
  /** The last commit that was shown as waiting. Nothing is sent when another was made since. */
  commit: commitSha,
});
export type PushBoxRepositoryRequest = z.input<typeof pushBoxRepositoryRequest>;
