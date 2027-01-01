import { systemLogsTopic } from "@opsifier/contract";
import { PROXY_CONTAINER } from "../../bootstrap/proxy-container";
import type { AppDeps } from "../../core/context";
import {
  type DockerDriver,
  DockerDriverError,
  type LogLine,
  type LogOptions,
  type ServiceInfo,
  type TaskInfo,
} from "../../core/docker";
import { readVisitLine, visitAsText, writesOurFields } from "../../core/proxy/access-log";
import type { TopicChannel, TopicFeed, TopicProvider } from "../../core/realtime";
import { PROXY_SERVICE } from "../projects/network";
import { LogFeed } from "../service-runtime/logs";
import { getSetting, putSetting } from "../system/repo";
import { PANEL_SERVICE } from "./disk";
import { enqueueDailyCleanup } from "./docker-admin";
import { rememberRepositories } from "./fetched-images";
import { getDailyCleanup } from "./settings";

const LAST_RUN_KEY = "daily_docker_cleanup_last_run";
const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;

/** Runs the ownership-limited cleanup once a day, when it is on. */
class DailyCleanupRunner {
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: AppDeps) {}

  start(): void {
    void this.noteOrigins();
    this.timer = setInterval(() => {
      this.check();
      void this.noteOrigins();
    }, CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /**
   * Notes where the images come from while something still runs them, whether or not the cleanup is on. Once a
   * service has moved to another registry, nothing would tell whose the ones it leaves behind were.
   */
  private async noteOrigins(): Promise<void> {
    const { deps } = this;
    try {
      rememberRepositories(deps, await deps.docker.listContainers({ size: false }));
    } catch (error) {
      if (!(error instanceof DockerDriverError)) {
        deps.logger.warn({ err: error }, "Could not note where the images come from");
      }
    }
  }

  /** Public so that a test can run what the timer runs. */
  check(): void {
    const { deps } = this;
    try {
      if (!getDailyCleanup(deps)) {
        return;
      }
      const last = getSetting(deps.db, LAST_RUN_KEY);
      const now = deps.now();
      if (typeof last === "number" && now - last < DAY_MS) {
        return;
      }
      putSetting(deps.db, LAST_RUN_KEY, now, new Date(now));
      enqueueDailyCleanup(deps);
    } catch (error) {
      if (!(error instanceof DockerDriverError)) {
        deps.logger.warn({ err: error }, "Could not start the daily Docker cleanup");
      }
    }
  }
}

const runners = new WeakMap<AppDeps, DailyCleanupRunner>();

export function createDailyCleanupRunner(deps: AppDeps): DailyCleanupRunner {
  let runner = runners.get(deps);
  if (runner === undefined) {
    runner = new DailyCleanupRunner(deps);
    runners.set(deps, runner);
  }
  return runner;
}

const SYSTEM_SERVICES: Record<string, string> = {
  [systemLogsTopic("panel")]: PANEL_SERVICE,
  [systemLogsTopic("proxy")]: PROXY_SERVICE,
};

/** What the proxy says, with the visits it writes as JSON turned into the text people read. */
async function* proxyLogs(docker: DockerDriver, name: string, options: LogOptions): AsyncGenerator<LogLine> {
  const container = await docker.inspectPlainContainer(PROXY_CONTAINER);
  const lines =
    container === null ? docker.serviceLogs(name, options) : docker.containerLogs(container.id, options);
  // An owner who chose what the proxy writes sees that, as it is.
  const isOurs = container !== null && writesOurFields(container.env);
  for await (const said of lines) {
    const visit = isOurs ? readVisitLine(said.line) : null;
    yield visit === null ? said : { ...said, line: visitAsText(visit) };
  }
}

/**
 * The proxy's container, seen as the Swarm service the log feed follows: its id changes when it is
 * replaced, which restarts the feed, and its one task runs while it does. A proxy still run as a Swarm
 * service is followed as one.
 */
function proxyAsService(docker: DockerDriver): DockerDriver {
  return new Proxy(docker, {
    get(target, property, receiver) {
      if (property === "serviceLogs") {
        return (name: string, options: LogOptions = {}) => proxyLogs(target, name, options);
      }
      if (property === "inspectService") {
        return async (name: string): Promise<ServiceInfo | null> => {
          const container = await target.inspectPlainContainer(PROXY_CONTAINER);
          if (container === null) {
            return target.inspectService(name);
          }
          const since = container.startedAt ?? new Date(0).toISOString();
          return {
            id: container.id,
            name,
            version: 0,
            createdAt: since,
            updatedAt: since,
            spec: {
              Name: name,
              TaskTemplate: { ContainerSpec: { Image: container.image, Env: container.env } },
            },
          };
        };
      }
      if (property === "listTasks") {
        return async (filter?: { service?: string }): Promise<TaskInfo[]> => {
          const container = await target.inspectPlainContainer(PROXY_CONTAINER);
          if (container === null) {
            return target.listTasks(filter);
          }
          const since = container.startedAt ?? new Date(0).toISOString();
          return [
            {
              id: container.id,
              serviceId: container.id,
              serviceName: PROXY_CONTAINER,
              slot: 1,
              nodeId: null,
              containerId: container.id,
              image: container.image,
              desiredState: "running",
              state: container.state === "running" ? "running" : "shutdown",
              message: container.state,
              error: null,
              createdAt: since,
              updatedAt: since,
            },
          ];
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

/** Live logs of the panel and the proxy, through the same feed as any service's. */
export function createPanelLogsProvider(deps: Pick<AppDeps, "docker" | "logger">): TopicProvider {
  return {
    matches: (topic) => topic in SYSTEM_SERVICES,
    open(topic: string, channel: TopicChannel): TopicFeed {
      const proxy = topic === systemLogsTopic("proxy");
      return new LogFeed({
        docker: proxy ? proxyAsService(deps.docker) : deps.docker,
        logger: deps.logger,
        name: SYSTEM_SERVICES[topic] as string,
        channel,
      });
    },
  };
}
