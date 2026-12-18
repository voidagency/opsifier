import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { type ToolResult, ToolTimeoutError } from "../../../core/tools";
import type { Redactor } from "../../../core/tools/redact";
import { dockerCliEnv } from "../source/build/environment";

const MINUTE_MS = 60_000;

/** Stopping the Docker CLI leaves the container it started running: it goes too. */
async function removeContainer(deps: AppDeps, container: string): Promise<void> {
  await deps.tools
    .run({
      command: "docker",
      args: ["rm", "--force", container],
      env: dockerCliEnv(deps),
      timeoutMs: MINUTE_MS,
    })
    .catch(() => undefined);
}

export interface DockerCommand {
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
  timeoutMs: number;
  /** The container it starts, removed when the command is cut short. */
  container?: string;
  redact?: Redactor;
}

/** Runs the Docker CLI to its end, its output in the Action's log. */
export async function runDocker(
  deps: AppDeps,
  ctx: ActionContext,
  { args, env = dockerCliEnv(deps), timeoutMs, container, redact }: DockerCommand,
): Promise<ToolResult> {
  try {
    return await deps.tools.run({
      command: "docker",
      args,
      env,
      signal: ctx.signal,
      timeoutMs,
      onLine: ctx.log,
      redact,
    });
  } catch (error) {
    if (container !== undefined) {
      await removeContainer(deps, container);
    }
    if (error instanceof ToolTimeoutError) {
      throw new Error(`This step ran out of time after ${Math.round(timeoutMs / MINUTE_MS)} minutes.`);
    }
    throw error;
  }
}

/** What an exit code says of a program that had no time to say it itself. */
export const endedWith = (exitCode: number): string =>
  exitCode === 137 ? "stopped by the server, most likely for lack of memory" : `exit code ${exitCode}`;

/** What went wrong, without the trail through a program's code that follows it. The log has it all. */
export function withoutTrail(text: string): string {
  const lines = text.split("\n");
  const trail = lines.findIndex((line) => /^\s+at\s/.test(line));
  return (trail > 0 ? lines.slice(0, trail) : lines).join("\n").trim();
}

/** The end of what a program said, for an error message. */
export const lastWords = (tail: readonly string[]): string =>
  tail
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .slice(-4)
    .join(" ");
