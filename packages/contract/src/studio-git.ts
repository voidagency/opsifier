import { z } from "zod";
import { type GitHost, gitHostOf } from "./service-tabs/box-repository";

/**
 * Where the repositories of the Studio's projects are: at GitHub, GitLab or Bitbucket, or on any other
 * server that gives them over HTTPS.
 */
export const GITHUB_HOST = "github.com";

/** A repository: its host, with a port when it has one of its own, and its path there. */
export interface StudioRepository {
  host: string;
  path: string;
}

/** The hosts whose addresses are the same with `.git` at their end or without. */
const KNOWN_HOSTS: Readonly<Record<string, string>> = {
  [GITHUB_HOST]: "GitHub",
  "gitlab.com": "GitLab",
  "bitbucket.org": "Bitbucket",
};

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST = new RegExp(`^(?=.{1,253}(?::|$))${LABEL}(?:\\.${LABEL})+(?::\\d{1,5})?$`);
const SEGMENT = /^[A-Za-z0-9._~+-]{1,100}$/;
const MAX_SEGMENTS = 10;

const isSegment = (value: string): boolean => SEGMENT.test(value) && value !== "." && value !== "..";

/** What people call a Git host: its product for the ones everybody knows, its own name for any other. */
export const gitHostLabel = (host: string): string => KNOWN_HOSTS[host] ?? host;

/** What makes an address one the Studio can't take, for a message that says it. */
export type RepositoryAddressProblem =
  /** Not the address of a repository. */
  | "invalid"
  /** A server that would be given the token in the clear. */
  | "insecure"
  /** A password or a token in the address: it goes in a key, never here. */
  | "credentials";

/** The name of a host as it is everywhere else: the web's `www`, or the one its SSH addresses go through, left out. */
function hostName(given: string): string {
  const name = given.toLowerCase().replace(/:443$/, "");
  const plain = name.replace(/^(?:www|ssh|altssh)\./, "");
  return KNOWN_HOSTS[plain] === undefined ? name : plain;
}

/** The path of a repository in what is left of its address, which may go on to one of its pages. */
function repositoryPath(host: string, rest: string): string | null {
  const kind = gitHostOf(host);
  const repository = kind === "gitlab" ? (rest.split("/-/", 1)[0] ?? "") : rest;
  let segments = repository.split("/").filter((segment) => segment !== "");
  if (kind === "github" || kind === "bitbucket") {
    segments = segments.slice(0, 2);
  }
  const last = segments.at(-1);
  if (last !== undefined && KNOWN_HOSTS[host] !== undefined) {
    segments[segments.length - 1] = last.replace(/\.git$/i, "");
  }
  const fewest = kind === "other" ? 1 : 2;
  return segments.length >= fewest && segments.length <= MAX_SEGMENTS && segments.every(isSegment)
    ? segments.join("/")
    : null;
}

/**
 * A repository from what people copy: the address of its page, the one Git clones over HTTPS or SSH, or
 * `owner/name`, which is GitHub's.
 */
export function parseRepositoryAddress(
  input: string,
): StudioRepository | { problem: RepositoryAddressProblem } {
  const given = input.trim();
  const url = /^(https?|ssh):\/\/(?:([^@/\s]*)@)?([^/\s]+)\/([^\s?#]*)(?:[?#]\S*)?$/i.exec(given);
  const ssh = /^([^@/:\s]+)@([^:/\s]+):([^\s?#]+)$/.exec(given);
  const bare = /^([^/@:\s]+\.[^/@\s]+)\/([^\s?#]+\/[^\s?#]+)$/.exec(given);
  let host = GITHUB_HOST;
  let rest = given;
  if (url !== null) {
    const [, scheme = "", user = "", server = "", path = ""] = url;
    if (scheme.toLowerCase() !== "ssh" && user.includes(":")) {
      return { problem: "credentials" };
    }
    // The port of an SSH address is not the one of the web.
    host = hostName(scheme.toLowerCase() === "ssh" ? server.replace(/:\d+$/, "") : server);
    if (scheme.toLowerCase() === "http" && KNOWN_HOSTS[host] === undefined) {
      return { problem: "insecure" };
    }
    rest = path;
  } else if (ssh !== null) {
    host = hostName(ssh[2] ?? "");
    rest = ssh[3] ?? "";
  } else if (bare !== null) {
    host = hostName(bare[1] ?? "");
    rest = bare[2] ?? "";
  } else if (!/^[^/\s]+\/[^/\s]+\/?$/.test(given)) {
    return { problem: "invalid" };
  }
  const path = HOST.test(host) ? repositoryPath(host, rest) : null;
  if (path === null || (host === GITHUB_HOST && !githubOwner.safeParse(path.split("/", 1)[0]).success)) {
    return { problem: "invalid" };
  }
  return { host, path };
}

/** The address Git reads a repository at, and sends it changes. */
export const cloneUrlOf = ({ host, path }: StudioRepository): string =>
  `https://${host}/${path}${KNOWN_HOSTS[host] === undefined ? "" : ".git"}`;

/** A repository in a few words: `owner/name` for GitHub's, as everybody writes them, its host first for any other. */
export const repositoryLabel = ({ host, path }: StudioRepository): string =>
  host === GITHUB_HOST ? path : `${host}/${path}`;

/** Where to ask for a branch to be merged, on the hosts that have a page for it. */
export function mergeRequestUrl(
  { host, path }: StudioRepository,
  branch: string,
  into: string | null,
): string | null {
  const repository = `https://${host}/${path}`;
  const from = encodeURIComponent(branch);
  const pages: Record<GitHost, () => string | null> = {
    github: () =>
      `${repository}/compare/${into === null ? "" : `${encodeURIComponent(into)}...`}${from}?expand=1`,
    gitlab: () =>
      `${repository.replace(/\.git$/, "")}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${from}${
        into === null ? "" : `&merge_request%5Btarget_branch%5D=${encodeURIComponent(into)}`
      }`,
    bitbucket: () => `${repository}/pull-requests/new?source=${from}&t=1`,
    other: () => null,
  };
  return pages[gitHostOf(host)]();
}

/** A GitHub account or organization, as it appears in github.com/<owner>/<repository>. */
export const githubOwner = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/, "A GitHub account or organization name");

/** A GitHub token as GitHub writes them: a fine-grained one starts with github_pat_. */
export const githubTokenValue = z
  .string()
  .trim()
  .min(20, "A GitHub token is longer than that")
  .max(255, "Must be at most 255 characters")
  .regex(/^[A-Za-z0-9_]+$/, "A GitHub token holds letters, digits and underscores only");

export const studioBranch = z
  .string()
  .trim()
  .max(200)
  .regex(/^[A-Za-z0-9._/-]+$/, "A branch name")
  .refine((value) => !value.startsWith("-") && !value.includes(".."), "A branch name");

/** The name of a Studio project: its folder, and what its branch and its Opsifier project are named after. */
export const studioProjectName = z
  .string()
  .trim()
  .max(60, "At most 60 characters")
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Lowercase letters and digits, with single dashes between them");

export const gitHostName = z
  .string()
  .trim()
  .toLowerCase()
  .regex(HOST, "The name of a Git server, such as bitbucket.org or git.example.com");

const gitTokenValue = z
  .string()
  .trim()
  .min(8, "A token is longer than that")
  .max(4096, "This is too long")
  .regex(/^[\x21-\x7e]+$/, "A token has no spaces");

const gitUsername = z
  .string()
  .trim()
  .min(1, "Required")
  .max(255, "This is too long")
  .regex(/^[A-Za-z0-9._%+@-]+$/, "Letters, digits and ._%+@- only");

/** What a key opens at its host: an account, a group, or one repository. */
const isScope = (host: string, value: string): boolean =>
  value === ""
    ? KNOWN_HOSTS[host] === undefined
    : value.split("/").length <= MAX_SEGMENTS && value.split("/").every(isSegment);

/**
 * One of the Studio's keys: a token for the repositories of one account, of one group, or for one of them
 * alone, which the panel uses for a project whose repository it opens. The token itself is never sent back.
 */
export const studioGithubKey = z.object({
  id: z.string(),
  /** The Git host it is for. */
  host: z.string(),
  /**
   * What it opens there: an account, an organization, a workspace, a group, or one repository, by its path. Empty
   * for everything on a server of its own.
   */
  owner: z.string(),
  /** Who the token goes with, where the host expects a name the panel doesn't know. */
  username: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  /**
   * What the last check found: whether the host took the token, whose it is, when it expires, and when it
   * was checked. Null until a check says, and again once the token is replaced. Only GitHub says whose a token is
   * and when it ends: for another host, its end is the day somebody gave with it.
   */
  valid: z.boolean().nullable(),
  login: z.string().nullable(),
  expiresAt: z.iso.datetime().nullable(),
  checkedAt: z.iso.datetime().nullable(),
});
export type StudioGithubKey = z.infer<typeof studioGithubKey>;

/** GET /api/v1/settings/studio/github-keys: the keys of every host. */
export const studioGithubKeyList = z.object({ keys: z.array(studioGithubKey) });
export type StudioGithubKeyList = z.infer<typeof studioGithubKeyList>;

/** When a token ends, for a host that doesn't say. */
const tokenEnd = z.iso.datetime().nullable().default(null);

/** POST /api/v1/settings/studio/github-keys: one key for each thing it opens. */
export const addStudioGithubKeyRequest = z
  .strictObject({
    host: gitHostName.default(GITHUB_HOST),
    owner: z.string().trim().max(300),
    username: gitUsername.nullable().default(null),
    token: z.string().trim(),
    expiresAt: tokenEnd,
  })
  .superRefine(({ host, owner, token }, context) => {
    const issue = (path: string, message: string) =>
      context.addIssue({ code: "custom", path: [path], message });
    const checked = (host === GITHUB_HOST ? githubTokenValue : gitTokenValue).safeParse(token);
    if (!checked.success) {
      issue("token", checked.error.issues[0]?.message ?? "A token");
    }
    if (host === GITHUB_HOST) {
      if (!githubOwner.safeParse(owner).success) {
        issue("owner", "A GitHub account or organization name");
      }
    } else if (!isScope(host, owner)) {
      issue("owner", "An account, a group or a repository, as in its address: team, or team/site");
    }
  });
export type AddStudioGithubKeyRequest = z.input<typeof addStudioGithubKeyRequest>;
export type AddStudioGithubKeyFields = z.output<typeof addStudioGithubKeyRequest>;

/** PUT /api/v1/settings/studio/github-keys/{key}: a new token that opens the same. */
export const replaceStudioGithubKeyRequest = z.strictObject({ token: gitTokenValue, expiresAt: tokenEnd });
export type ReplaceStudioGithubKeyRequest = z.input<typeof replaceStudioGithubKeyRequest>;

export const studioGithubKeyPath = z.object({ key: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid id") });

/** DELETE /api/v1/settings/studio/github-keys/{key} */
export const deletedStudioGithubKey = z.object({ id: z.string() });

/**
 * POST /api/v1/settings/studio/github-keys/{key}/check: the repository to ask about, by its path at the key's
 * host. GitHub says enough of a token without one. For another host, left out, the panel asks about one the key is
 * for or a project of the Studio that it opens.
 */
export const checkStudioGithubKeyQuery = z.object({ repository: z.string().trim().max(300).optional() });

/**
 * What the host says of the token. `repositories` counts the private repositories of the owner it reads, when
 * GitHub says.
 */
export const studioGithubKeyCheck = z.object({
  ok: z.boolean(),
  login: z.string().nullable(),
  expiresAt: z.iso.datetime().nullable(),
  repositories: z.number().int().min(0).nullable(),
  message: z.string().nullable(),
  /** The repository that was asked about, on another host than GitHub, and whether the token can send it changes. */
  repository: z.string().nullable(),
  write: z.boolean().nullable(),
});
export type StudioGithubKeyCheck = z.infer<typeof studioGithubKeyCheck>;
