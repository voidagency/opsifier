import type { AppDeps } from "../../core/context";
import { isAnyModelSilent, keepSavedModels, noteTurn, noteTurnsRead } from "./model-watch";
import { conversationsSince } from "./repo";
import { getSavedModels, readLastTurn } from "./service";
import { readStudioSettings } from "./settings";

/**
 * Follows every message sent to an agent to the end of the agent's turn, for what that says of its model. Not left
 * to whoever reads the conversation: a person often sends a message and puts their phone away.
 */

const MINUTE_MS = 60_000;
/** A message that has only just gone may not have set the agent to work yet. */
const SETTLES_MS = 20_000;
/** A turn that lasts longer is not followed to its end. */
const FOLLOWED_MS = 24 * 60 * MINUTE_MS;
/** For how long an agent server that cannot be read is asked again. */
const TRIED_MS = 15 * MINUTE_MS;

interface Followed {
  /** When the last message was sent whose turn is over. Zero for none. */
  over: number;
  /** Since when its agent server cannot be read. Null while it can. */
  unreadSince: number | null;
}

/** By database, how far each conversation was followed. */
const followed = new WeakMap<AppDeps["db"], Map<string, Followed>>();

/** One look at every turn that was not over the last time, one after the other. */
export async function lookAtTurns(deps: AppDeps): Promise<void> {
  if (!readStudioSettings(deps).enabled) {
    return;
  }
  const sent = conversationsSince(deps.db, new Date(deps.now() - FOLLOWED_MS));
  const known = followed.get(deps.db);
  // Those of another day are forgotten.
  const conversations = new Map(
    sent.map(({ id }): [string, Followed] => [id, known?.get(id) ?? { over: 0, unreadSince: null }]),
  );
  followed.set(deps.db, conversations);
  for (const { id, updatedAt, ...target } of sent) {
    const sentAt = updatedAt.getTime();
    const one = conversations.get(id);
    if (one === undefined || one.over === sentAt || deps.now() - sentAt < SETTLES_MS) {
      continue;
    }
    try {
      const turn = await readLastTurn(deps, target, id);
      noteTurn(deps, turn);
      one.unreadSince = null;
      if (!turn.working) {
        one.over = sentAt;
      }
    } catch (error) {
      deps.logger.debug({ err: error, conversation: id }, "Could not see how a turn of a Studio agent goes");
      one.unreadSince ??= deps.now();
      if (deps.now() - one.unreadSince >= TRIED_MS) {
        one.over = sentAt;
        one.unreadSince = null;
      }
    }
  }
  await forgetModelsPutRight(deps);
  noteTurnsRead(deps);
}

/**
 * One that does not answer may not be a model of the Studio any more, or be saved at another address by now. One that
 * new conversations can't take, since the agent they start with has its own, still reads the earlier ones.
 */
async function forgetModelsPutRight(deps: AppDeps): Promise<void> {
  if (!isAnyModelSilent(deps)) {
    return;
  }
  try {
    keepSavedModels(deps, await getSavedModels(deps));
  } catch (error) {
    deps.logger.debug({ err: error }, "Could not see which models the Studio has");
  }
}

/** Looks once a minute. Returns what stops it. */
export function startFollowingTurns(deps: AppDeps): () => void {
  let looking = false;
  const timer = setInterval(() => {
    // A look that takes longer than a minute, at an agent server slow to answer, is waited for.
    if (looking) {
      return;
    }
    looking = true;
    lookAtTurns(deps)
      .catch((error: unknown) => {
        deps.logger.warn({ err: error }, "Could not see how the turns of the Studio's agents go");
      })
      .finally(() => {
        looking = false;
      });
  }, MINUTE_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
