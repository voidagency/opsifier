import {
  cloneUrlOf,
  GITHUB_HOST,
  parseRepositoryAddress,
  type StudioRepository,
  tokenUsernameFor,
} from "@opsifier/contract";

/** What the Studio signs in to a Git host with. */
export interface GitCredential {
  username: string;
  token: string;
}

const TIMEOUT_MS = 10_000;
/** Some servers speak git's smart protocol to who says it speaks it. */
const USER_AGENT = "git/opsifier";
/** A host sends the address of a repository on to the one it goes by: once, twice at most. */
const MAX_MOVES = 2;

export type GitService = "git-upload-pack" | "git-receive-pack";

/** The user name that goes with a token: the one given with it, or the one its host is known to expect. */
export const usernameFor = (host: string, given: string | null): string =>
  given ?? (tokenUsernameFor(`https://${host}/`) || "git");

export const basicAuthorization = ({ username, token }: GitCredential): string =>
  `Basic ${Buffer.from(`${username}:${token}`, "utf8").toString("base64")}`;

export const isOnGithub = ({ host }: Pick<StudioRepository, "host">): boolean => host === GITHUB_HOST;

/** What a host answered to somebody who asks for a repository, without a word of it kept. */
export type RepositoryAnswer =
  | { kind: "open" }
  /** It takes no such credential: wrong, revoked or ended, or none where one is asked for. */
  | { kind: "refused" }
  /** It knows the credential, which does not open this repository, or has no such repository. */
  | { kind: "closed" }
  | { kind: "moved"; to: StudioRepository | null }
  | { kind: "unreachable"; why: string }
  | { kind: "unexpected"; status: number };

/** Where a host says a repository is, when it is still there: nothing is sent to another one. */
function movedTo({ host }: StudioRepository, from: URL, location: string | null): StudioRepository | null {
  if (location === null || !URL.canParse(location, from.href)) {
    return null;
  }
  const to = new URL(location, from);
  const path = /^(.+)\/info\/refs$/.exec(to.pathname)?.[1];
  if (to.protocol !== "https:" || to.host !== host || path === undefined) {
    return null;
  }
  const repository = parseRepositoryAddress(`https://${host}${path}`);
  return "problem" in repository ? null : repository;
}

const whyUnreachable = (error: unknown): string => {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return cause instanceof Error ? cause.message.slice(0, 200) : "";
};

/**
 * Asks a repository for its branches, as the start of a pull does, or of a push: the host says whether this
 * credential may, and nothing is read or written there.
 */
export async function askRepository(
  repository: StudioRepository,
  service: GitService,
  credential: GitCredential | null,
): Promise<RepositoryAnswer> {
  const address = new URL(`${cloneUrlOf(repository)}/info/refs`);
  address.searchParams.set("service", service);
  let answer: Response;
  try {
    answer = await fetch(address, {
      headers: {
        "user-agent": USER_AGENT,
        ...(credential === null ? {} : { authorization: basicAuthorization(credential) }),
      },
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return { kind: "unreachable", why: whyUnreachable(error) };
  }
  await answer.body?.cancel().catch(() => undefined);
  if (answer.status === 401) {
    return { kind: "refused" };
  }
  if (answer.status === 403 || answer.status === 404) {
    return { kind: "closed" };
  }
  if (answer.status >= 300 && answer.status < 400) {
    return { kind: "moved", to: movedTo(repository, address, answer.headers.get("location")) };
  }
  // A page that says to sign in, or a site that is no Git server, answers 200 as well.
  return answer.ok && (answer.headers.get("content-type") ?? "").startsWith("application/x-git-")
    ? { kind: "open" }
    : { kind: "unexpected", status: answer.status };
}

/** A repository by the address its host gives it, and what it answers there. */
export async function findRepository(
  repository: StudioRepository,
  credential: GitCredential | null,
): Promise<{ repository: StudioRepository; answer: RepositoryAnswer }> {
  let at = repository;
  let answer = await askRepository(at, "git-upload-pack", credential);
  for (let move = 0; move < MAX_MOVES && answer.kind === "moved" && answer.to !== null; move += 1) {
    at = answer.to;
    answer = await askRepository(at, "git-upload-pack", credential);
  }
  return { repository: at, answer };
}
