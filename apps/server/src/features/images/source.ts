import { type ImageSource, isSshRemote, isValidGitRef, type RepositoryRef } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { images } from "../../core/db/schema";
import { type AppError, badRequest, notFound } from "../../core/errors";
import { type ToolResult, ToolTimeoutError } from "../../core/tools";
import { getGithubToken } from "../github/service";
import { isHostKnown, knownHostLines } from "../known-hosts/service";
import {
  describeGitFailure,
  type GitFailureKind,
  type GitRemote,
  gitFailureKind,
  runGit,
  withGitSession,
} from "../service-tabs/source/build/git";
import { githubRepositoryKey, repositoryKey, sshHostOf } from "../service-tabs/source/identity";
import { failure } from "./problems";
import { findImageById, type ImageRow, updateImageRow } from "./repo";

/** Where an image's code comes from, and what the panel shows there to be let in. */
export type Readable = Pick<typeof images.$inferSelect, "source" | "sshKey">;

const READ_TIMEOUT_MS = 30_000;
/** Far past any repository whose branches and tags somebody follows. */
const MAX_REFS = 20_000;
const REF_LINE = /^([0-9a-f]{40}|[0-9a-f]{64})\trefs\/(heads|tags)\/(.+)$/;
/** What an annotated tag leads to, which Git lists under the tag's own name with this after it. */
const PEELED = "^{}";

/** The repository as a person reads it. */
export const repositoryOf = (source: ImageSource): string =>
  source.type === "github" ? source.repository : source.url;

/** The same for comparing two of them, however each was written. */
export const sourceKey = (source: ImageSource): string =>
  source.type === "github" ? githubRepositoryKey(source.repository) : repositoryKey(source.url);

/**
 * Refuses an address over SSH whose server nobody vouched for, or that the image's key isn't for. Only an
 * administrator sets where an image comes from, so the panel's GitHub account answers for any repository.
 */
export function assertReadable(deps: Pick<AppDeps, "db">, { source, sshKey }: Readable): void {
  if (source.type === "github" || !isSshRemote(source.url)) {
    return;
  }
  const { host, port } = sshHostOf(source.url);
  if (!isHostKnown(deps, host, port)) {
    throw badRequest(
      "ssh_host_unknown",
      `Opsifier does not know the identity of ${host}. An administrator can add it under Settings, Known hosts.`,
      { "source.url": "This server's identity is not on the list of known hosts" },
    );
  }
  const boundTo = sshKey?.boundTo ?? null;
  if (boundTo !== null && boundTo !== repositoryKey(source.url)) {
    throw badRequest(
      "ssh_key_bound",
      `This image's deploy key is tied to ${boundTo}. Delete it and generate a new one to use another repository.`,
      { "source.url": "The deploy key is tied to another repository" },
    );
  }
}

export function isReadable(deps: Pick<AppDeps, "db">, image: Readable): boolean {
  try {
    assertReadable(deps, image);
    return true;
  } catch {
    return false;
  }
}

export function remoteOf(deps: Pick<AppDeps, "db" | "secrets">, { source, sshKey }: Readable): GitRemote {
  if (source.type === "github") {
    return {
      url: `https://github.com/${source.repository}.git`,
      sealedKey: null,
      token: getGithubToken(deps),
      knownHosts: "",
    };
  }
  if (!isSshRemote(source.url)) {
    return { url: source.url, sealedKey: null, token: null, knownHosts: "" };
  }
  const { host, port } = sshHostOf(source.url);
  return {
    url: source.url,
    sealedKey: sshKey?.sealedPrivateKey ?? null,
    token: null,
    knownHosts: knownHostLines(deps, host, port),
  };
}

/**
 * The repository of a saved image, about to be read. The first one its deploy key is offered to claims it,
 * for good: whoever changes the address later can't have the key shown anywhere else.
 */
export function openRepository(
  deps: Pick<AppDeps, "db" | "secrets">,
  { id }: Pick<ImageRow, "id">,
): GitRemote {
  const image = findImageById(deps.db, id);
  if (image === undefined) {
    throw notFound("No such image.");
  }
  assertReadable(deps, image);
  const { source, sshKey } = image;
  if (source.type === "git" && isSshRemote(source.url) && sshKey !== null && sshKey.boundTo === null) {
    updateImageRow(deps.db, id, { sshKey: { ...sshKey, boundTo: repositoryKey(source.url) } });
  }
  return remoteOf(deps, image);
}

const GIT_PROBLEMS: Readonly<Record<GitFailureKind, readonly [code: string, message: string]>> = {
  access: ["repository_access", "The repository refused access, or isn't at that address."],
  "ref-missing": ["ref_missing", "The repository has no such branch, tag or commit."],
  network: ["repository_host_unreachable", "The repository could not be reached."],
  size: ["repository_too_large", "The repository is too large to fetch."],
  unreachable: ["repository_unreadable", "The repository could not be read."],
};
/** A host in trouble of its own, which Git's words leave among those not told apart. */
const HOST_DOWN = /returned error: 5\d\d\b/i;

/** Why a repository could not be read, with Git's own words after it. */
export function gitProblem(kind: GitFailureKind, reason = ""): AppError {
  const [code, message] = GIT_PROBLEMS[HOST_DOWN.test(reason) ? "network" : kind];
  return failure(code, reason === "" ? message : `${message} (${reason})`, reason === "" ? {} : { reason });
}

async function listed(
  deps: Pick<AppDeps, "config" | "secrets" | "tools">,
  remote: GitRemote,
  args: (url: string) => string[],
  signal: AbortSignal | undefined,
  allowProtocols: string | undefined,
): Promise<{ refs: RepositoryRef[]; cut: boolean }> {
  const found = new Map<string, RepositoryRef>();
  let cut = false;
  const read = (line: string) => {
    const [, commit, folder, listedName] = REF_LINE.exec(line) ?? [];
    if (commit === undefined || listedName === undefined) {
      return;
    }
    const name = listedName.endsWith(PEELED) ? listedName.slice(0, -PEELED.length) : listedName;
    const kind = folder === "heads" ? "branch" : "tag";
    const key = `${kind}:${name}`;
    if (!isValidGitRef(name) || name.length > 255) {
      return;
    }
    if (!found.has(key) && found.size >= MAX_REFS) {
      cut = true;
      return;
    }
    // An annotated tag comes first as itself and then as its commit, which is the one that counts.
    found.set(key, { kind, name, commit });
  };
  const { exitCode, tail } = await withGitSession(deps, remote, { allowProtocols }, (session) =>
    runGit(deps, session, args(remote.url), { signal, onLine: read, timeoutMs: READ_TIMEOUT_MS }),
  ).catch((error: unknown): ToolResult => {
    if (error instanceof ToolTimeoutError) {
      throw gitProblem("network", "it did not answer in time");
    }
    throw error;
  });
  if (exitCode !== 0) {
    throw gitProblem(gitFailureKind(tail), describeGitFailure(tail));
  }
  return { refs: [...found.values()], cut };
}

interface ReadOptions {
  signal?: AbortSignal;
  /** Tests point this at `file:` to read a local repository. Nothing else ever sets it. */
  allowProtocols?: string;
}

/** Every branch and tag of a repository, each with the commit it leads to now. */
export const readRefs = (
  deps: Pick<AppDeps, "config" | "secrets" | "tools">,
  remote: GitRemote,
  { signal, allowProtocols }: ReadOptions = {},
): Promise<{ refs: RepositoryRef[]; cut: boolean }> =>
  listed(deps, remote, (url) => ["ls-remote", "--heads", "--tags", "--", url], signal, allowProtocols);

/** The commit a branch or a tag leads to now. */
export async function readCommit(
  deps: Pick<AppDeps, "config" | "secrets" | "tools">,
  remote: GitRemote,
  { kind, name }: Pick<RepositoryRef, "kind" | "name">,
  { signal, allowProtocols }: ReadOptions = {},
): Promise<string> {
  const full = `refs/${kind === "branch" ? "heads" : "tags"}/${name}`;
  const { refs } = await listed(
    deps,
    remote,
    (url) => ["ls-remote", "--", url, full, ...(kind === "tag" ? [`${full}${PEELED}`] : [])],
    signal,
    allowProtocols,
  );
  const ref = refs.find((each) => each.kind === kind && each.name === name);
  if (ref === undefined) {
    throw gitProblem("ref-missing");
  }
  return ref.commit;
}
