import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import type { LogLine, LogOptions, TaskInfo } from "../../core/docker";
import { comparable, redactLogEntries } from "../service-runtime/logs";
import { qualifiedName } from "./compile";
import { serviceRedactor } from "./masking";
import type { ServiceTarget } from "./service";

/** Read back from each container, past the requests that came with the rest. */
const LINES_READ = 1_000;
/** Room for an error and where it came from. */
const LINES_TOLD = 40;
const MAX_LINE_CHARS = 500;
/** What is masked in one go, before anything is left out. Past that, it would hold the server up. */
const MAX_CHARS_READ = 512 * 1024;
/** A version that falls each time it starts leaves one more each time, and they all say the same. */
const MAX_CONTAINERS = 3;
/** The site can be down meanwhile. */
const TIMEOUT_MS = 3_000;

/** A request, as web servers write one down. It says who came, and enough of them would hide the rest. */
const REQUEST = /"(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) [^"]*" \d{3}\b/;

/** The containers of these tasks, the newest first. */
export const containersAmong = (tasks: readonly TaskInfo[]): string[] =>
  tasks
    .toSorted((one, other) => other.createdAt.localeCompare(one.createdAt))
    .flatMap(({ containerId }) => containerId ?? []);

/** The containers of a service's tasks that are meant, the newest first. None when Docker doesn't say. */
export async function containersOf(
  { docker }: Pick<AppDeps, "docker">,
  { projectName, serviceName }: ServiceTarget,
  isMeant: (task: TaskInfo) => boolean,
): Promise<string[]> {
  const tasks = await docker.listTasks({ service: qualifiedName(projectName, serviceName) }).catch(() => []);
  return containersAmong(tasks.filter(isMeant));
}

/** The last lines, whole ones, that hold in what is masked in one go. */
function lastOf(printed: readonly LogLine[]): LogLine[] {
  let chars = 0;
  let from = printed.length;
  for (; from > 0; from -= 1) {
    chars += printed[from - 1]?.line.length ?? 0;
    if (chars > MAX_CHARS_READ) {
      break;
    }
  }
  return printed.slice(from);
}

/**
 * Writes what the containers of a version printed last in the log of the Action that takes it back: its output goes
 * with them, and can be all there is to say what was wrong with it. It only helps whoever looks for the cause, so
 * nothing fails because of it. `whose` names the version, for one that is not taken back.
 */
export async function tellLastWords(
  deps: Pick<AppDeps, "docker" | "db" | "secrets" | "logger">,
  target: ServiceTarget,
  ctx: Pick<ActionContext, "log" | "signal">,
  containers: readonly string[],
  whose = "the version taken back",
): Promise<void> {
  const { docker } = deps;
  const { serviceName } = target;
  const options: LogOptions = {
    tail: LINES_READ,
    timestamps: true,
    signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(TIMEOUT_MS)]),
  };
  const said: LogLine[] = [];
  const read = async (lines: AsyncIterable<LogLine>) => {
    const printed: LogLine[] = [];
    try {
      for await (const line of lines) {
        printed.push(line);
      }
    } finally {
      // Before anything is left out or cut: half a secret would no longer be known for one.
      const shown = redactLogEntries(serviceRedactor(deps, target), lastOf(printed));
      said.push(...shown.filter(({ line }) => line.trim() !== "" && !REQUEST.test(line)).slice(-LINES_TOLD));
    }
  };
  try {
    for (const id of containers.slice(0, MAX_CONTAINERS)) {
      await read(docker.containerLogs(id, options));
    }
  } catch {
    // Whatever was read before that is told all the same.
  }
  if (said.length === 0) {
    return;
  }
  const at = ({ timestamp }: LogLine) => comparable(timestamp ?? null);
  ctx.log(`What ${whose} printed last, besides requests:`);
  for (const { line } of said.sort((one, other) => at(one).localeCompare(at(other))).slice(-LINES_TOLD)) {
    ctx.log(`${serviceName} | ${line.slice(0, MAX_LINE_CHARS)}`);
  }
}
