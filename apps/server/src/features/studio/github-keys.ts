import {
  type AddStudioGithubKeyRequest,
  GITHUB_HOST,
  gitHostLabel,
  githubTokenValue,
  parseRepositoryAddress,
  type ReplaceStudioGithubKeyRequest,
  repositoryLabel,
  type StudioGithubKey,
  type StudioGithubKeyCheck,
  type StudioRepository,
} from "@opsifier/contract";
import { nanoid } from "nanoid";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { badRequest, conflict, notFound } from "../../core/errors";
import { parseTokenExpiry, TOKEN_EXPIRY_HEADER } from "../github/client";
import { getSetting, putSetting } from "../system/repo";
import { askRepository, findRepository, type GitCredential, isOnGithub, usernameFor } from "./git-hosts";
import * as repo from "./repo";

/**
 * The Studio's keys: a token for the repositories of one account or group, or for one repository, since
 * that is all a careful token opens. They are named after GitHub, the first host they served: each says
 * which Git host it is for. They serve projects that have an agent server of their own: the panel copies
 * such a project and passes its agent's git on to the host with the key that opens its repository. For
 * GitHub, it falls back on the model agent server's GITHUB_TOKEN secret when there is none, or when
 * GitHub refuses the key. A token is kept sealed and never sent back.
 */

const SETTINGS_KEY = "studio_github_keys";
/** Some hosts give tokens for one repository at a time. */
const MAX_KEYS = 200;
const GITHUB_API = "https://api.github.com";
const CHECK_TIMEOUT_MS = 10_000;

const storedKey = z.object({
  id: z.string(),
  host: z.string().default(GITHUB_HOST),
  owner: z.string(),
  username: z.string().nullable().default(null),
  sealedToken: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  valid: z.boolean().nullable().default(null),
  login: z.string().nullable().default(null),
  expiresAt: z.string().nullable().default(null),
  checkedAt: z.string().nullable().default(null),
});
type StoredKey = z.infer<typeof storedKey>;

/** Each sealed token is bound to its key, so one cannot be moved to stand in for another. */
const contextOf = (id: string) => `studio-github-key:${id}`;
const sameOwner = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** A path as every host reads it, whatever the case it is typed in and with `.git` at its end or not. */
const plainPath = (path: string) => path.toLowerCase().replace(/\.git$/, "");
const sameScope = (a: Pick<StoredKey, "host" | "owner">, b: Pick<StoredKey, "host" | "owner">) =>
  a.host === b.host && plainPath(a.owner) === plainPath(b.owner);

/** What a key opens, as people write it: an owner on GitHub, the address of a group or a repository elsewhere. */
export const keyScope = ({ host, owner }: Pick<StudioGithubKey, "host" | "owner">): string =>
  owner === "" ? host : repositoryLabel({ host, path: owner });

/** What a key is called in a sentence. */
export const keyName = (key: Pick<StudioGithubKey, "host" | "owner">): string =>
  `the Studio's ${isOnGithub(key) ? "GitHub " : ""}key for ${keyScope(key)}`;

/** The stored entries as they are. A value that is not a list is refused: writing would lose it. */
function storedEntries(deps: Pick<AppDeps, "db">): unknown[] {
  const value = getSetting(deps.db, SETTINGS_KEY);
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw conflict(
      "studio_github_keys_unreadable",
      "The Studio's GitHub keys cannot be read on this server, so nothing was changed.",
    );
  }
  return value;
}

/** Each entry read on its own: one that does not parse hides no other. */
function readKeys(deps: Pick<AppDeps, "db">): StoredKey[] {
  let entries: unknown[];
  try {
    entries = storedEntries(deps);
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const parsed = storedKey.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

/** Writes the keys a change makes, with every entry it could not read kept as it was. */
function updateKeys(
  deps: Pick<AppDeps, "db" | "now">,
  change: (keys: StoredKey[]) => StoredKey[],
): StoredKey[] {
  const entries = storedEntries(deps);
  const unreadable = entries.filter((entry) => !storedKey.safeParse(entry).success);
  const keys = change(
    entries.flatMap((entry) => {
      const parsed = storedKey.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    }),
  );
  putSetting(deps.db, SETTINGS_KEY, [...keys, ...unreadable], new Date(deps.now()));
  return keys;
}

const toKey = ({ sealedToken: _sealed, ...key }: StoredKey): StudioGithubKey => key;

function requireKey(deps: Pick<AppDeps, "db">, id: string): StoredKey {
  const key = readKeys(deps).find((one) => one.id === id);
  if (key === undefined) {
    throw notFound("The Studio has no such key.");
  }
  return key;
}

export function listGithubKeys(deps: Pick<AppDeps, "db">): StudioGithubKey[] {
  return readKeys(deps)
    .sort((a, b) => a.host.localeCompare(b.host) || a.owner.localeCompare(b.owner))
    .map(toKey);
}

/** GitHub says itself when a token ends. For any other host, it is the day somebody gave with it. */
const endGivenFor = (host: string, given: string | null | undefined): string | null =>
  host === GITHUB_HOST ? null : (given ?? null);

export function addGithubKey(
  deps: AppDeps,
  request: AddStudioGithubKeyRequest,
  actorEmail: string | undefined,
): StudioGithubKey {
  const now = new Date(deps.now()).toISOString();
  const id = nanoid();
  const { host = GITHUB_HOST, owner, username = null } = request;
  const key: StoredKey = {
    id,
    host,
    owner,
    username,
    sealedToken: deps.secrets.seal(request.token, contextOf(id)),
    createdAt: now,
    updatedAt: now,
    valid: null,
    login: null,
    expiresAt: endGivenFor(host, request.expiresAt),
    checkedAt: null,
  };
  updateKeys(deps, (keys) => {
    if (keys.some((one) => sameScope(one, key))) {
      throw conflict(
        "studio_github_key_exists",
        `The Studio has a ${isOnGithub(key) ? "GitHub " : ""}key for ${keyScope(key)} already: give it a new token instead.`,
        { owner: "Has a key already" },
      );
    }
    if (keys.length >= MAX_KEYS) {
      throw conflict("too_many_github_keys", `The Studio holds at most ${MAX_KEYS} keys.`);
    }
    return [...keys, key];
  });
  deps.actions.record({ type: "studio.github-key", title: `Add ${keyName(key)}`, actorEmail });
  return toKey(key);
}

export function replaceGithubKey(
  deps: AppDeps,
  id: string,
  { token, expiresAt }: ReplaceStudioGithubKeyRequest,
  actorEmail: string | undefined,
): StudioGithubKey {
  const current = requireKey(deps, id);
  const checked = isOnGithub(current) ? githubTokenValue.safeParse(token) : null;
  if (checked?.success === false) {
    const said = checked.error.issues[0]?.message ?? "A GitHub token";
    throw badRequest("studio_github_token_invalid", `${said}.`, { token: said });
  }
  const replaced: StoredKey = {
    ...current,
    sealedToken: deps.secrets.seal(token, contextOf(id)),
    updatedAt: new Date(deps.now()).toISOString(),
    // What a check said was about the token before.
    valid: null,
    login: null,
    expiresAt: endGivenFor(current.host, expiresAt),
    checkedAt: null,
  };
  updateKeys(deps, (keys) => keys.map((one) => (one.id === id ? replaced : one)));
  deps.actions.record({
    type: "studio.github-key",
    title: `Give ${keyName(current)} a new token`,
    actorEmail,
  });
  return toKey(replaced);
}

export function removeGithubKey(deps: AppDeps, id: string, actorEmail: string | undefined): { id: string } {
  const current = requireKey(deps, id);
  updateKeys(deps, (keys) => keys.filter((one) => one.id !== id));
  deps.actions.record({ type: "studio.github-key", title: `Remove ${keyName(current)}`, actorEmail });
  return { id };
}

/** Whether a key opens a repository: its own, or one of the account or group it is for. */
function opens(key: Pick<StoredKey, "host" | "owner">, { host, path }: StudioRepository): boolean {
  const scope = plainPath(key.owner);
  const asked = plainPath(path);
  return key.host === host && (scope === "" || asked === scope || asked.startsWith(`${scope}/`));
}

/** The key that opens a repository, the one that opens the least when several do: it was made for it. */
const keyThatOpens = (deps: Pick<AppDeps, "db">, repository: StudioRepository): StoredKey | undefined =>
  readKeys(deps)
    .filter((key) => opens(key, repository))
    .sort((a, b) => b.owner.length - a.owner.length)[0];

const credentialOf = (deps: Pick<AppDeps, "secrets">, key: StoredKey): GitCredential => ({
  username: usernameFor(key.host, key.username),
  token: deps.secrets.unseal(key.sealedToken, contextOf(key.id)),
});

/** What the Studio's key that opens this repository is called, or null without one. */
export function nameOfKeyFor(deps: Pick<AppDeps, "db">, repository: StudioRepository): string | null {
  const key = keyThatOpens(deps, repository);
  return key === undefined ? null : keyName(key);
}

/** What the panel signs in to a repository's host with, from the key that opens it, or null without one. */
export function keyFor(
  deps: Pick<AppDeps, "db" | "secrets">,
  repository: StudioRepository,
): GitCredential | null {
  const key = keyThatOpens(deps, repository);
  return key === undefined ? null : credentialOf(deps, key);
}

/** The keys whose end is known, or that their host refuses, for whoever warns of it. */
export function endsOfGithubKeys(deps: Pick<AppDeps, "db">): Array<{
  id: string;
  /** What it opens, and at which host. */
  scope: string;
  host: string;
  name: string;
  savedAt: string;
  expiresAt: string | null;
  refused: boolean;
  checkedAt: string | null;
}> {
  return readKeys(deps).flatMap(({ id, host, owner, updatedAt, expiresAt, valid, checkedAt }) =>
    expiresAt === null && valid !== false
      ? []
      : [
          {
            id,
            scope: keyScope({ host, owner }),
            host: gitHostLabel(host),
            name: keyName({ host, owner }),
            savedAt: updatedAt,
            expiresAt,
            refused: valid === false,
            checkedAt,
          },
        ],
  );
}

/**
 * When GitHub last answered about the token of each of its keys, null when it was never asked. No other
 * host says anything of a token by itself: it is only asked for a repository.
 */
export const checksOfGithubKeys = (
  deps: Pick<AppDeps, "db">,
): Array<{ id: string; savedAt: string; checkedAt: string | null; refused: boolean }> =>
  readKeys(deps)
    .filter(isOnGithub)
    .map(({ id, updatedAt, checkedAt, valid }) => ({
      id,
      savedAt: updatedAt,
      checkedAt,
      refused: valid === false,
    }));

/** The number of the last page GitHub links to, which, one item a page, is how many there are. */
export function lastPageOf(link: string | null): number | null {
  const match = link === null ? null : /[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(link);
  return match === null ? null : Number(match[1]);
}

const githubHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
  "user-agent": "Opsifier",
});

const failed = (message: string, repository: string | null = null): StudioGithubKeyCheck => ({
  ok: false,
  login: null,
  expiresAt: null,
  repositories: null,
  message,
  repository,
  write: null,
});

/** How many private repositories of the owner the token reads, when GitHub says. */
async function privateRepositories(
  token: string,
  owner: string,
  login: string | null,
): Promise<number | null> {
  const path =
    login !== null && sameOwner(login, owner)
      ? "/user/repos?visibility=private&affiliation=owner&per_page=1"
      : `/orgs/${encodeURIComponent(owner)}/repos?type=private&per_page=1`;
  try {
    const answer = await fetch(`${GITHUB_API}${path}`, {
      headers: githubHeaders(token),
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (!answer.ok) {
      return null;
    }
    const last = lastPageOf(answer.headers.get("link"));
    if (last !== null) {
      return last;
    }
    const body = (await answer.json()) as unknown;
    return Array.isArray(body) ? body.length : null;
  } catch {
    return null;
  }
}

/**
 * The repository to ask another host than GitHub about, which says nothing of a token alone: the one
 * somebody names, one of the Studio's projects that the key opens, or the one the key is for. Only
 * its host knows whether that last one is a repository or a group of them: `sure` is false.
 */
function repositoryToAsk(
  deps: Pick<AppDeps, "db">,
  key: StoredKey,
  named: string | undefined,
): { repository: StudioRepository; sure: boolean } | null {
  if (named !== undefined && named !== "") {
    const isWhole = /^[a-z]+:\/\/|^[^/]+@/i.test(named) || named.startsWith(`${key.host}/`);
    const given = isWhole ? named : `https://${key.host}/${named}`;
    const repository = parseRepositoryAddress(given);
    if ("problem" in repository || !opens(key, repository)) {
      const said = `A repository that ${keyName(key)} is for`;
      throw badRequest("studio_repository_invalid", `${said}, such as ${keyScope(key)}/name.`, {
        repository: said,
      });
    }
    return { repository, sure: true };
  }
  const project = repo
    .listLinkedApps(deps.db)
    .map(({ gitHost: host, repository: path }) => (path === null ? null : { host, path }))
    .find((repository) => repository !== null && opens(key, repository));
  if (project !== null && project !== undefined) {
    return { repository: project, sure: true };
  }
  const own = parseRepositoryAddress(`https://${key.host}/${key.owner}`);
  return "problem" in own ? null : { repository: own, sure: false };
}

/** What a repository's host lets the key do there: read it, and send it changes. Nothing is written. */
async function tryKey(
  credential: GitCredential,
  asked: StudioRepository,
): Promise<StudioGithubKeyCheck & { refused: boolean }> {
  const { repository, answer } = await findRepository(asked, credential);
  const label = repositoryLabel(repository);
  const host = gitHostLabel(repository.host);
  switch (answer.kind) {
    case "open":
      break;
    case "refused":
      return {
        ...failed(`${host} refused this token: it is wrong, revoked or expired.`, label),
        refused: true,
      };
    case "closed":
      return { ...failed(`${host} does not let this token read ${label}.`, label), refused: false };
    case "unreachable":
      return {
        ...failed(
          `${host} could not be reached from the server${answer.why === "" ? "." : `: ${answer.why}`}`,
          label,
        ),
        refused: false,
      };
    case "moved":
      return { ...failed(`${host} says ${label} is somewhere else.`, label), refused: false };
    default:
      return {
        ...failed(`${host} answered ${answer.status}, not as a Git server does.`, label),
        refused: false,
      };
  }
  const push = await askRepository(repository, "git-receive-pack", credential);
  return {
    ok: true,
    login: null,
    expiresAt: null,
    repositories: null,
    message: null,
    repository: label,
    write: push.kind === "open",
    refused: false,
  };
}

/**
 * Asks the host about the key's token, and keeps what it said next to the key, unless the token was
 * replaced meanwhile: then what was found is about a token the key no longer holds.
 */
export async function checkGithubKey(
  deps: AppDeps,
  id: string,
  named?: string,
): Promise<StudioGithubKeyCheck> {
  const key = requireKey(deps, id);
  const token = deps.secrets.unseal(key.sealedToken, contextOf(key.id));
  const remember = (found: Pick<StoredKey, "valid" | "login" | "expiresAt">) => {
    updateKeys(deps, (keys) =>
      keys.map((one) =>
        one.id === id && one.sealedToken === key.sealedToken
          ? { ...one, ...found, checkedAt: new Date(deps.now()).toISOString() }
          : one,
      ),
    );
  };
  if (!isOnGithub(key)) {
    const asked = repositoryToAsk(deps, key, named);
    const tried = asked === null ? null : await tryKey(credentialOf(deps, key), asked.repository);
    if (asked === null || tried === null || !(asked.sure || tried.ok)) {
      throw conflict(
        "studio_key_repository_needed",
        `${gitHostLabel(key.host)} says nothing of a token by itself: name a repository to try it on.`,
      );
    }
    const { refused, ...found } = tried;
    if (found.ok || refused) {
      remember({ valid: found.ok, login: null, expiresAt: key.expiresAt });
    }
    return { ...found, expiresAt: key.expiresAt };
  }
  let answer: Response;
  try {
    answer = await fetch(`${GITHUB_API}/user`, {
      headers: githubHeaders(token),
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch {
    return failed("GitHub could not be reached from the server.");
  }
  if (answer.status === 401) {
    remember({ valid: false, login: null, expiresAt: null });
    return failed("GitHub refused this token: it is wrong, revoked or expired.");
  }
  if (!answer.ok) {
    return failed(`GitHub answered ${answer.status}.`);
  }
  const body = (await answer.json().catch(() => ({}))) as { login?: unknown };
  const login = typeof body.login === "string" ? body.login : null;
  const expiresAt = parseTokenExpiry(answer.headers.get(TOKEN_EXPIRY_HEADER));
  const repositories = await privateRepositories(token, key.owner, login);
  remember({ valid: true, login, expiresAt });
  return { ok: true, login, expiresAt, repositories, message: null, repository: null, write: null };
}
