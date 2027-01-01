import type { DeploySettings } from "@opsifier/contract";
import type { SwarmServiceSpec } from "../../../core/docker";

const NANOS_PER_SECOND = 1_000_000_000;
const RESTART_DELAY_NANOS = 5 * NANOS_PER_SECOND;
const MONITOR_NANOS = 5 * NANOS_PER_SECOND;

/**
 * Whatever it ended with: many servers and workers leave with 0 when they are asked to stop or have run
 * for as long as they were told, and one that isn't started again is a site that is down.
 */
export const RESTART_POLICY = { Condition: "any" as const, Delay: RESTART_DELAY_NANOS, MaxAttempts: 0 };

export interface DeployInput {
  settings: DeploySettings;
  /** Stopped services run no replicas. */
  stopped: boolean;
  /** Docker's counter: raising it rolls the tasks even when nothing else changed. */
  forceUpdate: number;
  /** Two tasks can't run side by side, whatever the settings ask: the one that runs has to stop first. */
  oneAtATime?: boolean;
  /** The network of its project leads nowhere. */
  closedNetwork?: boolean;
}

/**
 * What lets a program write its packets itself, down to the machine that gets them. Docker gives it to every
 * container. On a closed network, one could be handed to the proxy and be for somebody else: the proxy has a way
 * out, and its kernel would pass it on. So nothing there has it, unless an administrator gave it by its name.
 */
export const RAW_PACKETS = "NET_RAW";

export interface CompiledDeploy {
  container: Pick<SwarmServiceSpec["TaskTemplate"]["ContainerSpec"], "Command" | "Args"> &
    Record<string, unknown>;
  task: Pick<SwarmServiceSpec["TaskTemplate"], "RestartPolicy" | "ForceUpdate"> & Record<string, unknown>;
  Mode: NonNullable<SwarmServiceSpec["Mode"]>;
  UpdateConfig: Record<string, unknown>;
  RollbackConfig: Record<string, unknown>;
}

const rollingUpdate = (order: "start-first" | "stop-first") => ({
  Parallelism: 1,
  FailureAction: "pause",
  Monitor: MONITOR_NANOS,
  MaxFailureRatio: 0,
  Order: order,
});

/** What only a shell can act on, unquoted: expansions, pipes, lists, redirections, globs, comments. */
const SHELL_SYNTAX = /[$`\\|&;<>()*?[\]#~\n]/;
/** What a shell still acts on inside double quotes. Inside single quotes, nothing is special. */
const SHELL_SYNTAX_IN_DOUBLE_QUOTES = /[$`\\]/;
/** Words a shell answers itself: there is no program of that name to run without one. */
const SHELL_BUILTINS = new Set([
  ".",
  ":",
  "cd",
  "eval",
  "exec",
  "export",
  "set",
  "source",
  "trap",
  "ulimit",
  "umask",
  "unset",
  "wait",
]);

/** The words of a plain command, or null when it needs a shell to mean what it says. */
function plainCommandWords(command: string): string[] | null {
  const words: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  for (const character of command) {
    if (quote !== null) {
      if (character === quote) {
        quote = null;
      } else if (quote === '"' && SHELL_SYNTAX_IN_DOUBLE_QUOTES.test(character)) {
        return null;
      } else {
        word = (word ?? "") + character;
      }
    } else if (SHELL_SYNTAX.test(character)) {
      return null;
    } else if (character === '"' || character === "'") {
      quote = character;
      word = word ?? "";
    } else if (/\s/.test(character)) {
      if (word !== null) {
        words.push(word);
        word = null;
      }
    } else {
      word = (word ?? "") + character;
    }
  }
  if (word !== null) {
    words.push(word);
  }
  const [first] = words;
  return quote !== null || first === undefined || first.includes("=") || SHELL_BUILTINS.has(first)
    ? null
    : words;
}

/**
 * A plain command runs as what it is, so it needs nothing the image doesn't have and the stop signal
 * reaches it. A shell sits in between only for a command that needs one to mean what it says, where
 * it becomes PID 1 and the image has to have one.
 */
function commandFields(command: string): Pick<CompiledDeploy["container"], "Command" | "Args"> {
  const words = plainCommandWords(command);
  return words === null ? { Command: ["/bin/sh"], Args: ["-c", command] } : { Command: words };
}

function containerOptions(settings: DeploySettings, closedNetwork: boolean): CompiledDeploy["container"] {
  const closes = closedNetwork && !settings.capAdd.includes(RAW_PACKETS);
  const capDrop = [...new Set([...settings.capDrop, ...(closes ? [RAW_PACKETS] : [])])];
  return {
    Init: settings.tiniInit,
    StopGracePeriod: settings.stopGraceSeconds * NANOS_PER_SECOND,
    ...(settings.stopSignal === null ? {} : { StopSignal: settings.stopSignal }),
    ...(settings.command === null ? {} : commandFields(settings.command)),
    ...(settings.capAdd.length > 0 ? { CapabilityAdd: [...settings.capAdd] } : {}),
    ...(capDrop.length > 0 ? { CapabilityDrop: capDrop } : {}),
    ...(Object.keys(settings.sysctls).length > 0 ? { Sysctls: { ...settings.sysctls } } : {}),
    ...(settings.groups.length > 0 ? { Groups: [...settings.groups] } : {}),
  };
}

export function compileDeploy({
  settings,
  stopped,
  forceUpdate,
  oneAtATime = false,
  closedNetwork = false,
}: DeployInput): CompiledDeploy {
  return {
    container: containerOptions(settings, closedNetwork),
    task: {
      RestartPolicy: RESTART_POLICY,
      LogDriver: { Name: "json-file", Options: { "max-file": "3", "max-size": "10m" } },
      ForceUpdate: forceUpdate,
    },
    Mode: { Replicated: { Replicas: stopped ? 0 : settings.replicas } },
    UpdateConfig: rollingUpdate(settings.zeroDowntime && !oneAtATime ? "start-first" : "stop-first"),
    RollbackConfig: rollingUpdate("stop-first"),
  };
}
