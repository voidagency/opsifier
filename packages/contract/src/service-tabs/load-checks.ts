import { z } from "zod";
import { endReason, servicePath } from "../services";
import { testPath } from "./site-tests";

/** Measures kept for each service, the newest. */
export const KEPT_LOAD_CHECKS = 10;
export const MAX_LOAD_PATHS = 10;
export const MAX_LOAD_VISITORS = 200;
export const MAX_LOAD_SECONDS = 120;
/** Copies of a service that a measure may ask for at once. */
export const MAX_LOAD_COPIES = 5;
/** How many times a measure may change their number: as in 1, 2, 2, 1. */
export const MAX_LOAD_STEPS = 4;

export const defaultLoadCheck = { visitors: 10, seconds: 20, copies: [1, 2] };

/** POST /api/v1/projects/{project}/services/{service}/load-checks */
export const startLoadCheckRequest = z.strictObject({
  /** Instead of the pages that the checks of this service open. */
  paths: z
    .array(testPath)
    .min(1, "Add at least one page")
    .max(MAX_LOAD_PATHS, `At most ${MAX_LOAD_PATHS} pages`)
    .refine((paths) => new Set(paths).size === paths.length, "A page is there twice")
    .optional(),
  /** Each asks for a page as soon as it has the one before. */
  visitors: z
    .number()
    .int("Use a whole number")
    .min(1, "At least one")
    .max(MAX_LOAD_VISITORS, `At most ${MAX_LOAD_VISITORS}`)
    .default(defaultLoadCheck.visitors),
  /** How long they do, for each number of copies. */
  seconds: z
    .number()
    .int("Use a whole number")
    .min(5, "At least 5 seconds")
    .max(MAX_LOAD_SECONDS, `At most ${MAX_LOAD_SECONDS} seconds`)
    .default(defaultLoadCheck.seconds),
  /** How many copies of the service run, one measure after the other. */
  copies: z
    .array(z.number().int().min(1, "At least one").max(MAX_LOAD_COPIES, `At most ${MAX_LOAD_COPIES}`))
    .min(1, "Say how many copies")
    .max(MAX_LOAD_STEPS, `At most ${MAX_LOAD_STEPS} measures`)
    .default(defaultLoadCheck.copies),
  /** Gives each request an address of its own, so that no cache has its answer. */
  uncached: z.boolean().default(false),
  /** Ends a copy at once, as a crash would, and sees what visitors get. */
  stop: z.boolean().default(true),
  /** The service's name, typed: its copies are ended, and its server works hard meanwhile. */
  confirm: z.string(),
});
export type StartLoadCheckRequest = z.input<typeof startLoadCheckRequest>;
export type LoadCheckRequest = z.output<typeof startLoadCheckRequest>;

const figure = z.number().nonnegative();

/**
 * What came in place of an answer: a status that isn't the page's own, such as `502`, or `timeout`, or `cut` for a
 * connection that was refused or dropped.
 */
export const loadFailure = z.object({ what: z.string(), count: z.number().int() });
export type LoadFailure = z.infer<typeof loadFailure>;

export const loadPage = z.object({
  path: z.string(),
  requests: z.number().int(),
  failed: z.number().int(),
  /** Of the answers that were good. Null without any. */
  p50Ms: figure.nullable(),
  p95Ms: figure.nullable(),
});
export type LoadPage = z.infer<typeof loadPage>;

/** One number of copies, under load. */
export const loadStep = z.object({
  copies: z.number().int(),
  requests: z.number().int(),
  failed: z.number().int(),
  /** Good answers, for each second. */
  perSecond: figure,
  p50Ms: figure.nullable(),
  p95Ms: figure.nullable(),
  p99Ms: figure.nullable(),
  /**
   * The most that all copies held together. Null when Docker didn't say, and when one ended by itself: nobody saw what
   * it held then. One copy alone that its memory limit ended held that much.
   */
  memoryBytes: figure.nullable(),
  /** The processor cores they used together, on average. */
  cores: figure.nullable(),
  /** How busy the whole server was, on average, whatever for. */
  serverPercent: figure.nullable(),
  /** Copies that ended by themselves meanwhile, and why the last of them did. */
  ended: z.number().int(),
  endReason: endReason.nullable(),
  failures: z.array(loadFailure),
  pages: z.array(loadPage),
});
export type LoadStep = z.infer<typeof loadStep>;

/** One number of copies, when one of them ends at once. */
export const loadStop = z.object({
  copies: z.number().int(),
  requests: z.number().int(),
  failed: z.number().int(),
  failures: z.array(loadFailure),
  /** The longest that nobody got a good answer, once the copy had ended. */
  awayMs: figure,
  /** Until as many copies ran as before. Null when they didn't in the time that was given. */
  backMs: figure.nullable(),
});
export type LoadStop = z.infer<typeof loadStop>;

/**
 * What to know before reading the figures. `emulated`: the service isn't made for this server's processor, so its
 * times say nothing of another one. `server-full`: the server had no processor left to give, whatever the number of
 * copies. `asker-full`: the service was faster than the program that asked it for pages, so it can do better than
 * this. `few-answers`: too few of them for a percentile to hold. `password-unknown`: the site asks for a password that
 * the panel doesn't know, so nobody could see what visitors get when a copy ends.
 */
export const loadNotes = [
  "emulated",
  "server-full",
  "asker-full",
  "few-answers",
  "password-unknown",
] as const;
export const loadNote = z.enum(loadNotes);
export type LoadNote = z.infer<typeof loadNote>;

/** What was asked of a measure, as it is kept with it. */
const askedLoad = z.object({
  visitors: z.number().int(),
  seconds: z.number().int(),
  /** One that failed half way has fewer steps than this. */
  copies: z.array(z.number().int()),
  uncached: z.boolean(),
});
export type AskedLoad = z.infer<typeof askedLoad>;

const loadFindings = z.object({
  /** The pages that were asked for, once the site had sent its visitor on. */
  paths: z.array(z.string()),
  steps: z.array(loadStep),
  stops: z.array(loadStop),
  notes: z.array(loadNote),
});
export type LoadFindings = z.infer<typeof loadFindings>;

export const loadCheck = z.object({
  /** The same as its Action's. */
  id: z.string(),
  status: z.enum(["running", "done", "failed"]),
  startedAt: z.iso.datetime(),
  durationMs: z.number().int(),
  ...askedLoad.shape,
  ...loadFindings.shape,
  /** Made up by a panel that runs without Docker. */
  simulated: z.boolean(),
});
export type LoadCheck = z.infer<typeof loadCheck>;

/**
 * Why a service can't be measured. `in_production`: people depend on it, or on what else its server runs. Measure a
 * copy of its project that has a date to go.
 */
export const loadUnavailable = z.enum([
  "not_supported",
  "not_deployed",
  "not_running",
  "no_domain",
  "locked",
  "in_production",
]);
export type LoadUnavailable = z.infer<typeof loadUnavailable>;

/** GET /api/v1/projects/{project}/services/{service}/load-checks */
export const serviceLoadChecks = z.object({
  unavailable: loadUnavailable.nullable(),
  /** It has a port of its server, which one copy alone can hold: it can't be measured with more. */
  fixedPort: z.boolean(),
  /** How many copies its settings ask for. */
  copies: z.number().int(),
  /** What each of them may use. Null without a limit. */
  limits: z.object({ cpus: z.number().nullable(), memoryMb: z.number().nullable() }),
  /** The pages it is measured with when none is named. */
  paths: z.array(z.string()),
  checks: z.array(loadCheck),
});
export type ServiceLoadChecks = z.infer<typeof serviceLoadChecks>;

export const loadCheckPath = servicePath.extend({
  check: z.string().regex(/^[\w-]{1,64}$/, "No such measure"),
});
