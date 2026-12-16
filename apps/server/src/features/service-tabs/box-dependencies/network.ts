import { setTimeout as sleep } from "node:timers/promises";
import type { WorkspaceRun } from "../../box/workspace-run";

/**
 * A package manager asks a registry again by itself, and a program that a package runs to install itself
 * often does not. One name that did not resolve for a second is then a failed update.
 */

/** How long before each new try. After the last one, what it says is the answer. */
export const RETRY_DELAYS_MS: readonly number[] = [5000, 20_000];
/** An answer to read can be long, and full of other people's words. An error in place of one is short. */
const MAX_ERROR_CHARS = 4000;

/** What programs say when the network let them down, and not when a server told them no. */
const LET_DOWN = [
  /\b(?:EAI_AGAIN|ETIMEDOUT|ESOCKETTIMEDOUT|ERR_SOCKET_TIMEOUT|ECONNRESET|UND_ERR_SOCKET|UND_ERR_[A-Z]+_TIMEOUT)\b/,
  /socket hang up/i,
  /\bcurl(?: error |: \()(?:6|7|28|35|52|56)\b/i,
  /temporary failure in name resolution/i,
  // The same from PHP, in the words of the box's own C library.
  /getaddrinfo (?:for \S+ )?failed: try again/i,
  /failed to lookup address information: try again/i,
  /connection reset by peer/i,
  /(?:connection|operation) timed out/i,
];

const isLetDown = (text: string): boolean => LET_DOWN.some((pattern) => pattern.test(text));

/** The line that says the network failed. Null when none does. */
export function networkFailureIn(lines: readonly string[]): string | null {
  // Without the branches pnpm draws in front of an error's lines.
  const said = lines.map((line) => line.replace(/^[\s│├╰─▶×]+/, "").trim());
  return (
    said.find(isLetDown) ??
    // Folded, it starts on one line and ends on the next.
    said.map((line, index) => `${line} ${said[index + 1] ?? ""}`.trim()).find(isLetDown) ??
    null
  );
}

const linesOf = ({ stdout, tail }: WorkspaceRun): string[] => [
  ...tail,
  ...(stdout.length > MAX_ERROR_CHARS ? [] : stdout.toString("utf8").split("\n")),
];

/** Runs a command again when it failed for want of a network, and gives its last answer. */
export async function despiteTheNetwork(
  start: () => Promise<WorkspaceRun>,
  { signal, log }: { signal: AbortSignal; log: (line: string) => void },
  delays: readonly number[] = RETRY_DELAYS_MS,
): Promise<WorkspaceRun> {
  for (const delay of delays) {
    const run = await start();
    const failure = run.exitCode === 0 ? null : networkFailureIn(linesOf(run));
    if (failure === null) {
      return run;
    }
    log(`  The network failed: ${failure}`);
    log(`  Trying again in ${delay / 1000} seconds`);
    await sleep(delay, undefined, { signal });
  }
  return start();
}
