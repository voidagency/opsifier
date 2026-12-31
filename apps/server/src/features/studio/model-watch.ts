import type { StudioModel } from "@opsifier/contract";
import { agentStopOf, eventTime } from "@opsifier/contract/studio-conversation";
import type { AppDeps } from "../../core/context";
import type { AlertBook } from "../alerts/book";
import type { Tell } from "../alerts/disks";
import { listAlerts } from "../alerts/repo";
import { watchOne } from "../alerts/telling";
import type { StudioTurn } from "./service";
import { readStudioSettings } from "./settings";

/**
 * Tells of a model of the Studio that no longer answers. The panel asks the models nothing by itself: that would
 * cost money at a provider. How the agents' turns end says the same, see `turns.ts`.
 */

const MINUTE_MS = 60_000;

/** A stop found long after it happened, such as by a panel that was away meanwhile, is old news. */
const JUST_NOW_MS = 15 * MINUTE_MS;
/** Time enough to try again for whoever it stopped: a model that was only starting answers by then. */
const LASTS_MS = 10 * MINUTE_MS;
/** One that nobody asks anything any more is forgotten without a word. */
const FORGOTTEN_MS = 7 * 24 * 60 * MINUTE_MS;

const PREFIX = "studio/model/";

/** What the model is and what it is saved as: one name can stand for another model since. */
interface Saved {
  profile: string;
  name: string;
  host: string | null;
}

interface Seen extends Saved {
  /** Whose conversation it stopped. Null when the panel started again since. */
  projectName: string | null;
  /** When it last stopped a conversation, and when it last answered one. Zero for never. */
  stoppedAt: number;
  answeredAt: number;
  /** When it last kept each conversation waiting until the agent gave up. */
  keptWaiting: Map<string, number>;
}

const idOf = ({ host, name, profile }: Saved): string =>
  PREFIX + [host ?? "", name, profile].map(encodeURIComponent).join("/");

function readId(id: string): Saved {
  const [host = "", name = "", profile = ""] = id.slice(PREFIX.length).split("/").map(decodeURIComponent);
  return { host: host || null, name, profile };
}

/** The same, unless it is not one of the saved models: an administrator has nothing to look at then. */
const asSaved = ({ host, name, profile }: StudioModel): Saved | null =>
  profile === null ? null : { host, name, profile };

const isSilent = ({ stoppedAt, answeredAt }: Seen): boolean => stoppedAt > answeredAt;

interface Watched {
  /** What the turns showed of each model. */
  models: Map<string, Seen>;
  /** Whether the turns were looked at since the panel started: one may have had its answer meanwhile. */
  upToDate: boolean;
}

const watched = new WeakMap<AppDeps["db"], Watched>();

/** What is known of the models: at first, those that were not answering before the panel started. */
function watchedOf(deps: Pick<AppDeps, "db">): Watched {
  let known = watched.get(deps.db);
  if (known === undefined) {
    const silent = listAlerts(deps.db).filter(({ id }) => id.startsWith(PREFIX));
    known = {
      models: new Map(
        silent.map(({ id, since }) => [
          id,
          {
            ...readId(id),
            projectName: null,
            stoppedAt: since.getTime(),
            answeredAt: 0,
            keptWaiting: new Map(),
          },
        ]),
      ),
      upToDate: false,
    };
    watched.set(deps.db, known);
  }
  return known;
}

/** What a turn of an agent says of the model it works with. */
export function noteTurn(
  deps: Pick<AppDeps, "db" | "now">,
  { conversation, projectName, events, model }: Omit<StudioTurn, "working">,
): void {
  const saved = model === null ? null : asSaved(model);
  if (saved === null) {
    return;
  }
  const id = idOf(saved);
  const { models } = watchedOf(deps);
  const known = models.get(id) ?? {
    ...saved,
    projectName: null,
    stoppedAt: 0,
    answeredAt: 0,
    keptWaiting: new Map(),
  };
  const wasSilent = isSilent(known);
  for (const event of events) {
    const at = eventTime(event.timestamp) || 0;
    if (event.kind !== "error") {
      // Each step the agent takes is an answer of its model.
      known.answeredAt = Math.max(known.answeredAt, at);
      continue;
    }
    const why = agentStopOf(event.text);
    if (why === "timeout") {
      known.keptWaiting.set(conversation, at);
    }
    // One long conversation can be too much for a model that answers the others. Two of them are not by chance.
    const stopped = why === "model" || (why === "timeout" && waitingSince(known) > 1);
    if (stopped && at > known.stoppedAt && (wasSilent || deps.now() - at < JUST_NOW_MS)) {
      known.stoppedAt = at;
      known.projectName = projectName;
    }
  }
  if (known.answeredAt > 0 || known.stoppedAt > 0 || known.keptWaiting.size > 0) {
    models.set(id, known);
  }
}

/** How many conversations it kept waiting in vain since its last answer. */
const waitingSince = ({ keptWaiting, answeredAt }: Seen): number =>
  [...keptWaiting.values()].filter((at) => at > answeredAt).length;

/** Whether one of them is held not to answer. */
export const isAnyModelSilent = (deps: Pick<AppDeps, "db">): boolean =>
  [...watchedOf(deps).models.values()].some(isSilent);

/** Forgets those that are not saved any more, or not as they were, such as one whose address was put right. */
export function keepSavedModels(deps: Pick<AppDeps, "db">, saved: readonly StudioModel[]): void {
  const ids = new Set(saved.map(asSaved).flatMap((one) => (one === null ? [] : [idOf(one)])));
  const { models } = watchedOf(deps);
  for (const id of [...models.keys()].filter((one) => !ids.has(one))) {
    models.delete(id);
  }
}

/** The turns were all looked at: what is known of the models holds. */
export function noteTurnsRead(deps: Pick<AppDeps, "db">): void {
  watchedOf(deps).upToDate = true;
}

/** Once for each model that stopped somebody and answered nobody since, and once when it answers again. */
export function watchModels(deps: AppDeps, book: AlertBook, tell: Tell): void {
  if (!readStudioSettings(deps).enabled) {
    watched.delete(deps.db);
    return;
  }
  const { models, upToDate } = watchedOf(deps);
  if (!upToDate) {
    book.keepAll(PREFIX);
    return;
  }
  for (const [id, seen] of models) {
    const { host, name, profile, projectName, stoppedAt, answeredAt } = seen;
    const ok = !isSilent(seen);
    if (!ok && deps.now() - stoppedAt >= FORGOTTEN_MS) {
      models.delete(id);
      continue;
    }
    const whose = projectName === null ? "" : ` of ${projectName}`;
    const where = host === null ? "" : `, at ${host}`;
    watchOne(book, tell, {
      id,
      ok,
      // An answer meanwhile starts the count again.
      lastsMs: LASTS_MS + Math.max(0, answeredAt - book.since(id)),
      name: "serviceDown",
      wrong: {
        title: `The Studio's model ${name} does not answer`,
        body: [
          `It stopped a conversation${whose}, and has answered nobody since. It is saved as ${profile}${where}.`,
          "Conversations can go on with another model. Look at this one in the panel, under Settings, Studio.",
        ].join("\n"),
      },
      back: `The Studio's model ${name} answers again`,
    });
  }
}
