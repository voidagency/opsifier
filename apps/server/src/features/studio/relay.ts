import {
  cloneUrlOf,
  gitHostLabel,
  repositoryLabel,
  type StudioAgent,
  type StudioRepository,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { AppError } from "../../core/errors";
import { findServiceById } from "../services/repo";
import { callAgent } from "./agent";
import { GIT_RELAY_PREFIX, gitTokenMatches } from "./agents";
import { basicAuthorization, type GitCredential, isOnGithub, usernameFor } from "./git-hosts";
import { GITHUB_SECRET } from "./git-scripts";
import { keyFor, nameOfKeyFor } from "./github-keys";
import { type OpenedPush, openPush, type PushProblem, refusalReport } from "./push-guard";
import * as repo from "./repo";
import { readStudioSettings } from "./settings";
import { refreshStudioSite } from "./site";

/**
 * The git of each project's own agent server goes through the panel. Its remote reads as
 * `<panel>/api/v1/studio/git/<project>.git`, and it signs in with a token that opens that address and
 * nothing else. The panel passes each request of git's smart HTTP protocol to the project's repository
 * with the Studio's key for it, or, for GitHub, with the token kept in the model agent server's secrets:
 * the agent never holds either, and cannot reach any other repository with what it has. A project that
 * works on a branch of its own moves no other: the panel reads what each push asks for before it passes
 * it on. The same token asks for one thing more: for the project's changes to show on the site it is on.
 */

const ACTIONS = new Set(["info/refs", "git-upload-pack", "git-receive-pack"]);
const SERVICES = new Set(["git-upload-pack", "git-receive-pack"]);
const RELAY_PATH = /^([A-Za-z0-9_-]{1,64})(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;
const REFRESH_PATH = /^([A-Za-z0-9_-]{1,64})\.git\/refresh$/;
/** What goes to GitHub of the request, and comes back of its answer. */
const REQUEST_HEADERS = ["content-type", "content-encoding", "accept", "git-protocol", "user-agent"];
const ANSWER_HEADERS = ["content-type", "cache-control", "expires", "pragma"];
const TOKEN_TTL_MS = 5 * 60_000;

/** The relay's own routes, which check their own credential and stream their own bodies. */
export const isRelayPath = (path: string): boolean => path.startsWith(`${GIT_RELAY_PREFIX}/`);

const plain = (status: number, text: string, headers: Record<string, string> = {}): Response =>
  new Response(`${text}\n`, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });

const askForCredentials = (): Response =>
  plain(401, "Sign in with the project's own token.", {
    "WWW-Authenticate": 'Basic realm="Opsifier Studio"',
  });

/** The password of `Authorization: Basic`, the only part git's credential helper gives that matters. */
export function basicPassword(header: string | undefined): string | null {
  const encoded = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header ?? "")?.[1];
  if (encoded === undefined) {
    return null;
  }
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  return colon === -1 ? null : decoded.slice(colon + 1);
}

/** Repositories whose Studio key GitHub refused lately: their git goes with the agent server's token. */
const keyRefusedUntil = new Map<string, number>();
const KEY_REFUSED_MS = 10 * 60 * 1000;

const tokens = new Map<string, { value: string; until: number }>();

/** For tests: the next request reads the token again. */
export function forgetGithubToken(): void {
  tokens.clear();
  keyRefusedUntil.clear();
}

/**
 * The GitHub token in the model agent server's secrets, read in its container. A token read is kept a
 * few minutes; a failed read is not, so that an agent server restarting is asked again at once.
 */
async function githubToken(deps: AppDeps, model: StudioAgent): Promise<string | null> {
  const key = `${model.project}/${model.service}`;
  const kept = tokens.get(key);
  if (kept !== undefined && kept.until > deps.now()) {
    return kept.value;
  }
  const { replies } = await callAgent(deps, model, [
    { method: "GET", path: `/api/settings/secrets/${GITHUB_SECRET}` },
  ]);
  const reply = replies[0];
  if (reply === undefined || reply.status === 0 || reply.status >= 500) {
    throw new Error("The agent server could not be asked for its GitHub token.");
  }
  let value: string | null = null;
  if (reply.status === 200) {
    const text = reply.text.trim();
    try {
      value = text.startsWith('"') ? (JSON.parse(text) as string) : text;
    } catch {
      value = null;
    }
  }
  if (value === null || value === "") {
    return null;
  }
  tokens.set(key, { value, until: deps.now() + TOKEN_TTL_MS });
  return value;
}

/** Who lets the Studio in, when a repository's host does not. */
function refusedMessage(deps: AppDeps, repository: StudioRepository): string {
  const label = repositoryLabel(repository);
  const host = gitHostLabel(repository.host);
  const key = nameOfKeyFor(deps, repository);
  if (isOnGithub(repository)) {
    const owner = repository.path.split("/", 1)[0];
    return key === null
      ? `GitHub refused the Studio's token for ${label}: add a GitHub key for ${owner} in the Studio's settings, with access to this repository.`
      : `GitHub refused the Studio's tokens for ${label}: on GitHub, give the Studio's key for ${owner} access to this repository.`;
  }
  return key === null
    ? `${host} does not let just anybody do this on ${label}: add a key for it in the Studio's settings, that reads and writes this repository.`
    : `${host} refused ${key} for ${label}: give it a token that reads and writes this repository.`;
}

const PUSH_PROBLEMS: Record<Exclude<PushProblem, "branch">, string> = {
  unreadable: "This is not a push the Studio can read.",
  signed: "The Studio passes on no signed push: push without --signed.",
  options: "The Studio passes on no push option: push without -o.",
  deletion: "The Studio deletes no branch: this project's changes stay on it.",
};

/** What git says next to each branch, when it is not the whole sentence. */
const PUSH_REASONS: Partial<Record<PushProblem, (branch: string) => string>> = {
  branch: (branch) => `the Studio pushes to ${branch} only`,
  deletion: () => "the Studio deletes no branch",
};

/** Says no to a push in git's own words, once all of it has come: git listens only then. */
async function refusePush(push: OpenedPush, problem: PushProblem, branch: string): Promise<Response> {
  await push.drop();
  const said =
    problem === "branch"
      ? `The Studio sends this project's changes to the branch ${branch} only: commit there, then push that branch.`
      : PUSH_PROBLEMS[problem];
  const report =
    push.head === null ? null : refusalReport(push.head, PUSH_REASONS[problem]?.(branch) ?? said, said);
  return report === null
    ? plain(403, said)
    : new Response(new Uint8Array(report), {
        status: 200,
        headers: {
          "Content-Type": "application/x-git-receive-pack-result",
          "Cache-Control": "no-cache",
        },
      });
}

/** The project whose agent asks, by the token it was given. An unknown one answers as a wrong token does. */
function appThatAsks(deps: AppDeps, request: Request, id: string): repo.StudioAppRow | null {
  const app = repo.findApp(deps.db, id);
  const token = basicPassword(request.headers.get("authorization") ?? undefined);
  return app !== undefined && token !== null && gitTokenMatches(token, app.gitTokenHash) ? app : null;
}

/** For the agent of a project that shows a site: its changes shown there, and what was printed, in words it reads. */
async function refreshForAgent(deps: AppDeps, request: Request, id: string): Promise<Response> {
  if (request.method !== "POST") {
    return plain(405, "Not allowed.");
  }
  const app = appThatAsks(deps, request, id);
  const preview = app === null ? undefined : findServiceById(deps.db, app.serviceId);
  if (preview === undefined) {
    return askForCredentials();
  }
  if (!readStudioSettings(deps).enabled) {
    return plain(200, "The Studio is turned off.");
  }
  try {
    const target = { projectName: preview.projectName, serviceName: preview.name };
    const { ok, code, output } = await refreshStudioSite(deps, target, undefined);
    const said = ok
      ? "Done: look at the page."
      : code === null
        ? "It did not end as it should."
        : `It failed, with the exit code ${code}.`;
    return plain(200, output === "" ? said : `${output}\n\n${said}`);
  } catch (error) {
    if (error instanceof AppError) {
      return plain(200, error.message);
    }
    throw error;
  }
}

/**
 * One request of git's smart HTTP protocol from a project's agent server, passed to its repository with
 * the token added, and the answer passed back as it comes. Anything else is refused.
 */
export async function relayGit(deps: AppDeps, request: Request, path: string): Promise<Response> {
  const asked = path.slice(GIT_RELAY_PREFIX.length + 1);
  const refreshes = REFRESH_PATH.exec(asked)?.[1];
  if (refreshes !== undefined) {
    return refreshForAgent(deps, request, refreshes);
  }
  const match = RELAY_PATH.exec(asked);
  const appId = match?.[1];
  const action = match?.[2];
  if (appId === undefined || action === undefined || !ACTIONS.has(action)) {
    return plain(404, "Not found.");
  }
  const url = new URL(request.url);
  const service = action === "info/refs" ? url.searchParams.get("service") : action;
  if (service === null || !SERVICES.has(service)) {
    return plain(403, "Only git's smart HTTP protocol goes through the Studio.");
  }
  if (request.method !== (action === "info/refs" ? "GET" : "POST")) {
    return plain(405, "Not allowed.");
  }

  const app = appThatAsks(deps, request, appId);
  if (app === null || app.repository === null) {
    return askForCredentials();
  }
  const settings = readStudioSettings(deps);
  if (!settings.enabled || settings.agent === null) {
    return plain(503, "The Studio is turned off.");
  }
  const repository = { host: app.gitHost, path: app.repository };
  const label = repositoryLabel(repository);
  const host = gitHostLabel(repository.host);
  const branch = app.pushesTo;
  const push = action === "git-receive-pack" && branch !== null ? await openPush(request.body, branch) : null;
  if (push !== null && push.problem !== null && branch !== null) {
    return refusePush(push, push.problem, branch);
  }

  // The Studio's key for the repository first, unless GitHub refused it lately; for a repository on
  // GitHub, the agent server's own token otherwise, or when GitHub refuses the key.
  const known = label.toLowerCase();
  let key = keyFor(deps, repository);
  if (key !== null && (keyRefusedUntil.get(known) ?? 0) > deps.now()) {
    key = null;
  }
  const modelToken = async (): Promise<GitCredential | null> => {
    if (!isOnGithub(repository)) {
      return null;
    }
    try {
      const kept = await githubToken(deps, settings.agent as StudioAgent);
      return kept === null ? null : { username: usernameFor(repository.host, null), token: kept };
    } catch {
      return null;
    }
  };
  const first = key ?? (await modelToken());
  if (first === null && isOnGithub(repository)) {
    return plain(
      502,
      `The Studio has no GitHub key for ${repository.path.split("/", 1)[0]}, and its agent server no ${GITHUB_SECRET} secret it can give.`,
    );
  }

  const upstream = new URL(`${cloneUrlOf(repository)}/${action}`);
  if (action === "info/refs") {
    upstream.searchParams.set("service", service);
  }
  const headers = new Headers();
  for (const name of REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  // Without a key, a repository open to all can still be read: its host asks for one when it is not.
  const ask = async (credential: GitCredential | null): Promise<Response | null> => {
    const sent = new Headers(headers);
    if (credential !== null) {
      sent.set("authorization", basicAuthorization(credential));
    }
    try {
      return await fetch(upstream, {
        method: request.method,
        headers: sent,
        body: request.method === "POST" ? (push?.body ?? request.body) : undefined,
        redirect: "manual",
        // A push streams on as it is sent, never held whole in memory.
        duplex: "half",
      } as RequestInit);
    } catch {
      return null;
    }
  };
  const refusedBy = (answer: Response) =>
    answer.status === 401 || answer.status === 403 || answer.status === 404;

  let answer = await ask(first);
  // A key narrower than the agent server's token must not cut the owner's other repositories off.
  // Only the first request of an exchange is tried again: it sends nothing, so it can be.
  if (answer !== null && key !== null && action === "info/refs" && refusedBy(answer)) {
    const fallback = await modelToken();
    if (fallback !== null && fallback.token !== key.token) {
      await answer.body?.cancel();
      keyRefusedUntil.set(known, deps.now() + KEY_REFUSED_MS);
      answer = await ask(fallback);
    }
  }
  if (answer === null) {
    return plain(502, `${host} could not be reached.`);
  }
  if (refusedBy(answer)) {
    // The host refused the token for this repository. A 401 would have git ask for a password again.
    await answer.body?.cancel();
    return plain(403, refusedMessage(deps, repository));
  }
  if (answer.status >= 300 && answer.status < 400) {
    // Never followed: what the panel signs in with goes to the repository it was given for.
    await answer.body?.cancel();
    return plain(
      502,
      `${host} says ${label} is somewhere else now: take the project out of the Studio, then add it again with the repository's new address.`,
    );
  }
  // Git asks an empty question before a large push, to know whether it may: nothing is pushed by it.
  if (action === "git-receive-pack" && answer.ok && push?.head?.commands.length !== 0) {
    const preview = findServiceById(deps.db, app.serviceId);
    deps.actions.record({
      type: "studio.push",
      title: `Push from the Studio to ${label}${branch === null ? "" : `, on ${branch}`}`,
      ...(preview === undefined ? {} : { projectName: preview.projectName, serviceName: preview.name }),
    });
  }
  const passed = new Headers();
  for (const name of ANSWER_HEADERS) {
    const value = answer.headers.get(name);
    if (value !== null) {
      passed.set(name, value);
    }
  }
  return new Response(answer.body, { status: answer.status, headers: passed });
}
