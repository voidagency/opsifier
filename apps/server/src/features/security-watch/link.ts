import { currentSource, runAs } from "../../core/actions/source";
import type { ApiApp, AppDeps } from "../../core/context";
import { notFound } from "../../core/errors";
import { findNodeService, listNodeServices } from "../nodes/directory";
import { readBody } from "../nodes/engine";
import { nodesOf } from "../nodes/manager";
import { listNodeRows, type NodeRow } from "../nodes/repo";
import { askNode, panelOnly, streamWork, type WorkContext } from "../nodes/work";
import { findService } from "../services/repo";
import type { ServiceTarget } from "../services/service";
import { memoryRefusal } from "./capacity";
import { announceEndedExceptions, tellChange } from "./events";
import { exceptionKey } from "./keys";
import { lookAt, plannedTargets } from "./look";
import { NODE_NEWS_KEPT_MS, noteNews } from "./news";
import {
  deleteNews,
  deleteNewsBefore,
  exceptionsInForce,
  listNews,
  type NewsRow,
  pruneWatch,
  readHeard,
  readWatchedNodes,
  readWatchSettings,
  saveHeard,
} from "./repo";
import {
  EXCEPTED_PATH,
  exceptedSaid,
  LOOK_PATH,
  type LookedAt,
  type LookOrder,
  lookedAt,
  lookOrder,
  NEWS_PATH,
  type NewsAsked,
  type NodeNews,
  newsAsked,
  newsTold,
  ROOM_PATH,
  roomSaid,
  WATCH_PREFIX,
} from "./wire";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** How long the panel waits for a word on how a node stands. */
const ASK_TIMEOUT_MS = 10_000;
/** What a node tells at once, in vulnerabilities. The rest is for the next time it is asked. */
const TOLD_AT_ONCE = 5000;
const MAX_NEWS_BYTES = 16 * 1024 * 1024;
/** What waits here to be told of one node, in vulnerabilities. It is heard again once people know. */
const WAITING_AT_MOST = 20_000;
/**
 * More than all the steps of a scan may take, each of which ends by itself on a server that is well. One that
 * goes past it is let go of, and no survey waits for that server again for a while: the others have their turn.
 */
export const lookLimits = { lookMs: 90 * MINUTE_MS, restMs: 12 * 60 * MINUTE_MS };

// On a node

/** Looks at one service of this server for its panel, which has the survey and its log. */
async function lookHere(
  deps: AppDeps,
  { project, service, by }: LookOrder,
  ctx: WorkContext,
): Promise<LookedAt> {
  const record = findService(deps.db, project, service);
  const [planned] = record === undefined ? [] : plannedTargets([record]);
  if (planned === undefined) {
    throw notFound("This service does not exist any more.");
  }
  const target = { projectName: project, serviceName: service };
  const { result, ...looked } = await runAs(by, () => lookAt(deps, ctx, target, planned));
  return {
    ...looked,
    result:
      result === null
        ? null
        : { id: result.id, counts: result.counts, new: result.newCount, fixed: result.fixedCount },
  };
}

const prunedOn = new WeakMap<AppDeps, string>();

/** Once a day, what is older than the panel keeps goes. */
function prune(deps: AppDeps, retentionDays: number): void {
  const now = deps.now();
  const day = new Date(now).toISOString().slice(0, 10);
  if (prunedOn.get(deps) !== day) {
    prunedOn.set(deps, day);
    pruneWatch(deps.db, new Date(now - retentionDays * DAY_MS));
    deleteNewsBefore(deps.db, new Date(now - NODE_NEWS_KEPT_MS));
  }
}

/**
 * What the panel has not heard yet. What it says it heard last goes, with all before it. One that is not here
 * is from before, or from another life of this server: the panel then hears all there is. What somebody found
 * here by hand before the watch had anything to do with this server is no news of the watch's.
 */
function tellPanel(deps: AppDeps, { heard, retentionDays, watchedForMs }: NewsAsked): NodeNews[] {
  prune(deps, retentionDays);
  deleteNewsBefore(deps.db, new Date(deps.now() - watchedForMs));
  announceEndedExceptions(deps, new Date(deps.now()));
  const kept = listNews(deps.db);
  if (
    heard !== null &&
    kept.some(({ id, createdAt }) => id === heard.id && createdAt.getTime() === heard.at)
  ) {
    deleteNews(deps.db, heard.id);
  }
  const told: NodeNews[] = [];
  let count = 0;
  for (const { id, kind, projectName, place, findings, reason, createdAt } of listNews(deps.db)) {
    // Only a panel surveys: what it did not get to is not for a node to say.
    if (kind === "missed" || place === null) {
      continue;
    }
    count += findings.length;
    if (told.length > 0 && count > TOLD_AT_ONCE) {
      break;
    }
    const service = place.slice(projectName.length + 1);
    told.push({ id, at: createdAt.getTime(), kind, project: projectName, service, findings, reason });
  }
  return told;
}

/** On a node: does its part of the watch for its panel. */
export function registerWatchEngine(app: ApiApp, deps: AppDeps): void {
  app.use(`${WATCH_PREFIX}/*`, panelOnly);
  app.get(ROOM_PATH, (c) => c.json({ refusal: memoryRefusal(deps) }));
  app.get(EXCEPTED_PATH, (c) =>
    c.json({
      items: exceptionsInForce(deps.db, new Date(deps.now())).map(({ projectName, serviceName, key }) => ({
        project: projectName,
        service: serviceName,
        key,
      })),
    }),
  );
  app.post(NEWS_PATH, async (c) => c.json({ news: tellPanel(deps, await readBody(c, newsAsked)) }));
  app.post(LOOK_PATH, async (c) => {
    const order = await readBody(c, lookOrder);
    const stream = streamWork(deps, {
      what: "security-watch/look",
      run: (ctx) => lookHere(deps, order, ctx),
    });
    return c.body(stream, 200, { "Content-Type": "application/x-ndjson" });
  });
}

// On the panel

/** The nodes that went past the time a look may take, by id, and until when they are left alone. */
const resting = new WeakMap<AppDeps, Map<string, number>>();

/** A node that never ended what it was asked, though it went on saying that it was at it. */
export class NeverEnded extends Error {}

const neverEnded = (node: NodeRow): string =>
  `${node.name} did not finish looking at a service in ${Math.round(lookLimits.lookMs / MINUTE_MS)} minutes, so nothing more was asked of it.`;

/** Has a node look at one of its services, and waits for the end of it, up to a point. */
export async function lookThere(
  deps: AppDeps,
  node: NodeRow,
  { projectName, serviceName }: ServiceTarget,
  ctx: WorkContext,
): Promise<LookedAt> {
  const by = currentSource() ?? { origin: "system" as const };
  const input: LookOrder = { project: projectName, service: serviceName, by };
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(), lookLimits.lookMs);
  const known = resting.get(deps) ?? new Map<string, number>();
  resting.set(deps, known);
  try {
    const looked = await askNode(
      deps,
      node,
      { path: LOOK_PATH, input, read: (value) => lookedAt.parse(value) },
      { signal: AbortSignal.any([ctx.signal, late.signal]), log: (line) => ctx.log(line) },
    );
    known.delete(node.id);
    return looked;
  } catch (error) {
    if (!late.signal.aborted || ctx.signal.aborted) {
      throw error;
    }
    known.set(node.id, deps.now() + lookLimits.restMs);
    throw new NeverEnded(neverEnded(node));
  } finally {
    clearTimeout(timer);
  }
}

/** Why no survey is to wait for a node, though it answers. Null for one that ends what it is asked. */
export const restingBecause = (deps: AppDeps, node: NodeRow): string | null =>
  (resting.get(deps)?.get(node.id) ?? 0) > deps.now() ? neverEnded(node) : null;

/** Of a node that nobody asked the watch to look at. */
export const notWatched = (node: NodeRow): string =>
  `The watch does not look at the services of ${node.name}: an administrator can have it do so on the Security page.`;

/** Why a survey can't look at anything on a node now, whatever its load. Null when it can. */
export function awayBecause(deps: AppDeps, node: NodeRow): string | null {
  if (nodesOf(deps).find(node.id)?.connectedNow !== true) {
    return `${node.name} can't be reached.`;
  }
  if (node.version !== null && node.version !== deps.config.version) {
    return `${node.name} runs version ${node.version}, and this panel ${deps.config.version}: its services are looked at once both run the same.`;
  }
  return null;
}

/** Why heavy work should wait on a node now, in the words it has for itself. Throws when it does not say. */
export async function roomOn(deps: AppDeps, node: NodeRow, signal?: AbortSignal): Promise<string | null> {
  const { refusal } = await nodesOf(deps)
    .reach(node)
    .client.json(roomSaid, { path: ROOM_PATH, timeoutMs: ASK_TIMEOUT_MS, ...(signal ? { signal } : {}) });
  return refusal === null ? null : `${node.name}: ${refusal}`;
}

/** What a node says of a service that is not one of its own is not listened to. */
export const isOf = (deps: Pick<AppDeps, "db">, node: NodeRow, project: string, service: string): boolean =>
  findNodeService(deps.db, project, service)?.nodeId === node.id;

function pass(deps: AppDeps, node: NodeRow, news: NodeNews): void {
  const { kind, project: projectName, service: serviceName, findings, reason } = news;
  if (!isOf(deps, node, projectName, serviceName)) {
    return;
  }
  const reference = `${node.id}.${news.at}.${news.id}`;
  if (kind === "new" || kind === "fixed") {
    tellChange(deps, { kind, projectName, serviceName, reference, findings });
  } else if (kind === "counts_again") {
    tellChange(deps, { kind, projectName, serviceName, reference, findings });
  } else {
    noteNews(deps, { kind, projectName, place: `${projectName}/${serviceName}`, reason });
  }
}

/** How much of what a node said is still to be told here. */
function waitingOf(deps: AppDeps, node: NodeRow): number {
  const places = new Set(
    listNodeServices(deps.db, { nodeId: node.id }).map(({ projectName, name }) => `${projectName}/${name}`),
  );
  return listNews(deps.db)
    .filter(({ place }) => place !== null && places.has(place))
    .reduce((count, { findings }) => count + 1 + findings.length, 0);
}

async function hearNode(deps: AppDeps, node: NodeRow, since: number, signal: AbortSignal): Promise<void> {
  if (waitingOf(deps, node) > WAITING_AT_MOST) {
    deps.logger.warn({ node: node.id }, "A node has more to say than people were told of yet: it waits");
    return;
  }
  const { client } = nodesOf(deps).reach(node);
  const heard = readHeard(deps.db)[node.id] ?? null;
  const { retentionDays } = readWatchSettings(deps.db);
  const watchedForMs = Math.max(0, deps.now() - since);
  const body = { heard, retentionDays, watchedForMs } satisfies NewsAsked;
  const { news } = await client.json(newsTold, {
    method: "POST",
    path: NEWS_PATH,
    body,
    timeoutMs: ASK_TIMEOUT_MS,
    maxBytes: MAX_NEWS_BYTES,
    signal,
  });
  const last = news.at(-1);
  if (last === undefined) {
    return;
  }
  // All or nothing: what is written down as heard is never said again.
  deps.db.transaction((tx) => {
    for (const item of news) {
      pass(deps, node, item);
    }
    const known = new Set(listNodeRows(tx).map(({ id }) => id));
    const others = Object.entries(readHeard(tx)).filter(([id]) => known.has(id));
    saveHeard(
      tx,
      { ...Object.fromEntries(others), [node.id]: { id: last.id, at: last.at } },
      new Date(deps.now()),
    );
  });
}

/**
 * Hears from each node the watch looks at what changed in its services since the last time, whoever had them
 * looked at. One that can't be asked keeps it until it can.
 */
export async function hearNodes(deps: AppDeps, signal: AbortSignal): Promise<void> {
  const watched = readWatchedNodes(deps.db);
  const nodes = listNodeRows(deps.db).flatMap((node) => {
    const since = watched[node.id];
    return since === undefined || awayBecause(deps, node) !== null ? [] : [{ node, since }];
  });
  await Promise.all(
    nodes.map(({ node, since }) =>
      hearNode(deps, node, since, signal).catch((error: unknown) => {
        deps.logger.debug({ err: error, node: node.id }, "A node did not tell what the watch found there");
      }),
    ),
  );
}

/**
 * What the exceptions in force on the nodes cover, among what is about to be told of their services: somebody
 * may have made one since this panel heard of it. A node that can't be asked changes nothing of what is told.
 */
export async function exceptedThere(
  deps: AppDeps,
  news: readonly Pick<NewsRow, "place">[],
  signal: AbortSignal,
): Promise<Set<string>> {
  const places = new Set(news.map(({ place }) => place));
  const services = listNodeServices(deps.db).filter(({ projectName, name }) =>
    places.has(`${projectName}/${name}`),
  );
  const nodes = listNodeRows(deps.db).filter(
    (node) => services.some(({ nodeId }) => nodeId === node.id) && awayBecause(deps, node) === null,
  );
  const said = await Promise.all(
    nodes.map(async (node) => {
      try {
        const { items } = await nodesOf(deps).reach(node).client.json(exceptedSaid, {
          path: EXCEPTED_PATH,
          timeoutMs: ASK_TIMEOUT_MS,
          maxBytes: MAX_NEWS_BYTES,
          signal,
        });
        return items.filter(({ project, service }) => isOf(deps, node, project, service));
      } catch (error) {
        deps.logger.debug({ err: error, node: node.id }, "A node did not say what its exceptions cover");
        return [];
      }
    }),
  );
  return new Set(said.flat().map(({ project, service, key }) => exceptionKey(project, service, key)));
}
