import { setTimeout as sleep } from "node:timers/promises";
import type { ApiError } from "@opsifier/contract";
import { Undone, type Work } from "./work";

type Refusal = ApiError["error"];

export const timing = {
  /** Between two requests for a copy on a server that is busy. */
  againMs: 30_000,
  /** How long one that is busy is waited for, before its project is left for later. */
  patienceMs: 30 * 60_000,
};

const NO_ROOM: ReadonlySet<string> = new Set(["capacity_exceeded", "node_capacity_exceeded"]);
export const isWithoutRoom = (refusal: Refusal | undefined): boolean =>
  refusal !== undefined && NO_ROOM.has(refusal.code);

/** Whether it is the disk that is over its limit. Memory and processors are free again once their work is done. */
function isDiskFull({ params = {} }: Refusal): boolean {
  const [disk, limit] = [params.disk, params.diskLimit].map((figure) => Number.parseFloat(String(figure)));
  return disk !== undefined && limit !== undefined && disk >= limit;
}

/**
 * Waits for a server that has no room for a copy, one moment for each time it says so. A series never takes what the
 * projects that people use need: one that has none all along leaves its project for later.
 */
export function patienceFor(work: Work): (refusal: Refusal) => Promise<void> {
  let waited = 0;
  return async (refusal) => {
    if (isDiskFull(refusal) || waited >= timing.patienceMs) {
      throw new Undone(refusal.message);
    }
    if (waited === 0) {
      work.log(`Waiting for room. ${refusal.message}`);
    }
    await sleep(timing.againMs, undefined, { signal: work.signal });
    waited += timing.againMs;
  };
}
