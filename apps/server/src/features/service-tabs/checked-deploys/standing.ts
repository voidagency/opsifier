import type { AppDeps } from "../../../core/context";
import { hasFallen, type TaskInfo } from "../../../core/docker";
import { answeringPorts, ownAnswer } from "../../services/availability";
import { qualifiedName } from "../../services/compile";
import type { ServiceTarget } from "../../services/service";

/** A task that ended by itself this recently says that others will. */
const LATELY_MS = 5 * 60_000;
/** A few of them are enough to find out whose errors these are. */
const MOST_ASKED = 3;

/** Null when Docker does not say. */
async function tasksOf(
  deps: Pick<AppDeps, "docker">,
  { projectName, serviceName }: ServiceTarget,
): Promise<TaskInfo[] | null> {
  try {
    return await deps.docker.listTasks({ service: qualifiedName(projectName, serviceName) });
  } catch {
    return null;
  }
}

/** The tasks of a service that run now, as far as Docker says. */
export async function runningTasks(
  deps: Pick<AppDeps, "docker">,
  target: ServiceTarget,
): Promise<Set<string>> {
  const tasks = (await tasksOf(deps, target)) ?? [];
  return new Set(
    tasks.filter((task) => task.state === "running" && task.desiredState === "running").map(({ id }) => id),
  );
}

/** Why one of these tasks did not stay up, in Docker's words. Null when they all did, as far as it says. */
export async function whyFallen(
  deps: Pick<AppDeps, "docker">,
  target: ServiceTarget,
  ids: ReadonlySet<string>,
): Promise<string | null> {
  const fallen = (await tasksOf(deps, target))?.find((task) => ids.has(task.id) && hasFallen(task));
  return fallen === undefined ? null : (fallen.error ?? (fallen.message || fallen.state));
}

/**
 * Whether the tasks of what runs now end by themselves, like those of a worker that starts afresh every minute.
 * Those of another version, which may just have been tried and taken back, say nothing of it.
 */
export async function fallsAnyway(
  deps: Pick<AppDeps, "docker" | "now">,
  target: ServiceTarget,
): Promise<boolean> {
  const tasks = (await tasksOf(deps, target)) ?? [];
  const running = new Set(tasks.filter(({ state }) => state === "running").map(({ image }) => image));
  const since = deps.now() - LATELY_MS;
  return tasks.some(
    (task) => hasFallen(task) && running.has(task.image) && Date.parse(task.updatedAt) >= since,
  );
}

/**
 * Whether a service gives one of these errors itself, when it is asked for the same address. An error of its own
 * is no sign that it needs more time, while the sites it is seen through make what they want of a service that is
 * not ready.
 */
export async function failsItself(
  deps: Pick<AppDeps, "docker">,
  target: ServiceTarget,
  errors: readonly (readonly [address: string, status: number])[],
): Promise<boolean> {
  const ports = errors.length === 0 ? [] : await answeringPorts(deps, target);
  for (const [address, status] of [...new Map(errors)].slice(0, MOST_ASKED)) {
    const answers = await Promise.all(ports.map((port) => ownAnswer(deps, target, port, new URL(address))));
    if (answers.includes(status)) {
      return true;
    }
  }
  return false;
}
