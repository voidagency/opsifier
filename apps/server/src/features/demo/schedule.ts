import type { DemoConfig } from "../../core/config";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The next time, strictly after `now`, that a demonstration stops to start again from nothing. */
export function nextDemoReset(now: number, at: DemoConfig["resetAt"]): Date {
  const today = new Date(now);
  const time = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), at.hour, at.minute);
  return new Date(time > now ? time : time + DAY_MS);
}
