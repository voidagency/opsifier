import { z } from "zod";
import { nextCronOccurrence, parseCron } from "./cron";

/**
 * Whole days, where a time zone is. They are worked out on the panel: what a browser or a terminal knows of the clocks
 * of a country can be years old, and a day that begins an hour too late is a day with wrong numbers.
 */

const DAY_MS = 86_400_000;
const MIDNIGHT = parseCron("0 0 * * *");

/** When the next day begins there. Where the clocks skip midnight that day, its first minute. */
export const nextDay = (after: number, timeZone: string): number =>
  nextCronOccurrence(MIDNIGHT, after, timeZone) ?? after + DAY_MS;

/** Whether a day begins then. */
export const isDayStart = (at: number, timeZone: string): boolean => nextDay(at - 1000, timeZone) === at;

/** The date it is there, such as `2026-12-31`. */
export const dateThere = (at: number, timeZone: string): string =>
  new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeZone }).format(at);

export const isDate = (value: string): boolean => z.iso.date().safeParse(value).success;

/** When a date begins there, and when the next one does. */
export function dayThere(date: string, timeZone: string): { begins: number; ends: number } {
  // No zone is two days away from another: it begins at one of the next few midnights.
  let begins = nextDay(Date.parse(date) - 2 * DAY_MS, timeZone);
  while (dateThere(begins, timeZone) < date) {
    begins = nextDay(begins, timeZone);
  }
  return { begins, ends: nextDay(begins, timeZone) };
}
