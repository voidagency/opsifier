import { z } from "zod";
import type { AppDeps } from "../../core/context";
import type { TaskInfo, TaskState } from "../../core/docker";
import { busyProjects } from "../alerts/health";
import { isBeingRestored } from "../server-backup/service";
import { qualifiedName } from "../services/compile";
import { enqueueStartAgain } from "../services/lifecycle";
import { isOwnedSwarmService } from "../services/ownership";
import { findService, listServiceRecords, type ServiceRecord } from "../services/repo";
import { runtimeUncertainty } from "../services/runtime-state";
import { indexActiveActions, type LiveState, readLiveState } from "../services/status";
import { getSetting, putSetting } from "../system/repo";

const MINUTE_MS = 60_000;
/** One that has run this long is there to go on running, rather than to do one thing and end. */
const SERVES_MS = 24 * 60 * MINUTE_MS;
/** Restarts at the same time. After a bad moment for the whole server, all of them would bring the next. */
const AT_ONCE = 4;
/** What Docker or the panel refused once is not asked again every minute. */
const TRY_AGAIN_MS = 60 * MINUTE_MS;

/** The services seen to run for that long, as Swarm names them. A rename is a deployment of its own. */
const SEEN_KEY = "seen_serving";
const seenServing = z.array(z.string());

/** Tasks that will not run again. Swarm makes the next one as soon as it has decided on it. */
const OVER: ReadonlySet<TaskState> = new Set<TaskState>([
  "complete",
  "shutdown",
  "failed",
  "rejected",
  "remove",
  "orphaned",
]);

interface OldService {
  /** As Swarm names it. */
  name: string;
  record: ServiceRecord;
  tasks: readonly TaskInfo[];
  replicas: number;
}

/** This service, if Swarm still goes by the rule that versions before 0.40.0 gave it. */
function underOldRule(live: NonNullable<LiveState>, record: ServiceRecord): OldService | null {
  const name = qualifiedName(record.projectName, record.name);
  const swarm = live.services.get(name);
  return swarm !== undefined &&
    record.spec.compose === null &&
    swarm.spec.TaskTemplate.RestartPolicy?.Condition === "on-failure" &&
    isOwnedSwarmService(swarm, { projectName: record.projectName, serviceName: record.name })
    ? {
        name,
        record,
        tasks: live.tasks.get(name) ?? [],
        replicas: swarm.spec.Mode?.Replicated?.Replicas ?? 0,
      }
    : null;
}

/** Its last program ended without an error, nothing takes over from it, and nobody asked for that. */
function endedByItself({ record, tasks, replicas }: OldService): boolean {
  // The last by its creation, the one date that holds: a Docker that restarts dates old ends of that moment.
  const [newest] = [...tasks].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return (
    !record.spec.stopped &&
    replicas > 0 &&
    newest?.state === "complete" &&
    tasks.every((task) => OVER.has(task.state))
  );
}

/**
 * Starts again what was deployed before 0.40.0 and ends although nobody stopped it.
 *
 * Until then, Swarm was told to start a service again only when it ended with an error, so one that ends
 * without any stays off. That is also what becomes of one whose health check keeps failing, when its
 * program stops properly. A deployment gives it today's rule. Nothing else does, since another rule is
 * another task for Swarm: it would restart every one of them.
 */
export class KeepRunning {
  private readonly tried = new Map<string, number>();

  constructor(private readonly deps: AppDeps) {}

  /** Meant for once a minute. */
  async look(): Promise<void> {
    const { deps } = this;
    const live = isBeingRestored(deps) ? null : await readLiveState(deps);
    if (live === null) {
      return;
    }
    const old = listServiceRecords(deps.db).flatMap((record) => underOldRule(live, record) ?? []);
    const serving = this.remember(old);
    const projects = busyProjects(deps.db);
    const active = indexActiveActions(deps);
    const off = old.filter(
      (service) =>
        serving.has(service.name) &&
        endedByItself(service) &&
        !projects.has(service.record.projectName) &&
        !active.has(`${service.record.projectName}/${service.record.name}`) &&
        runtimeUncertainty(deps, service.record) === null &&
        deps.now() - (this.tried.get(service.name) ?? Number.NEGATIVE_INFINITY) >= TRY_AGAIN_MS,
    );
    const restarting = [...active.values()].filter(({ type }) => type === "service.restart").length;
    for (const service of off.slice(0, Math.max(0, AT_ONCE - restarting))) {
      this.startAgain(service);
    }
  }

  /**
   * Which of them are there to go on running. Kept, because what Docker knows of one that ended may be
   * gone by the time the panel looks: a restart of the server takes its container and dates it anew.
   */
  private remember(old: readonly OldService[]): ReadonlySet<string> {
    const { deps } = this;
    const stored = seenServing.safeParse(getSetting(deps.db, SEEN_KEY));
    const before = new Set(stored.success ? stored.data : []);
    const now = old
      .filter(
        ({ name, tasks }) =>
          before.has(name) ||
          tasks.some(
            (task) => task.state === "running" && deps.now() - Date.parse(task.updatedAt) >= SERVES_MS,
          ),
      )
      .map(({ name }) => name);
    if (now.length !== before.size || now.some((name) => !before.has(name))) {
      putSetting(deps.db, SEEN_KEY, now, new Date(deps.now()));
    }
    return new Set(now);
  }

  private startAgain({ name, record: { projectName, name: serviceName } }: OldService): void {
    const { deps } = this;
    this.tried.set(name, deps.now());
    try {
      enqueueStartAgain(deps, { projectName, serviceName }, async () => {
        const live = await readLiveState(deps);
        const record = findService(deps.db, projectName, serviceName);
        const service = live === null || record === undefined ? null : underOldRule(live, record);
        // A Docker that doesn't answer says nothing of the service. The restart will say it of Docker.
        return live === null || (service !== null && endedByItself(service));
      });
    } catch (error) {
      deps.logger.warn({ err: error, service: name }, "Could not start a service again");
    }
  }
}

const running = new WeakMap<AppDeps, () => void>();

export function startKeepingServices(deps: AppDeps): void {
  const keeper = new KeepRunning(deps);
  let looking = false;
  const timer = setInterval(() => {
    // A question that a stuck Docker never answers is asked once, not every minute.
    if (looking) {
      return;
    }
    looking = true;
    keeper
      .look()
      .catch((error: unknown) => {
        deps.logger.warn({ err: error }, "Could not look for services that ended by themselves");
      })
      .finally(() => {
        looking = false;
      });
  }, MINUTE_MS);
  timer.unref();
  running.set(deps, () => clearInterval(timer));
}

export function stopKeepingServices(deps: AppDeps): void {
  running.get(deps)?.();
  running.delete(deps);
}
