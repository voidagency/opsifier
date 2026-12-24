import { setTimeout as sleep } from "node:timers/promises";
import type { AppDeps } from "../../core/context";
import { conflict } from "../../core/errors";
import { runInDatabase as runInContainer, SUCCESS_MARKER } from "../databases/exec";
import { standInContainer } from "./names";
import { privateNetworkOf } from "./network";
import { MET_SECONDS } from "./programs";

/** Shortened in tests. */
export const reachTiming = {
  /** How long two servers have to meet: the one that is hidden may look elsewhere first. */
  meetMs: 60_000,
  /** How long a service has to be reached, from the moment its server lets others in. */
  reachMs: 30_000,
  askEveryMs: 1_000,
};
const CONNECT_SECONDS = 5;

/** Opens a connection to the service a stand-in stands for, and closes it. The program is Debian's. */
const CONNECT = `exec 3<>"/dev/tcp/$TARGET/$PORT" && echo ${SUCCESS_MARKER}`;

/** Asks again and again until nothing is left to wait for, or time is up. Answers what is left. */
async function until<T>(
  waiting: readonly T[],
  limitMs: number,
  signal: AbortSignal,
  look: (waiting: readonly T[]) => Promise<T[]>,
): Promise<T[]> {
  const deadline = performance.now() + limitMs;
  let left = [...waiting];
  while (left.length > 0) {
    signal.throwIfAborted();
    left = await look(left);
    if (left.length === 0 || performance.now() >= deadline) {
      break;
    }
    await sleep(reachTiming.askEveryMs, undefined, { signal });
  }
  return left;
}

/**
 * Waits until this server has made sure of each of these others lately. Answers those it has not. A server
 * whose kernel can't do it says so at once.
 */
export async function meetOthers(
  deps: AppDeps,
  addresses: readonly string[],
  signal: AbortSignal,
): Promise<string[]> {
  const network = privateNetworkOf(deps);
  return until(addresses, reachTiming.meetMs, signal, async (waiting) => {
    const { seen, problem } = await network.read();
    if (problem?.code === "no_wireguard") {
      throw conflict(
        "no_wireguard",
        "This server's kernel has no WireGuard, so nothing on another server can be reached from it.",
      );
    }
    const met = new Set(
      seen.filter(({ secondsAgo }) => secondsAgo < MET_SECONDS).map(({ address }) => address),
    );
    return waiting.filter((address) => !met.has(address));
  });
}

/** Waits until each of these services of other servers answers the ones of this server. Answers the others. */
export async function reachOthers<T extends { id: string; port: number }>(
  deps: AppDeps,
  services: readonly T[],
  signal: AbortSignal,
): Promise<T[]> {
  return until(services, reachTiming.reachMs, signal, async (waiting) => {
    const reached = await Promise.all(
      waiting.map(({ id, port }) =>
        runInContainer(
          deps,
          standInContainer(id),
          {
            command: ["timeout", String(CONNECT_SECONDS), "bash", "-c", CONNECT],
            env: [`PORT=${port}`],
            containerId: standInContainer(id),
          },
          { signal, timeoutMs: (CONNECT_SECONDS + 5) * 1000 },
        ).then(
          ({ ok }) => ok,
          () => false,
        ),
      ),
    );
    return waiting.filter((_, index) => reached[index] !== true);
  });
}
