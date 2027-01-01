import { z } from "zod";
import { dateThere, dayThere, isDate, isDayStart } from "./days";
import { outsideProgramState } from "./outside-deliveries";
import { outsidePath } from "./outside-sites";
import { timeZoneName } from "./service-tabs/scripts";

/**
 * What the access log of a site elsewhere says of some days, in numbers. The log never comes here: the program on the
 * server of the site has its lines read there, by a command that somebody wrote, and counts them. What it sends says
 * nothing of who came.
 */

/** How many days one count goes over at most, and how many addresses it counts one by one. */
export const MAX_OUTSIDE_LOG_DAYS = 31;
export const MAX_OUTSIDE_LOG_PATHS = 50;
/** How many moments can be left out of it. */
export const MAX_OUTSIDE_LOG_GAPS = 20;
/** How many of the addresses that were not found it names, those most asked for. */
export const MAX_OUTSIDE_LOG_MISSING = 30;
/** How many counts of one site are kept. The oldest go first. */
export const KEPT_OUTSIDE_LOG_COUNTS = 20;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** A year that was typed with two digits is one of long ago, and no log goes back that far. */
const isLongAgo = (at: string): boolean => at < "2000";

/** To the second, as a log has it. */
const moment = z.iso
  .datetime({ offset: true, error: "Write it like 2027-01-31T08:00:00Z" })
  .transform((value) => new Date(Math.floor(Date.parse(value) / 1000) * 1000).toISOString())
  .refine((at) => !isLongAgo(at), "Write the year with its four digits");

/** Where a count begins or ends: a whole day in its time zone, or a moment. */
const edge = z.string("Required").transform((value, context) => {
  const at = isDate(value) && !isLongAgo(value) ? value : moment.safeParse(value).data;
  if (at === undefined) {
    const message = "Write a day like 2027-01-31, or a moment like 2027-01-31T08:00:00Z";
    context.addIssue({ code: "custom", message });
  }
  return at ?? value;
});

/** One that is no time at all is refused for that alone. */
const isBackwards = ({ from, until }: { from: string; until: string }): boolean =>
  Date.parse(from) >= Date.parse(until);

const span = z
  .strictObject({ from: moment, until: moment })
  .refine((given) => !isBackwards(given), { path: ["until"], message: "This has to come after the start" });

/**
 * What follows a `?` can hold what a visitor typed, so nothing there is read. Nor can all that begin with some letters
 * be counted: one letter after the other, that would tell an address that opens something to whoever has it there.
 */
const countedPath = outsidePath
  .refine((path) => !path.includes("?"), "Leave out the ? and what follows it, which is never read")
  .refine((path) => !/[^/]\*|\*./.test(path), "A * only goes at the end, after a /")
  // As browsers send the codes of an address, and a log has them.
  .transform((path) => path.replace(/%[0-9a-f]{2}/gi, (code) => code.toUpperCase()));

/** POST /api/v1/outside-sites/{site}/log-counts */
export const outsideLogRequest = z
  .strictObject({
    from: edge,
    /** A day that is given here is counted to its end. */
    until: edge,
    /** Whose days these are: each of them begins at midnight there. */
    timeZone: timeZoneName.default("UTC"),
    /** What is left out, such as the minutes a new version took to be put online. */
    except: z.array(span).max(MAX_OUTSIDE_LOG_GAPS, `At most ${MAX_OUTSIDE_LOG_GAPS}`).default([]),
    /** Addresses to count one by one. One that ends with a slash and a `*` stands for all that is under it. */
    paths: z.array(countedPath).max(MAX_OUTSIDE_LOG_PATHS, `At most ${MAX_OUTSIDE_LOG_PATHS}`).default([]),
    /** Only what one program asked for, by a word of the name it gives, such as `Googlebot`. */
    agent: z
      .string()
      .trim()
      .min(1, "Required")
      .max(60, "This is too long")
      .regex(/^[A-Za-z0-9 ._/+-]+$/, "Use letters, digits, spaces, dots, dashes, slashes and pluses")
      .nullable()
      .default(null),
    /** A ticket, or anything else that says why. */
    note: z.string().trim().max(200, "This is too long").nullable().default(null),
  })
  .transform(({ from, until, ...asked }, context) => {
    const { timeZone, paths } = asked;
    const refuse = (path: (string | number)[], message: string) =>
      context.addIssue({ code: "custom", path, message });
    const begins = isDate(from) ? dayThere(from, timeZone).begins : Date.parse(from);
    const ends = isDate(until) ? dayThere(until, timeZone).ends : Date.parse(until);
    if (begins >= ends) {
      refuse(["until"], "This has to come after the start");
      // Somewhat more, for a month in which the clocks go back: by two hours, where they do the most.
    } else if (ends - begins > MAX_OUTSIDE_LOG_DAYS * DAY_MS + 2 * HOUR_MS) {
      refuse(["until"], `At most ${MAX_OUTSIDE_LOG_DAYS} days`);
    }
    for (const [index, path] of paths.entries()) {
      if (paths.indexOf(path) !== index) {
        refuse(["paths", index], "This is there twice");
      }
    }
    const isWhole = isDayStart(begins, timeZone) && isDayStart(ends, timeZone);
    return {
      from: new Date(begins).toISOString(),
      until: new Date(ends).toISOString(),
      dates: isWhole ? { first: dateThere(begins, timeZone), last: dateThere(ends - 1, timeZone) } : null,
      ...asked,
    };
  });
export type OutsideLogRequest = z.input<typeof outsideLogRequest>;

/** How many answers there were of each code, such as `{ "200": 1520, "404": 12 }`. */
const answers = z.record(z.string().regex(/^[1-5]\d\d$/), z.int().positive());
export type OutsideAnswers = z.infer<typeof answers>;

export const outsideLogNumbers = z.object({
  /** How many lines the command gave, and how many of them were those of an access log. */
  lines: z.int().nonnegative(),
  read: z.int().nonnegative(),
  /** The first and the last time in the whole log, whatever was asked for. */
  first: z.iso.datetime(),
  last: z.iso.datetime(),
  /** Each day, or the part of one that was asked for. `seen`: its lines in the log, whoever they are about. */
  days: z.array(
    z.object({
      date: z.iso.date(),
      from: z.iso.datetime(),
      until: z.iso.datetime(),
      seen: z.int().nonnegative(),
      answers,
    }),
  ),
  /** The addresses that were asked about, with one entry for each of `days`. */
  paths: z.array(z.object({ path: z.string(), days: z.array(answers) })),
  /** The addresses that were not found most often, and how many times others weren't. */
  missing: z.array(z.object({ path: z.string(), count: z.int().positive() })),
  others: z.int().nonnegative(),
});
export type OutsideLogNumbers = z.infer<typeof outsideLogNumbers>;

export const outsideLogReason = z.enum([
  "not_there",
  "no_news",
  "interrupted",
  "command_failed",
  "nothing",
  "not_a_log",
  "no_agent",
  "cut",
  "cancelled",
  "panel_stopped",
]);
export type OutsideLogReason = z.infer<typeof outsideLogReason>;

export const outsideLogCount = z.object({
  /** That of its Action. */
  id: z.string(),
  status: z.enum(["running", "counted", "failed"]),
  /** Why there are no numbers. */
  reason: outsideLogReason.nullable(),
  /** The values its sentence needs. */
  params: z.record(z.string(), z.union([z.string(), z.number()])),
  from: z.iso.datetime(),
  until: z.iso.datetime(),
  /** The first and the last of its days in that time zone. Null when it begins or ends in the middle of one. */
  dates: z.object({ first: z.iso.date(), last: z.iso.date() }).nullable(),
  timeZone: z.string(),
  except: z.array(z.object({ from: z.iso.datetime(), until: z.iso.datetime() })),
  agent: z.string().nullable(),
  paths: z.array(z.string()),
  note: z.string().nullable(),
  askedBy: z.string(),
  at: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
  numbers: outsideLogNumbers.nullable(),
});
export type OutsideLogCount = z.infer<typeof outsideLogCount>;

export const outsideLogQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(KEPT_OUTSIDE_LOG_COUNTS).default(KEPT_OUTSIDE_LOG_COUNTS),
});

/** GET /api/v1/outside-sites/{site}/log-counts */
export const outsideLogCountList = z.object({
  /** Null until somebody writes a program for this site. It `counts` when it has a step for it. */
  program: outsideProgramState.nullable(),
  /** The newest first. */
  counts: z.array(outsideLogCount),
});
export type OutsideLogCountList = z.infer<typeof outsideLogCountList>;

/** The numbers of several days, or of several addresses, put together. */
export function addAnswers(all: readonly OutsideAnswers[]): OutsideAnswers {
  const sum: OutsideAnswers = {};
  for (const one of all) {
    for (const [code, count] of Object.entries(one)) {
      sum[code] = (sum[code] ?? 0) + count;
    }
  }
  return sum;
}

/** The codes there are in these numbers, the smallest first. */
export const codesOf = (all: readonly OutsideAnswers[]): string[] =>
  Object.keys(addAnswers(all)).sort((a, b) => Number(a) - Number(b));
