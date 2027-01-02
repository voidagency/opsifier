import { setTimeout as sleep } from "node:timers/promises";
import type { LoadStep, LoadStop } from "@opsifier/contract";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { hasFallen, LIVE_STATES, type TaskInfo, type TaskStats, waitForRollout } from "../../../core/docker";
import { busyPercent, type CpuTimes, cpuTimes } from "../../monitor/probe";
import { qualifiedName } from "../../services/compile";
import { endingOf, lastFallen } from "../../services/endings";
import { currentReplicas, identityFor, withReplicas } from "../../services/lifecycle";
import { inspectOwnedService } from "../../services/ownership";
import type { ServiceTarget } from "../../services/service";
import { type Answer, countFailures, type LoadResult, type Watch } from "./visitors";

const SECOND_MS = 1000;

/** Shortened by tests. */
export const loadTiming = {
  /** Between two looks at what the copies use. Docker takes a second or two to answer each. */
  sampleMs: 1 * SECOND_MS,
  /** How long the visitors are watched before a copy ends, to know which one serves them. */
  beforeMs: 4 * SECOND_MS,
  /** How often the copies are counted after that, and for how long at most. */
  pollMs: 250,
  backMs: 120 * SECOND_MS,
  /** How long the visitors stay once all of them run again. */
  afterMs: 4 * SECOND_MS,
};

/** A wait between two visitors, or between two of their pages, is no absence. */
const NOTICED_MS = 1 * SECOND_MS;

const nameOf = ({ projectName, serviceName }: ServiceTarget): string =>
  qualifiedName(projectName, serviceName);

const isRunning = ({ state, desiredState }: TaskInfo): boolean =>
  state === "running" && desiredState === "running";

/** Whether Docker still means a task to run, whatever it has come to so far. */
const isMeant = ({ state, desiredState }: TaskInfo): boolean =>
  desiredState === "running" && LIVE_STATES.has(state);

const tasksOf = (deps: AppDeps, target: ServiceTarget): Promise<TaskInfo[]> =>
  deps.docker.listTasks({ service: nameOf(target) });

/** Waits until this many copies run, and stay. Those there are count, and those that ended before don't. */
export async function waitForCopies(
  deps: AppDeps,
  ctx: ActionContext,
  target: ServiceTarget,
  copies: number,
): Promise<void> {
  const tasks = await tasksOf(deps, target);
  await waitForRollout({
    docker: deps.docker,
    timing: deps.rollout,
    service: nameOf(target),
    desired: copies,
    previousTaskIds: new Set(tasks.filter((task) => !isMeant(task)).map(({ id }) => id)),
    signal: ctx.signal,
  });
}

/** Tells Docker alone how many copies to run: what is saved of the service stays as it is. */
export async function setCopies(deps: AppDeps, target: ServiceTarget, copies: number): Promise<void> {
  const swarm = await inspectOwnedService(deps, target);
  if (swarm === null) {
    throw new Error("Docker no longer has this service. Deploy it again.");
  }
  if (currentReplicas(swarm.spec) !== copies) {
    await deps.docker.updateService(nameOf(target), withReplicas(swarm.spec, copies), {
      registryAuth: identityFor(deps, target, swarm.spec),
    });
  }
}

interface Sample {
  at: number;
  copies: TaskStats[];
  processors: CpuTimes | null;
}

/** Looks at what the copies and the server use for as long as `work` goes on. */
async function sampling<T>(
  deps: AppDeps,
  target: ServiceTarget,
  work: Promise<T>,
): Promise<{ result: T; samples: Sample[] }> {
  const samples: Sample[] = [];
  const over = new AbortController();
  const looking = (async () => {
    while (!over.signal.aborted) {
      const copies = await deps.docker
        .serviceStats(nameOf(target), { signal: over.signal })
        .catch(() => null);
      if (copies !== null) {
        samples.push({ at: Date.now(), copies, processors: cpuTimes() });
      }
      await sleep(loadTiming.sampleMs, undefined, { signal: over.signal }).catch(() => undefined);
    }
  })();
  try {
    return { result: await work, samples };
  } finally {
    over.abort();
    await looking;
  }
}

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);
const known = (values: readonly (number | null)[]): number[] => values.filter((value) => value !== null);

/** What was used while the visitors were counted, and not while they came in. */
function usedOf(
  deps: AppDeps,
  samples: readonly Sample[],
  { startedAt, endedAt }: LoadResult,
): Pick<LoadStep, "memoryBytes" | "cores" | "serverPercent"> {
  const within = samples.filter(({ at }) => at >= startedAt && at <= endedAt);
  const added = (figure: (copy: TaskStats) => number | null): number[] =>
    within.flatMap(({ copies }) => {
      const values = known(copies.map(figure));
      return values.length === 0 ? [] : [sum(values)];
    });
  const memory = added(({ memoryUsedBytes }) => memoryUsedBytes);
  const percents = added(({ cpuPercent }) => cpuPercent);
  return {
    memoryBytes: memory.length === 0 ? null : Math.max(...memory),
    cores: percents.length === 0 ? null : sum(percents) / percents.length / 100,
    serverPercent:
      deps.tools.kind === "fake"
        ? null
        : busyPercent(within.at(0)?.processors ?? null, within.at(-1)?.processors ?? null),
  };
}

/** One number of copies under load, with what it took and the copies it cost. */
export async function measureStep(
  deps: AppDeps,
  target: ServiceTarget,
  copies: number,
  visit: () => Promise<LoadResult>,
): Promise<{ step: LoadStep; result: LoadResult }> {
  const before = new Set((await tasksOf(deps, target)).filter(hasFallen).map(({ id }) => id));
  const { result, samples } = await sampling(deps, target, visit());
  const ended = (await tasksOf(deps, target)).filter((task) => hasFallen(task) && !before.has(task.id));
  const last = lastFallen(ended);
  const ending = last === undefined ? null : await endingOf(deps, last);
  const used = usedOf(deps, samples, result);
  if (ending !== null) {
    // A copy can fill its memory and end between two looks, and the next ones see the small one that took its place.
    // Only the limit that ended it tells what it held, and nothing tells what others did at that moment.
    used.memoryBytes = copies === 1 ? ending.memoryLimitBytes : null;
  }
  const { paths: _paths, startedAt: _startedAt, endedAt: _endedAt, askerBusy: _askerBusy, ...seen } = result;
  return {
    step: { copies, ...seen, ...used, ended: ended.length, endReason: ending?.reason ?? null },
    result,
  };
}

/** What each copy received so far, which tells the one that serves the visitors. */
async function receivedBy(deps: AppDeps, target: ServiceTarget): Promise<Map<string, number>> {
  const stats = await deps.docker.serviceStats(nameOf(target));
  return new Map(stats.map(({ containerId, networkRxBytes }) => [containerId, networkRxBytes ?? 0]));
}

/** The longest that nobody got a page after `from`, by who got one when. */
export function longestAbsence(answers: readonly Answer[], from: number): number {
  const after = answers.filter(({ at }) => at >= from).sort((one, other) => one.at - other.at);
  let last = from;
  let longest = 0;
  for (const { at, isGood } of after) {
    longest = Math.max(longest, at - last);
    if (isGood) {
      last = at;
    }
  }
  return longest < NOTICED_MS && after.every(({ isGood }) => isGood) ? 0 : longest;
}

/** How long until this many run again. Null when they don't in time. */
async function timeToReturn(
  deps: AppDeps,
  ctx: ActionContext,
  target: ServiceTarget,
  { copies, without }: { copies: number; without: string },
): Promise<number | null> {
  const from = performance.now();
  for (;;) {
    // A Docker that stumbles here says nothing of the service.
    const tasks = await tasksOf(deps, target).catch((): TaskInfo[] => []);
    const elapsed = performance.now() - from;
    if (tasks.filter((task) => isRunning(task) && task.containerId !== without).length >= copies) {
      return Math.round(elapsed);
    }
    if (elapsed >= loadTiming.backMs) {
      return null;
    }
    await sleep(loadTiming.pollMs, undefined, { signal: ctx.signal });
  }
}

/**
 * Ends one copy at once, under the eyes of visitors who come through the proxy. The one that serves them the most:
 * the proxy keeps its connections open, and the end of a copy that nobody was on would prove nothing.
 */
export async function stopStep(
  deps: AppDeps,
  ctx: ActionContext,
  target: ServiceTarget,
  copies: number,
  watch: Watch,
): Promise<LoadStop> {
  await watch.begun();
  const before = await receivedBy(deps, target);
  await sleep(loadTiming.beforeMs, undefined, { signal: ctx.signal });
  const gained = [...(await receivedBy(deps, target))].map(
    ([container, bytes]) => [container, bytes - (before.get(container) ?? 0)] as const,
  );
  const [busiest] = gained.sort(([, one], [, other]) => other - one);
  if (busiest === undefined) {
    throw new Error("No copy of the service runs any more.");
  }
  const [container] = busiest;
  const endedAt = Date.now();
  await deps.docker.killContainer(container);
  const backMs = await timeToReturn(deps, ctx, target, { copies, without: container });
  await sleep(loadTiming.afterMs, undefined, { signal: ctx.signal });
  const answers = (await watch.end()).filter(({ at }) => at >= endedAt);
  const failures = countFailures(answers);
  return {
    copies,
    requests: answers.length,
    failed: sum(failures.map(({ count }) => count)),
    failures,
    awayMs: longestAbsence(answers, endedAt),
    backMs,
  };
}
