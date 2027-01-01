import { z } from "zod";
import { projectName, wholeNumber } from "./common";
import { cronProblem, nextCronOccurrence, parseCron } from "./cron";
import { domainHost } from "./service-tabs/domains";

/**
 * A site that runs on somebody else's server, which the panel only looks at, as any visitor could. An
 * administrator says what to expect of it: pages that answer, addresses that don't, headers, a certificate, DNS
 * records. Each expectation has an answer of its own, and nothing is ever changed over there.
 */

/** How many sites one panel looks at, and how much is expected of each at most. */
export const MAX_OUTSIDE_SITES = 200;
export const MAX_OUTSIDE_EXPECTATIONS = 60;
/** How far back one site can be read: this many times that something changed. The oldest go first. */
export const MAX_OUTSIDE_READINGS = 400;
/** Between two readings that people or programs ask for of one site. */
export const OUTSIDE_WAIT_SECONDS = 60;
/** A schedule never asks more often than this: it is somebody else's server. */
export const OUTSIDE_MIN_MINUTES = 15;

const MAX_PATH = 512;
const MAX_TEXT = 200;

declare const URL: new (value: string, base?: string) => { origin: string; pathname: string; search: string };

/** What a browser would ask for once it has read this address, or null when it is not a path of the site. */
function asAsked(path: string): string | null {
  // Anything else than printable ASCII would be written another way on the wire.
  if (!/^\/[\x21-\x7e]*$/.test(path) || path.startsWith("//") || /[#"<>\\^`{|}]/.test(path)) {
    return null;
  }
  try {
    const url = new URL(path, "https://site.example");
    return url.origin === "https://site.example" ? url.pathname + url.search : null;
  } catch {
    return null;
  }
}

/** A path of the site, with what follows its `?` when that matters. */
export const outsidePath = z
  .string()
  .trim()
  .min(1, "Required")
  .max(MAX_PATH, "This is too long")
  .refine((value) => value.startsWith("/"), "Must start with /")
  .refine((value) => !value.startsWith("/") || asAsked(value) === value, "Write it as a browser asks for it");

const words = z.string().trim().min(1, "Required").max(MAX_TEXT, "This is too long");
const severalWords = z.array(words).max(10, "At most 10").default([]);

const headerName = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, "Required")
  .max(64, "This is too long")
  .regex(/^[a-z0-9-]+$/, "Use letters, digits and dashes");

/** `no_version`: it may be there, as long as it gives no version number away. */
export const outsideHeaderRule = z.enum(["present", "absent", "contains", "lacks", "no_version"]);
export type OutsideHeaderRule = z.infer<typeof outsideHeaderRule>;

export const outsideRecordType = z.enum(["A", "AAAA", "CNAME", "MX", "NS", "TXT", "CAA"]);
export type OutsideRecordType = z.infer<typeof outsideRecordType>;

export const outsideRecordRule = z.enum(["present", "absent", "contains", "lacks"]);
export type OutsideRecordRule = z.infer<typeof outsideRecordRule>;

/** A name of the DNS, some of which start with an underscore, such as `_dmarc.example.com`. */
const recordName = z
  .string()
  .trim()
  .toLowerCase()
  .max(253, "This is too long")
  .regex(
    /^(?=.*\.)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z0-9-]{2,63}$/,
    "Enter a full name such as example.com",
  );

const NEEDS_VALUE = new Set<string>(["contains", "lacks"]);

/** A value goes with the rules that compare one, and with no other. */
function valueFits(
  { rule, value }: { rule: string; value?: string | undefined },
  context: { addIssue: (issue: { code: "custom"; path: string[]; message: string }) => void },
): void {
  if (NEEDS_VALUE.has(rule) !== (value !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["value"],
      message: value === undefined ? "Say what to look for" : "This rule compares nothing",
    });
  }
}

export const outsideExpectation = z.discriminatedUnion("kind", [
  /** An address answers as it should, and says what it should. What it says is looked for in its source and its text. */
  z.strictObject({
    kind: z.literal("page"),
    path: outsidePath,
    status: z.int().min(200, "From 200 to 599").max(599, "From 200 to 599").default(200),
    contains: severalWords,
    lacks: severalWords,
  }),
  /** An address gives nothing to a visitor: refused, asked to sign in, or not found. */
  z.strictObject({ kind: z.literal("closed"), path: outsidePath }),
  /** An address sends visitors to another one: a path of the site, or a whole https address. */
  z.strictObject({
    kind: z.literal("redirect"),
    path: outsidePath,
    to: z
      .string()
      .trim()
      .min(1, "Required")
      .max(MAX_PATH, "This is too long")
      .refine(
        (value) =>
          value.startsWith("/") ? asAsked(value) === value : /^https:\/\/[\x21-\x7e]+$/.test(value),
        "Enter a path, or a full https address",
      ),
  }),
  /** A header of an answer, whatever its status: errors and redirects count too. */
  z
    .strictObject({
      kind: z.literal("header"),
      path: outsidePath,
      name: headerName,
      rule: outsideHeaderRule,
      value: words.optional(),
      /** Asked over plain http, where a site only sends elsewhere. */
      plain: z.boolean().default(false),
    })
    .superRefine(valueFits),
  /** Whoever comes over plain http is sent to https, or finds nothing there. */
  z.strictObject({ kind: z.literal("https_only") }),
  /** A certificate browsers accept, with this many days left at least. */
  z.strictObject({
    kind: z.literal("certificate"),
    days: z.int().min(1, "At least 1 day").max(90, "At most 90 days").default(14),
  }),
  z
    .strictObject({
      kind: z.literal("dns"),
      type: outsideRecordType,
      name: recordName,
      rule: outsideRecordRule,
      value: words.optional(),
    })
    .superRefine(valueFits),
]);
export type OutsideExpectation = z.infer<typeof outsideExpectation>;
export type OutsideExpectationInput = z.input<typeof outsideExpectation>;
export type OutsideExpectationKind = OutsideExpectation["kind"];

export const outsideExpectationKinds = [
  "page",
  "closed",
  "redirect",
  "header",
  "https_only",
  "certificate",
  "dns",
] as const satisfies readonly OutsideExpectationKind[];

/**
 * What an expectation is known by from one reading to the next. It says what is looked at, not what is hoped for,
 * except where several things are hoped for of one header or record: changing the words a page should hold goes on
 * with the same history.
 */
export function outsideExpectationKey(expectation: OutsideExpectation): string {
  switch (expectation.kind) {
    case "page":
    case "closed":
    case "redirect":
      return `${expectation.kind} ${expectation.path}`;
    case "header": {
      const { plain, path, name, rule, value } = expectation;
      return [
        "header",
        ...(plain ? ["http"] : []),
        path,
        name,
        rule,
        ...(value === undefined ? [] : [value]),
      ].join(" ");
    }
    case "dns": {
      const { type, name, rule, value } = expectation;
      return ["dns", type, name, rule, ...(value === undefined ? [] : [value])].join(" ");
    }
    default:
      return expectation.kind;
  }
}

/**
 * `held`: as expected. `broken`: it isn't. `unmeasured`: nobody can tell, because the site is down, turns the panel
 * away or shows a certificate browsers refuse. A site that doesn't answer never counts as put right.
 */
export const outsideState = z.enum(["held", "broken", "unmeasured"]);
export type OutsideState = z.infer<typeof outsideState>;

/** What was seen, in a word. {@link describeOutsideFinding} makes a sentence of it, with the values that go with it. */
export const outsideSeen = z.enum([
  // As expected.
  "answers",
  "closed",
  "walled",
  "goes",
  "header_fits",
  "to_https",
  "no_http",
  "http_refused",
  "certificate_valid",
  "record_fits",
  // Not as expected.
  "other_status",
  "text_missing",
  "text_found",
  "open",
  "open_elsewhere",
  "other_request",
  "goes_elsewhere",
  "goes_nowhere",
  "header_missing",
  "header_found",
  "header_differs",
  "header_version",
  "stays_on_http",
  "to_http",
  "certificate_ends",
  "certificate_ended",
  "certificate_too_early",
  "certificate_other_name",
  "certificate_untrusted",
  "certificate_chain",
  "record_missing",
  "record_found",
  "record_differs",
  // Nobody can tell.
  "site_down",
  "site_refuses",
  "site_certificate",
  "shut_out",
  "robot_check",
  "no_answer",
  "server_error",
  "leaves_site",
  "too_many_hops",
  "too_large",
  "dns_silent",
  "out_of_time",
]);
export type OutsideSeen = z.infer<typeof outsideSeen>;

export const outsideFinding = z.object({
  /** See {@link outsideExpectationKey}. */
  key: z.string(),
  kind: z.enum(outsideExpectationKinds),
  state: outsideState,
  seen: outsideSeen,
  /** The values the sentence needs. What came from the site is cut short, and is never more than text. */
  params: z.record(z.string(), z.union([z.string(), z.number()])),
});
export type OutsideFinding = z.infer<typeof outsideFinding>;

/** Everything one look at a site found, with one finding for each expectation, in their order. */
export interface OutsideLook {
  at: string;
  /** Whether each expectation could be measured. */
  complete: boolean;
  findings: OutsideFinding[];
}

/** One that is broken decides, then one that could not be measured. */
export const outsideVerdict = (findings: readonly Pick<OutsideFinding, "state">[]): OutsideState =>
  findings.some(({ state }) => state === "broken")
    ? "broken"
    : findings.some(({ state }) => state === "unmeasured")
      ? "unmeasured"
      : "held";

/**
 * What was found of a site, for as long as nothing of it changed: readings one after the other that found the same
 * are one here, with the times of the first and of the last. The details are those of the last.
 */
export const outsideReading = z.object({
  id: z.int(),
  at: z.iso.datetime(),
  until: z.iso.datetime(),
  times: z.int().positive(),
  /** What the last one was read for: its schedule, or somebody who asked, whose name is then in `askedBy`. */
  trigger: z.enum(["schedule", "asked"]),
  askedBy: z.string().nullable(),
  verdict: outsideState,
  findings: z.array(
    outsideFinding.extend({
      /** Since when it has been in this state, as far as the readings that are kept tell. */
      since: z.iso.datetime(),
      /** Whether the reading before this one, or before those that found the same, had it in another state. */
      changed: z.boolean(),
    }),
  ),
});
export type OutsideReading = z.infer<typeof outsideReading>;

const siteFields = {
  /** The name visitors type. It is always asked over https, on its usual port. */
  host: domainHost,
  /** What people call it. */
  name: z.string().trim().min(1, "Required").max(64, "Must be at most 64 characters"),
  /** The project of this panel it goes with, when there is one. */
  project: projectName.nullable(),
  /** A ticket, or anything else that says why it is looked at. */
  reference: z.string().trim().max(120, "This is too long").nullable(),
  /**
   * The address that says whether the site answers at all. When it doesn't, the other pages prove nothing: an
   * address that is refused with everything else is not closed.
   */
  witness: outsidePath,
  expectations: z
    .array(outsideExpectation)
    .min(1, "Expect one thing at least")
    .max(MAX_OUTSIDE_EXPECTATIONS, `At most ${MAX_OUTSIDE_EXPECTATIONS}`),
  /** Five cron fields, in the time of the server. Null when it is only read on demand. */
  schedule: z.string().nullable(),
  /** Whether what changes is told to the channels that ask for it. */
  notify: z.boolean(),
};

/** The least time between two turns of a schedule, in minutes, over what comes first. */
function shortestWait(schedule: string): number {
  const parsed = parseCron(schedule);
  let shortest = Number.POSITIVE_INFINITY;
  // A leap day, so that a schedule that only happens then is seen as well.
  let last = nextCronOccurrence(parsed, Date.UTC(2028, 0, 1));
  for (let turn = 0; last !== null && turn < 100; turn += 1) {
    const next = nextCronOccurrence(parsed, last);
    if (next === null) {
      break;
    }
    shortest = Math.min(shortest, (next - last) / 60_000);
    last = next;
  }
  return shortest;
}

function siteFits(
  {
    schedule,
    expectations,
  }: { schedule?: string | null | undefined; expectations?: OutsideExpectation[] | undefined },
  context: { addIssue: (issue: { code: "custom"; path: (string | number)[]; message: string }) => void },
): void {
  if (typeof schedule === "string") {
    const problem =
      cronProblem(schedule) ??
      (shortestWait(schedule) < OUTSIDE_MIN_MINUTES
        ? `Leave at least ${OUTSIDE_MIN_MINUTES} minutes between two readings`
        : null);
    if (problem !== null) {
      context.addIssue({ code: "custom", path: ["schedule"], message: problem });
    }
  }
  const seen = new Set<string>();
  for (const [index, expectation] of (expectations ?? []).entries()) {
    const key = outsideExpectationKey(expectation);
    if (seen.has(key)) {
      context.addIssue({ code: "custom", path: ["expectations", index], message: "This is expected twice" });
    }
    seen.add(key);
  }
}

/** POST /api/v1/outside-sites, and PUT /api/v1/outside-sites/{site}, which replaces all of it. */
export const saveOutsideSiteRequest = z
  .strictObject({
    ...siteFields,
    project: siteFields.project.default(null),
    reference: siteFields.reference.default(null),
    witness: siteFields.witness.default("/"),
    schedule: z.string().trim().max(120, "This is too long").nullable().default(null),
    notify: siteFields.notify.default(true),
  })
  .superRefine(siteFits);
export type SaveOutsideSiteRequest = z.input<typeof saveOutsideSiteRequest>;

/** How the last reading of a site ended, without what it found. */
export const outsideSummary = z.object({
  at: z.iso.datetime(),
  verdict: outsideState,
  held: z.int().nonnegative(),
  broken: z.int().nonnegative(),
  unmeasured: z.int().nonnegative(),
});
export type OutsideSummary = z.infer<typeof outsideSummary>;

export const outsideSite = z.object({
  id: z.string(),
  ...siteFields,
  host: z.string(),
  name: z.string(),
  project: z.string().nullable(),
  reference: z.string().nullable(),
  witness: z.string(),
  /** When its schedule comes next. Null without one. */
  nextAt: z.iso.datetime().nullable(),
  /** Whether it is being read, or about to be, and by which Action when somebody asked for it. */
  reading: z.object({ actionId: z.string().nullable() }).nullable(),
  /**
   * The Action the program on its server is at work for. Until that is over, nobody changes the site, and while its
   * version changes, nobody else reads it.
   */
  atWork: z.string().nullable(),
  last: outsideSummary.nullable(),
  changedBy: z.string().nullable(),
  changedAt: z.iso.datetime(),
});
export type OutsideSite = z.infer<typeof outsideSite>;

/** GET /api/v1/outside-sites */
export const outsideSiteList = z.object({ sites: z.array(outsideSite) });
export type OutsideSiteList = z.infer<typeof outsideSiteList>;

export const outsideSitePath = z.object({ site: z.string().min(1).max(64) });

/** GET /api/v1/outside-sites/{site}/readings */
export const outsideReadingsQuery = z.object({
  limit: wholeNumber(1, 100).default(20),
  /** The `next` of the answer before. */
  before: wholeNumber(1, Number.MAX_SAFE_INTEGER).optional(),
});

/** Newest first. */
export const outsideReadingPage = z.object({
  readings: z.array(outsideReading),
  next: z.int().nullable(),
});
export type OutsideReadingPage = z.infer<typeof outsideReadingPage>;
