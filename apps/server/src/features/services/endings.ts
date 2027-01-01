import type { EndReason, LastEnd } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { type ContainerEnd, hasFallen, type TaskInfo, withinDeadline } from "../../core/docker";
import type { Redactor } from "../../core/tools";
import { qualifiedName } from "./compile";
import { serviceRedactor } from "./masking";
import type { ServiceRecord } from "./repo";
import type { LiveState } from "./status";

const MINUTE_MS = 60_000;

/** A container of a service that stopped this often, this lately, keeps stopping, until it holds for a while. */
const RESTARTS = { count: 3, withinMs: 15 * MINUTE_MS, holdsMs: 5 * MINUTE_MS };

/** What a service that runs again still lacks, and for how long that is worth a word. */
const LASTING: ReadonlySet<EndReason> = new Set<EndReason>(["memory_limit", "server_memory", "unhealthy"]);
const LASTING_MS = 24 * 60 * MINUTE_MS;

/** How a program ends that Linux stops at once. */
const KILLED = 137;
/** What a shell and Linux end a program with, and no program does for a reason of its own. */
const BY_EXIT_CODE: Readonly<Record<number, EndReason>> = {
  126: "not_executable",
  127: "no_command",
  132: "processor",
};

const EXIT_CODE = /\bnon-zero exit \((\d+)\)/;
const UNHEALTHY = /\bunhealthy container\b/;
/** The command, as runc names it when it can't start it, with a backslash before the quotes that are its own. */
const COMMAND = /\bexec: "((?:[^"\\]|\\.)+)":/;
/** Docker's words, less the program each of its layers adds its name with. */
const LAYERS =
  /^(?:task: |starting container failed: |failed to create (?:shim )?task(?: for container)?: |OCI runtime create failed: |runc create failed: |unable to start container process: |error during container init: )+/;
/** How much of what Docker says anybody is shown. */
const MAX_SHOWN = 300;

const MEGABYTE = 1024 * 1024;

/** Docker's words as they were before it put them between quotes. */
const unquoted = (said: string): string => said.replace(/\\(["\\])/g, "$1");

/**
 * Docker's words for people to read, without the secrets among them. These go out before the quotes do: where Docker
 * had put none, a secret with a backslash would not be known any more once it is changed.
 */
export const readable = (said: string, redactor: Redactor): string =>
  redactor.apply(unquoted(redactor.applyQuoted(said)));

const WANTED: ReadonlySet<TaskInfo["desiredState"]> = new Set(["accepted", "ready", "running"] as const);

/** Shortened by tests. */
export const endingTiming = { answerMs: 3_000 };

type Ending = Omit<LastEnd, "again">;

/** A question Docker has not answered yet, and until when that is waited for. */
interface Question {
  answer: Promise<ContainerEnd | null>;
  until: number;
}

const asked = new WeakMap<object, Map<string, Question>>();

/**
 * How a container ended, for those who can do without. Docker can leave a question about one container
 * without an answer for good. It isn't asked again meanwhile, however many look at the service, and nobody waits
 * for longer than whoever asked.
 */
function endOf({ docker }: Pick<AppDeps, "docker">, id: string): Promise<ContainerEnd | null> {
  const pending = asked.get(docker) ?? new Map<string, Question>();
  asked.set(docker, pending);
  const question = pending.get(id) ?? {
    answer: docker
      .containerEnd(id)
      .catch(() => null)
      .finally(() => pending.delete(id)),
    until: performance.now() + endingTiming.answerMs,
  };
  pending.set(id, question);
  const left = Math.max(0, question.until - performance.now());
  return withinDeadline(question.answer, "say how a container ended", left).catch(() => null);
}

/**
 * Why this task ended, as far as Docker tells. What it says itself goes before what an exit code means. Its words are
 * whole and as it wrote them, with the secrets they may hold.
 */
export async function endingOf(deps: Pick<AppDeps, "docker">, task: TaskInfo): Promise<Ending> {
  const container = task.containerId === null ? null : await endOf(deps, task.containerId);
  const said = task.error ?? "";
  const written = EXIT_CODE.exec(said)?.[1];
  const exitCode = written === undefined ? (container?.exitCode ?? null) : Number(written);
  const quoted = COMMAND.exec(said)?.[1];
  const command = quoted === undefined ? null : unquoted(quoted);
  const lackedMemory = container?.outOfMemory === true;
  const reason = ((): EndReason => {
    // Docker has nothing to say of a check that failed when the program then stopped properly.
    if (container?.unhealthy === true || UNHEALTHY.test(said)) {
      return "unhealthy";
    }
    // Linux can also have stopped one of its other programs, long before it ended for a reason of its own.
    if (lackedMemory && exitCode === KILLED) {
      return container.memoryLimitBytes === null ? "server_memory" : "memory_limit";
    }
    if (task.state === "complete") {
      return "finished";
    }
    // Docker gives these codes too, to a container it could not start: for want of its command, or of a file to mount.
    const known = written !== undefined || command !== null ? BY_EXIT_CODE[exitCode ?? 0] : undefined;
    return known ?? (written === undefined ? "refused" : "error");
  })();
  return {
    reason,
    // Docker can date an old task again when it restarts, and never its container.
    at: container?.endedAt ?? task.updatedAt,
    exitCode: written === undefined && container?.endedAt === null ? null : exitCode,
    memoryLimitBytes: reason === "memory_limit" ? (container?.memoryLimitBytes ?? null) : null,
    shortOfMemory: lackedMemory && reason !== "memory_limit" && reason !== "server_memory",
    command,
    said: reason === "refused" ? (said || task.message).replace(LAYERS, "") || null : null,
  };
}

const madeAt = ({ createdAt }: TaskInfo): number => Date.parse(createdAt);
const lastMade = (tasks: readonly TaskInfo[]): TaskInfo | undefined =>
  tasks.toSorted((one, other) => madeAt(other) - madeAt(one))[0];

/** The task that ended by itself last, among those that are meant. None that was told to stop did. */
export const lastFallen = (tasks: readonly TaskInfo[]): TaskInfo | undefined =>
  lastMade(tasks.filter(hasFallen));

/** One that is still wanted, and that Docker says it can't start yet: no server has room for it, for one. */
const isHeldUp = (task: TaskInfo): boolean =>
  !hasFallen(task) && WANTED.has(task.desiredState) && (task.error ?? "") !== "";

const isRunning = ({ state, desiredState }: TaskInfo): boolean =>
  state === "running" && desiredState === "running";

/**
 * What there is to say of a service that doesn't run as it should: what keeps one of its places empty, whatever
 * another one ended with since. When all of them are filled, the task that ended last.
 */
export function lastInTrouble(tasks: readonly TaskInfo[], replicas: number): TaskInfo | undefined {
  const wanted = new Set(
    tasks.filter(({ desiredState }) => WANTED.has(desiredState)).map(({ slot }) => slot),
  );
  // Swarm goes on listing what ended in a place that a service made smaller no longer has. While it wants fewer
  // tasks than there are places, one of those without any can be one that is left empty: nobody can tell which.
  const held = wanted.size < replicas ? tasks : tasks.filter(({ slot }) => wanted.has(slot));
  const filled = new Set(held.filter(isRunning).map(({ slot }) => slot));
  const troubled = held.filter((task) => hasFallen(task) || isHeldUp(task));
  const empty = troubled.filter(({ slot }) => !filled.has(slot));
  return lastMade(empty.filter(isHeldUp)) ?? lastMade(empty) ?? lastMade(troubled);
}

interface Told {
  why: string;
  remedy: string;
}

const MORE_MEMORY = "Give it more under Configuration, Resources, or find out what takes it.";

function toldOf({
  reason,
  memoryLimitBytes,
  command,
}: Pick<LastEnd, "reason" | "memoryLimitBytes" | "command">): Told | null {
  switch (reason) {
    case "memory_limit":
      return {
        why: `It was stopped for lack of memory: it may use ${Math.round((memoryLimitBytes ?? 0) / MEGABYTE)} MB.`,
        remedy: MORE_MEMORY,
      };
    case "server_memory":
      return {
        why: "The server ran out of memory, and Linux stopped it to make room.",
        remedy: "Free some, or give the services that take the most a limit under Configuration, Resources.",
      };
    case "unhealthy":
      return {
        why: "Its health check failed too many times in a row, so Docker stopped it.",
        remedy: "Look at what the check asks, and at what the logs say meanwhile.",
      };
    case "no_command":
      return {
        why:
          command === null
            ? "A command it runs, or a library that one needs, isn't in its image."
            : `${command} isn't in its image.`,
        remedy: "Look at its start command, under Configuration, Advanced.",
      };
    case "not_executable":
      return {
        why: command === null ? "A command it runs can't be run." : `${command} can't be run.`,
        remedy: "That file isn't executable, or whoever the container runs as may not run it.",
      };
    case "processor":
      return {
        why: "It stopped on an instruction the processor refused.",
        remedy:
          "Its image may be made for a newer processor than this server's, or than the one its virtual machine shows.",
      };
    case "finished":
      return {
        why: "Its program came to its end, without an error.",
        remedy: "A service has to go on running: give it a start command that does.",
      };
    default:
      return null;
  }
}

/**
 * Why a program that had to go on running ended, and what to do about it, in English. Null when Docker's own words
 * say as much.
 */
export function describeEnding(
  ending: Pick<LastEnd, "reason" | "memoryLimitBytes" | "command" | "shortOfMemory">,
): Told | null {
  const told = toldOf(ending);
  if (!ending.shortOfMemory) {
    return told;
  }
  const short = "Linux had stopped one of its programs for lack of memory since it started.";
  return told === null
    ? { why: short, remedy: MORE_MEMORY }
    : { why: `${told.why} ${short}`, remedy: told.remedy };
}

/**
 * When each task that fell did. A Docker that restarts can date them all of that moment: one that has had a next one
 * in its place had ended by the time that one was made.
 */
function fallenAt(tasks: readonly TaskInfo[]): Array<{ task: TaskInfo; at: number }> {
  return tasks.filter(hasFallen).map((task) => {
    const next = tasks
      .filter((other) => other.slot === task.slot && madeAt(other) > madeAt(task))
      .map(madeAt);
    return { task, at: Math.min(Date.parse(task.updatedAt), ...next) };
  });
}

/**
 * How long ago a service last stopped, when one of its places has had to be filled again and again since
 * the service last changed. Null when none has.
 */
export function stoppedAgo(tasks: readonly TaskInfo[], changedAt: number, now: number): number | null {
  const ends = new Map<number | null, number[]>();
  for (const { task, at } of fallenAt(tasks)) {
    if (at >= changedAt && now - at < RESTARTS.withinMs) {
      ends.set(task.slot, [...(ends.get(task.slot) ?? []), at]);
    }
  }
  const last = Math.max(...[...ends.values()].filter((times) => times.length >= RESTARTS.count).flat());
  return now - last < RESTARTS.holdsMs ? Math.max(0, now - last) : null;
}

/**
 * How a service last ended by itself since it last changed, or what keeps it from starting, for whoever looks at it.
 * One that runs again only says so while it keeps ending, or for what it can lack again tomorrow. A Compose stack
 * has no such tasks.
 */
export async function lastEndOf(
  deps: Pick<AppDeps, "docker" | "now" | "db" | "secrets" | "logger">,
  { projectName, name }: Pick<ServiceRecord, "projectName" | "name">,
  live: LiveState,
): Promise<LastEnd | null> {
  const qualified = qualifiedName(projectName, name);
  const service = live?.services.get(qualified);
  const wanted = service?.spec.Mode?.Replicated?.Replicas ?? 0;
  if (live === null || service === undefined || wanted === 0) {
    return null;
  }
  const changedAt = Date.parse(service.updatedAt);
  const tasks = live.tasks.get(qualified) ?? [];
  const before = new Set(fallenAt(tasks).flatMap(({ task, at }) => (at < changedAt ? [task] : [])));
  const last = lastInTrouble(
    tasks.filter((task) => !before.has(task)),
    wanted,
  );
  if (last === undefined) {
    return null;
  }
  const ending = await endingOf(deps, last);
  if (Date.parse(ending.at) < changedAt) {
    return null;
  }
  const again = stoppedAgo(tasks, changedAt, deps.now()) !== null;
  const isOver =
    tasks.filter(isRunning).length >= wanted &&
    !again &&
    !(
      (LASTING.has(ending.reason) || ending.shortOfMemory) &&
      deps.now() - Date.parse(ending.at) < LASTING_MS
    );
  if (isOver) {
    return null;
  }
  const { command, said } = ending;
  if (command === null && said === null) {
    return { ...ending, again };
  }
  // A start command written in one piece is named whole, with whatever it was given.
  const redactor = serviceRedactor(
    deps,
    { projectName, serviceName: name },
    service.spec.TaskTemplate.ContainerSpec.Env ?? [],
  );
  // Cut once the secrets are out: the first half of one would not be known for what it is.
  return {
    ...ending,
    command: command && redactor.apply(command).slice(0, MAX_SHOWN),
    said: said && readable(said, redactor).slice(0, MAX_SHOWN),
    again,
  };
}
