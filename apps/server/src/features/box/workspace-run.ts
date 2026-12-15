import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { BOX_WORKSPACE_PATH } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { DockerDriverError, type ExecOptions, type ExecSession } from "../../core/docker";
import { conflict } from "../../core/errors";
import { runBinaryExec } from "../backups/exec-stream";
import { qualifiedName } from "../services/compile";
import type { ServiceTarget } from "../services/service";

/**
 * Enters the folder, then becomes the program: its signals and its exit code stay its own. What it writes
 * gets the usual rights: a process started in a container takes its mask from the Docker daemon, and one
 * started by hand may have none.
 */
const ENTER_AND_RUN = 'umask 022 && cd "$1" && shift && exec "$@"';
/** How long a program that was stopped gets to be gone. Docker's driver kills it after a second. */
const ENDING_MS = 5000;
const ENDING_POLL_MS = 50;
const DEFAULT_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_LINE_CHARS = 2000;
/** Enough for the longest list that is read from here: what an update would move in a large project. */
const TAIL_LINES = 5000;

export interface WorkspaceCommand {
  command: string[];
  /** Relative to the workspace, where `.` is the workspace itself. */
  folder?: string;
  env?: string[];
  stdin?: Readable | string | null;
}

export interface WorkspaceRunOptions {
  signal?: AbortSignal;
  timeoutMs: number;
  /** Given each line of both outputs as it comes. Without it, stdout is collected instead. */
  onLine?: (line: string) => void;
  /** Receives stdout as it comes, in place of collecting it. Never ended here. */
  stdout?: Writable;
  /** Past this much of a collected stdout, the rest is dropped and `truncated` says so. */
  maxOutputBytes?: number;
}

export interface WorkspaceRun {
  exitCode: number | null;
  /** Empty when the lines or the bytes went somewhere else. */
  stdout: Buffer;
  truncated: boolean;
  /** The last lines of what it said: stderr, and stdout too when that came as lines. */
  tail: readonly string[];
}

/** One line of a program's output as it can be shown: no colours, no cursor moves, no control characters. */
export function readableLine(line: string): string {
  // A progress bar rewrites its line: what it ends on is what it says. The one at the very end is only
  // the other way to end a line.
  const whole = line.replace(/\r+$/, "");
  const shown = whole.slice(whole.lastIndexOf("\r") + 1);
  const text = Array.from(stripVTControlCharacters(shown), (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || (code >= 0x7f && code < 0xa0) ? " " : char;
  }).join("");
  return text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}…` : text.trimEnd();
}

/** Keeps the start of an output, up to a limit, however much of it there is. */
class Collector extends Writable {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  constructor(private readonly limit: number) {
    super();
  }

  override _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    const room = this.limit - this.size;
    if (chunk.length > room) {
      this.truncated = true;
    }
    if (room > 0) {
      const kept = chunk.subarray(0, room);
      this.chunks.push(kept);
      this.size += kept.length;
    }
    callback();
  }

  bytes(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

/** Cuts an output into lines. Of one that never ends, only the start is kept. */
class LineCutter extends Writable {
  private readonly decoder = new TextDecoder();
  private partial = "";

  constructor(private readonly onLine: (line: string) => void) {
    super();
  }

  override _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    const lines = (this.partial + this.decoder.decode(chunk, { stream: true })).split("\n");
    this.partial = (lines.pop() ?? "").slice(0, MAX_LINE_CHARS * 4);
    for (const line of lines) {
      this.onLine(line);
    }
    callback();
  }

  flush(): void {
    if (this.partial !== "") {
      this.onLine(this.partial);
      this.partial = "";
    }
  }
}

/**
 * Waits for a program that was stopped to be gone. Being told to stop is not having stopped, and what
 * comes next may be to put back the very files it was writing.
 */
async function untilGone({ docker }: Pick<AppDeps, "docker">, { id }: ExecSession): Promise<void> {
  const deadline = Date.now() + ENDING_MS;
  while (id !== undefined && Date.now() < deadline) {
    const state = await docker.inspectExec(id).catch(() => null);
    if (state === null || !state.running) {
      return;
    }
    await sleep(ENDING_POLL_MS);
  }
}

/**
 * Runs a program in a box's workspace, as the box's own user and with the box's own variables. It sees
 * exactly what a person sees in the console, and nothing of the panel: the workspace is the box's, and so
 * is whatever a program in it answers. Throws when there is no running box, when the time is up and when
 * the Action is cancelled, never for what the program itself did.
 */
export async function runInWorkspace(
  deps: Pick<AppDeps, "docker">,
  target: ServiceTarget,
  { command, folder = ".", env, stdin = null }: WorkspaceCommand,
  options: WorkspaceRunOptions,
): Promise<WorkspaceRun> {
  const tail: string[] = [];
  const say = (line: string) => {
    const text = readableLine(line);
    if (text.trim() === "") {
      return;
    }
    tail.push(text);
    if (tail.length > TAIL_LINES) {
      tail.shift();
    }
    options.onLine?.(text);
  };
  const collector = new Collector(options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES);
  const cutter = new LineCutter(say);
  const directory = folder === "." ? BOX_WORKSPACE_PATH : `${BOX_WORKSPACE_PATH}/${folder}`;
  let session: ExecSession | undefined;
  const execAttach = async (exec: ExecOptions): Promise<ExecSession> => {
    session = await deps.docker.execAttach(exec);
    return session;
  };

  try {
    const { exitCode } = await runBinaryExec({
      docker: { execAttach },
      service: qualifiedName(target.projectName, target.serviceName),
      plan: { command: ["sh", "-c", ENTER_AND_RUN, "sh", directory, ...command], env },
      stdin: typeof stdin === "string" ? Readable.from([Buffer.from(stdin)]) : stdin,
      stdout: options.stdout ?? (options.onLine === undefined ? collector : cutter),
      onStderr: say,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
    cutter.flush();
    return { exitCode, stdout: collector.bytes(), truncated: collector.truncated, tail };
  } catch (error) {
    if (session !== undefined) {
      await untilGone(deps, session);
    }
    if (error instanceof DockerDriverError && (error.statusCode === 409 || error.statusCode === 404)) {
      throw conflict("box_not_running", "This box is not running. Deploy or start it first.");
    }
    throw error;
  }
}
