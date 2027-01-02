import type { AppDeps } from "../../core/context";
import type { AnsweredMail } from "../../core/db/schema";
import type { TaskInfo } from "../../core/docker";
import { isDatabaseRecord } from "../databases/service";
import { readApplied } from "../services/applied";
import { qualifiedName } from "../services/compile";
import type { ServiceRecord } from "../services/repo";
import type { ServiceTarget } from "../services/service";
import { isMailboxRecord } from "./limits";

/**
 * Since when a mailbox answers to each name, and which services run since before that.
 *
 * A name that changes hands on the network is only asked for again by a program that starts: one that runs keeps its
 * connections to the real server, and the address it was given for it. So what it sends goes on leaving, whatever
 * the mailbox answers to by now. Only Docker's own times are compared, and what can't be told counts as not held.
 */

type Names = ReadonlyMap<string, number>;
const NOTHING: Names = new Map();

const isRunning = ({ state }: TaskInfo): boolean => state === "running";

const tasksOf = (deps: Pick<AppDeps, "docker">, target: ServiceTarget): Promise<TaskInfo[]> =>
  deps.docker.listTasks({ service: qualifiedName(target.projectName, target.serviceName) });

/** The names that its last deployment gave it. Another name that is saved since leads to the real server. */
function appliedNames(
  deps: Pick<AppDeps, "secrets" | "logger">,
  target: ServiceTarget,
  record: ServiceRecord,
): string[] {
  const applied = readApplied(deps, target, record) as { mailHosts?: unknown } | undefined;
  return Array.isArray(applied?.mailHosts)
    ? applied.mailHosts.filter((name): name is string => typeof name === "string")
    : [];
}

/**
 * Since when it answers to each name. One that replaces another without a gap goes on from there, which is written
 * down when it does. Any other begins with itself: while none ran, the names led to the real servers again.
 */
function namesAnswered(
  deps: Pick<AppDeps, "secrets" | "logger">,
  target: ServiceTarget,
  record: ServiceRecord,
  tasks: readonly TaskInfo[],
): Names {
  const running = tasks.filter(isRunning);
  if (running.length === 0) {
    return NOTHING;
  }
  const kept = record.deployed?.answeredMail;
  if (kept !== undefined && running.some(({ id }) => id === kept.task)) {
    return new Map(Object.entries(kept.since).map(([name, at]) => [name, Date.parse(at)]));
  }
  // It is only said to run once it takes mail, by its health check.
  const since = Math.min(...running.map(({ updatedAt }) => Date.parse(updatedAt)));
  return new Map(appliedNames(deps, target, record).map((name) => [name, since]));
}

/** What a mailbox answered to just before it is replaced. */
export interface OutgoingMailbox {
  names: Names;
  /** The tasks that took mail for it, and those that had ended by then, which have no say in what follows. */
  running: ReadonlySet<string>;
  past: ReadonlySet<string>;
}

const ENDED_BY_ITSELF: ReadonlySet<TaskInfo["state"]> = new Set(["failed", "complete"]);

/** Null for what is no mailbox. */
export async function outgoingMailbox(
  deps: AppDeps,
  target: ServiceTarget,
  record: ServiceRecord,
): Promise<OutgoingMailbox | null> {
  if (!isMailboxRecord(record)) {
    return null;
  }
  const tasks = await tasksOf(deps, target);
  const idsOf = (some: readonly TaskInfo[]) => new Set(some.map(({ id }) => id));
  return {
    names: namesAnswered(deps, target, record, tasks),
    running: idsOf(tasks.filter(isRunning)),
    past: idsOf(tasks.filter((task) => !isRunning(task))),
  };
}

/** What the one that took its place answers to, and since when. Undefined when that is what Docker says of it. */
export async function answeredSince(
  deps: Pick<AppDeps, "docker">,
  target: ServiceTarget,
  outgoing: OutgoingMailbox,
  names: readonly string[],
): Promise<AnsweredMail | undefined> {
  if (names.length === 0) {
    return undefined;
  }
  const tasks = await tasksOf(deps, target);
  const next = tasks.filter((task) => isRunning(task) && !outgoing.running.has(task.id));
  const [task] = next.sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
  if (task === undefined) {
    return undefined;
  }
  const order = (await deps.docker.inspectService(qualifiedName(target.projectName, target.serviceName)))
    ?.spec.UpdateConfig?.Order;
  const from = Date.parse(task.updatedAt);
  // Docker ends the one before once the next one takes mail, unless it was told otherwise or one ended by itself.
  const hadGap =
    order !== "start-first" ||
    tasks.some(
      ({ id, state, updatedAt }) =>
        !outgoing.past.has(id) && ENDED_BY_ITSELF.has(state) && Date.parse(updatedAt) < from,
    );
  const since = (name: string) => (hadGap ? undefined : outgoing.names.get(name)) ?? from;
  return {
    task: task.id,
    since: Object.fromEntries(names.map((name) => [name, new Date(since(name)).toISOString()])),
  };
}

export interface MailStanding {
  /** Since when the mailbox answers to each name that it does. */
  names: Names;
  /** When the oldest container of a service that could send mail started. Null when none runs. */
  startOf: (service: string) => number | null;
}

/** Runs no longer than what nobody can date: it is then told to start again, which does no harm. */
const UNKNOWN = Number.NEGATIVE_INFINITY;

async function oldestStart(
  deps: AppDeps,
  containers: ReadonlyArray<{ id: string | null; made?: string }>,
): Promise<number | null> {
  const starts = await Promise.all(
    containers.map(async ({ id, made }) => {
      const at = (id === null ? null : await deps.docker.containerStartedAt(id)) ?? made;
      return at === undefined ? UNKNOWN : Date.parse(at);
    }),
  );
  return starts.length === 0 ? null : Math.min(...starts);
}

const HAS_CONTAINER: ReadonlySet<TaskInfo["state"]> = new Set(["starting", "running"]);

/** A database and a registry send no mail, whatever the variables of the project say to all of its services. */
export const couldSend = (record: ServiceRecord): boolean =>
  !isMailboxRecord(record) && !isDatabaseRecord(record) && record.spec.registry === null;

export async function readStanding(
  deps: AppDeps,
  target: ServiceTarget,
  record: ServiceRecord,
  others: readonly ServiceRecord[],
): Promise<MailStanding> {
  let tasks: TaskInfo[];
  try {
    tasks = await deps.docker.listTasks();
  } catch (error) {
    deps.logger.warn({ err: error, ...target }, "Could not tell what a mailbox answers for");
    return { names: NOTHING, startOf: () => null };
  }
  const own = (name: string) => {
    const service = qualifiedName(target.projectName, name);
    return tasks.filter(({ serviceName }) => serviceName === service);
  };
  const starts = await Promise.all(
    others.filter(couldSend).map(async ({ name, spec }): Promise<[string, number | null]> => {
      try {
        const containers =
          spec.compose === null
            ? own(name)
                .filter(({ state }) => HAS_CONTAINER.has(state))
                .map(({ containerId, createdAt }) => ({ id: containerId, made: createdAt }))
            : (await deps.docker.listComposeContainers(qualifiedName(target.projectName, name)))
                .filter(({ state }) => state === "running")
                .map(({ id }) => ({ id }));
        return [name, await oldestStart(deps, containers)];
      } catch (error) {
        deps.logger.warn({ err: error, project: target.projectName, name }, "Could not tell when it started");
        return [name, UNKNOWN];
      }
    }),
  );
  const startOf = new Map(starts);
  return {
    names: namesAnswered(deps, target, record, own(target.serviceName)),
    startOf: (service) => startOf.get(service) ?? null,
  };
}
