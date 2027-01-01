import { GITHUB_HOST, gitHostLabel } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { GithubError } from "../github/client";
import { getGithubStatus, getGithubToken, noteTokenEnd, tokenCheckedAt } from "../github/service";
import { githubOf } from "../images/github";
import { checkGithubKey, checksOfGithubKeys, endsOfGithubKeys } from "../studio/github-keys";
import type { AlertBook } from "./book";
import type { Tell } from "./disks";
import { duration, type Item, tellTogether } from "./telling";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** How long before its end a token is told of, or in the last quarter of a life that is shorter, then once more. */
const SOON_MS = 14 * DAY_MS;
const LAST_MS = 3 * DAY_MS;
/** How long GitHub's answer is good for: a token's end never changes, but somebody can revoke it meanwhile. */
const GOOD_FOR_MS = DAY_MS;
/** Between two tries at a question GitHub has not answered, or answered with a refusal. */
const ASK_AGAIN_MS = HOUR_MS;
/** A refusal can be GitHub's own fault: it is told once GitHub refused again, this long after the first time. */
const REFUSED_FOR_MS = ASK_AGAIN_MS / 2;

const GITHUB = gitHostLabel(GITHUB_HOST);

interface HeldToken {
  id: string;
  /** What the message calls it. */
  name: string;
  /** Who gave it, and ends it: GitHub, or another Git host. */
  host: string;
  savedAt: string;
  /** Null for one without an end, or that GitHub refuses. */
  expiresAt: string | null;
  refused: boolean;
  /** When GitHub last answered about it. */
  checkedAt: string | null;
  /** What it is for, and how another takes its place. */
  body: string;
  /** Where another takes its place. */
  place: string;
}

function heldTokens(deps: AppDeps): HeldToken[] {
  const { login, method, updatedAt, expiresAt, refused } = getGithubStatus(deps);
  const own =
    updatedAt === null
      ? []
      : [
          {
            id: "panel",
            name: "The panel's GitHub token",
            host: GITHUB,
            savedAt: updatedAt,
            expiresAt,
            refused,
            checkedAt: tokenCheckedAt(deps),
            body: `It is ${login}'s, and private repositories are read with it: without one, nothing is built or deployed from them. ${
              method === "oauth"
                ? "Connect GitHub again under Settings, GitHub."
                : "Make another on GitHub, then save it under Settings, GitHub."
            }`,
            place: "Settings, GitHub",
          },
        ];
  const keys = endsOfGithubKeys(deps).map(({ id, scope, name, host, ...key }) => ({
    ...key,
    id: `studio/${id}`,
    name: name.replace(/^the/, "The"),
    host,
    body: `The Studio's agents reach ${host === GITHUB ? "the private repositories of " : ""}${scope} with it. Make another token on ${host}, then give it to this key under Settings, Studio.`,
    place: "Settings, Studio",
  }));
  return [...own, ...keys];
}

async function learnPanelTokenEnd(deps: AppDeps): Promise<void> {
  const token = getGithubToken(deps);
  if (token === null) {
    return;
  }
  try {
    const { expiresAt } = await githubOf(deps).signIn(token);
    noteTokenEnd(deps, token, { expiresAt });
  } catch (error) {
    if (!(error instanceof GithubError) || error.status !== 401) {
      throw error;
    }
    noteTokenEnd(deps, token, { refused: true });
  }
}

interface Question {
  /** Which token it is about: another that takes its place is a question of its own. */
  id: string;
  /** When GitHub last answered it. */
  checkedAt: string | null;
  refused: boolean;
  ask: () => Promise<unknown>;
}

function questionsFor(deps: AppDeps): Question[] {
  const { updatedAt, refused } = getGithubStatus(deps);
  return [
    ...(updatedAt === null
      ? []
      : [
          {
            id: `panel/${updatedAt}`,
            checkedAt: tokenCheckedAt(deps),
            refused,
            ask: () => learnPanelTokenEnd(deps),
          },
        ]),
    ...checksOfGithubKeys(deps).map(({ id, savedAt, ...last }) => ({
      ...last,
      id: `studio/${id}/${savedAt}`,
      ask: () => checkGithubKey(deps, id),
    })),
  ];
}

const askedAt = new WeakMap<AppDeps, Map<string, number>>();

/**
 * Has GitHub asked about each token once a day, and at once about one that nobody asked about yet: one that an
 * earlier version saved, a new key of the Studio. The first question of a day is asked about all of them, so that
 * one token that several places hold makes one message.
 */
function learnEnds(deps: AppDeps): void {
  const now = deps.now();
  const asked = askedAt.get(deps) ?? new Map<string, number>();
  askedAt.set(deps, asked);
  // A clock that was ahead, then set right, leaves dates to come.
  const since = (at: number | undefined) =>
    at === undefined || at > now ? Number.POSITIVE_INFINITY : now - at;
  const questions = questionsFor(deps)
    .map(({ checkedAt, ...question }) => ({
      ...question,
      answered: since(checkedAt === null ? undefined : Date.parse(checkedAt)),
      tried: since(asked.get(question.id)),
    }))
    .filter(({ answered, tried }) => Math.min(answered, tried) >= ASK_AGAIN_MS);
  const isNewDay = questions.some(
    ({ refused, answered, tried }) => !refused && Math.min(answered, tried) >= GOOD_FOR_MS,
  );
  const due = questions.filter(({ refused, answered }) => isNewDay || refused || answered >= GOOD_FOR_MS);
  for (const { id } of due) {
    asked.set(id, now);
  }
  void (async () => {
    for (const { ask } of due) {
      await ask().catch((error: unknown) => {
        deps.logger.debug({ err: error }, "GitHub could not be asked when a token ends");
      });
    }
  })();
}

/** How near its end a token is. Null for as long as that is nobody's concern. */
function stageOf(
  { savedAt, expiresAt, refused }: HeldToken,
  now: number,
): "soon" | "last-days" | "ended" | null {
  if (refused) {
    return "ended";
  }
  if (expiresAt === null) {
    return null;
  }
  const end = Date.parse(expiresAt);
  const left = end - now;
  if (left > Math.min(SOON_MS, (end - Date.parse(savedAt)) / 4)) {
    return null;
  }
  return left <= 0 ? "ended" : left <= LAST_MS ? "last-days" : "soon";
}

const isRefusedAgain = ({ checkedAt }: HeldToken, since: number) =>
  checkedAt !== null && Date.parse(checkedAt) - since >= REFUSED_FOR_MS;

function describeToken({ name, host, expiresAt, refused, body }: HeldToken, now: number) {
  if (refused || expiresAt === null) {
    return {
      title: `${name} is refused`,
      body: `${host} refuses it: it is wrong, was revoked, or has ended.\n${body}`,
    };
  }
  const left = Date.parse(expiresAt) - now;
  return { title: `${name} ${left <= 0 ? "has ended" : `ends in ${duration(left)}`}`, body };
}

/**
 * Tells of the Git tokens the panel holds before their host ends them: builds, deployments and the Studio stop with
 * them. Those of one day, or one that several keys hold, go in one message.
 */
export function watchTokens(deps: AppDeps, book: AlertBook, tell: Tell): void {
  learnEnds(deps);
  const now = deps.now();
  const hosts = new Set<string>();
  const items = heldTokens(deps).flatMap((token): Item[] => {
    const stage = stageOf(token, now);
    if (stage === null) {
      return [];
    }
    const about = `main/token/${token.id}/${token.savedAt}`;
    // One that has ended is refused too, once somebody asks GitHub again: that is no news.
    const id = `${about}/${stage}`;
    const isNews = book.wrong(id, 0);
    if (token.refused) {
      // GitHub may take it again: what was said of its end is not to be said twice.
      book.keep(`${about}/soon`);
      book.keep(`${about}/last-days`);
    }
    if (!isNews || (token.refused && !isRefusedAgain(token, book.since(id)))) {
      return [];
    }
    const { title, body } = describeToken(token, now);
    hosts.add(token.host);
    return [{ id, since: book.since(id), line: `${title}: ${token.place}`, title, body }];
  });
  tellTogether(
    tell,
    "token",
    "certificateExpiring",
    items,
    (count) => `${hosts.size === 1 ? [...hosts][0] : "Git"} tokens to replace in ${count} places`,
  );
  for (const { id } of items) {
    book.told(id);
  }
}
