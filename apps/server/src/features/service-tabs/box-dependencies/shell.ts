import { Readable } from "node:stream";
import type { AppDeps } from "../../../core/context";
import { runInWorkspace, type WorkspaceRun, type WorkspaceRunOptions } from "../../box/workspace-run";
import type { ServiceTarget } from "../../services/service";
import { despiteTheNetwork } from "./network";

const FILE_TIMEOUT_MS = 60_000;
const READ_TIMEOUT_MS = 5 * 60_000;
/** Building a package from source, or fetching a large site's packages over a slow line. */
const CHANGE_TIMEOUT_MS = 30 * 60_000;
/** The largest manifest or lock file that is read, and so the largest that can be put back. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;

/** The exit code of a process the kernel killed, which in a container means it ran out of memory. */
const KILLED = 137;

/**
 * What a manager does for somebody at a keyboard and not here: drawing, wrapping its lines, saying there
 * is a newer version of itself. Composer sets itself a memory limit too, which a large site goes past:
 * the box has its own. And a box has it stop at a patch that no longer applies, where here it goes on to
 * the end: what it said of each patch is read, and decides whether the update is kept.
 */
const ENVIRONMENT = [
  "NO_COLOR=1",
  "FORCE_COLOR=0",
  "COLUMNS=500",
  "npm_config_update_notifier=false",
  "COMPOSER_MEMORY_LIMIT=-1",
  "COMPOSER_EXIT_ON_PATCH_FAILURE=",
];

/** A folder of a box's workspace, as its package manager sees it. */
export interface ProjectShell {
  readonly folder: string;
  /** Which of the manager's lock files this project has. */
  readonly lock: string;
  /** Runs a command whose answer, on its standard output, is read. */
  ask(command: string[]): Promise<WorkspaceRun>;
  /** The same for a command that says what it has to say on either output: `tail` has the lines of both. */
  listen(command: string[]): Promise<WorkspaceRun>;
  /** Runs a command whose progress goes to the Action's log. */
  run(command: string[], observe?: (line: string) => void): Promise<WorkspaceRun>;
  /** A file of the project, or null when it has none. */
  read(file: string): Promise<Buffer | null>;
  write(file: string, content: Buffer): Promise<void>;
}

export interface ShellOptions {
  signal: AbortSignal;
  log: (line: string) => void;
}

/** A text file of the project, empty when it has none. */
export const textOf = async (shell: Pick<ProjectShell, "read">, file: string): Promise<string> =>
  (await shell.read(file))?.toString("utf8") ?? "";

/** Whether the process was killed, which only says so through its exit code. */
export const wasKilled = (run: Pick<WorkspaceRun, "exitCode">): boolean => run.exitCode === KILLED;

export function projectShell(
  deps: AppDeps,
  target: ServiceTarget,
  project: { folder: string; lock: string },
  { signal, log }: ShellOptions,
): ProjectShell {
  const { folder, lock } = project;
  const start = (command: string[], options: Omit<WorkspaceRunOptions, "signal">) =>
    despiteTheNetwork(
      () => runInWorkspace(deps, target, { command, folder, env: ENVIRONMENT }, { signal, ...options }),
      { signal, log },
    );
  return {
    folder,
    lock,
    ask: (command) => start(command, { timeoutMs: READ_TIMEOUT_MS }),
    listen: (command) => start(command, { timeoutMs: READ_TIMEOUT_MS, onLine: () => {} }),
    run: (command, observe) =>
      start(command, {
        timeoutMs: CHANGE_TIMEOUT_MS,
        onLine: (line) => {
          observe?.(line);
          log(`  ${line}`);
        },
      }),
    read: async (file) => {
      const { exitCode, stdout, truncated } = await runInWorkspace(
        deps,
        target,
        { command: ["cat", file], folder },
        { signal, timeoutMs: FILE_TIMEOUT_MS, maxOutputBytes: MAX_FILE_BYTES },
      );
      if (truncated) {
        throw new Error(`${file} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
      }
      return exitCode === 0 ? stdout : null;
    },
    write: async (file, content) => {
      const { exitCode, tail } = await runInWorkspace(
        deps,
        target,
        // In place, so the file keeps its owner and its rights.
        { command: ["sh", "-c", 'cat > "$1"', "sh", file], folder, stdin: Readable.from([content]) },
        { signal, timeoutMs: FILE_TIMEOUT_MS },
      );
      if (exitCode !== 0) {
        throw new Error(`${file} could not be written: ${tail.at(-1) ?? "no reason given"}`);
      }
    },
  };
}
