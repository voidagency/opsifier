import { z } from "zod";
import { projectName } from "./common";
import { type ReadyCheck, readyPoint } from "./ready-checks";
import { MAX_TEST_PATHS, pageProblem } from "./service-tabs/site-tests";

/**
 * A series: the same checks on several projects, one after the other, for one table of what came of each. On copies
 * of them, it can make a change between two rounds of checks, to show what the change mends and what it breaks.
 * Nothing it does reaches the projects themselves, and nothing of a copy stays once its turn is over.
 */

/** Projects of one series at most. */
export const MAX_SERIES_PROJECTS = 50;
export const MAX_SERIES_STEPS = 20;
export const MAX_SERIES_CHECKS = 20;
/** What one check of a project can say at most, a line each. */
export const MAX_SERIES_POINTS = 100;
/** The words of its own that each project can give the recipe. */
export const MAX_SERIES_VALUES = 30;
/** A script of a service holds 64 KiB, and the values of the project go in with it. */
const MAX_TEXT = 48 * 1024;
/** Two hours: what a script of a series can be given at most. */
export const MAX_SERIES_MINUTES = 120;
export const DEFAULT_SERIES_MINUTES = 10;

/** What the panel gives every recipe: the name of the project, and that of the one its checks run in, its copy. */
export const seriesWords = ["project", "copy"] as const;

/** Small letters, so that none of them is a variable that a script counts on, such as PATH. */
const VALUE_NAME = /^[a-z][a-z0-9_]{0,39}$/;

function wrongName(name: string): string | null {
  if ((seriesWords as readonly string[]).includes(name)) {
    return "The panel gives this one itself";
  }
  return VALUE_NAME.test(name) ? null : "Use small letters, digits and underscores, starting with a letter";
}

const values = z.record(z.string(), z.string().max(2000, "This is too long")).superRefine((given, ctx) => {
  const names = Object.keys(given);
  if (names.length > MAX_SERIES_VALUES) {
    ctx.addIssue({ code: "custom", message: `At most ${MAX_SERIES_VALUES} values` });
  }
  for (const name of names) {
    const message = wrongName(name);
    if (message !== null) {
      ctx.addIssue({ code: "custom", path: [name], message });
    }
  }
});

/** One line, in which `{{word}}` stands for a value of the project. */
const line = (max = 500) =>
  z
    .string()
    .trim()
    .min(1, "Required")
    .max(max, "This is too long")
    .refine((text) => !/[\r\n]/.test(text), "Only one line");

const text = z.string().min(1, "Required").max(MAX_TEXT, "This is too long");

const minutes = z
  .int("Must be a whole number of minutes")
  .min(1, "At least one minute")
  .max(MAX_SERIES_MINUTES, `At most ${MAX_SERIES_MINUTES} minutes`);

const only = (given: Record<string, unknown>, among: readonly string[]) =>
  among.filter((name) => given[name] !== undefined);

/**
 * One thing done to a copy, by what it names: `start` some services, one after the other; run a `script` in one; give
 * it an `image`; or put a `file` in it, with its `content`. `in` says which service, for all but `start`.
 */
export const seriesStep = z
  .strictObject({
    start: z
      .array(line(63))
      .min(1, "Name at least one service")
      .max(MAX_SERIES_STEPS, `At most ${MAX_SERIES_STEPS} services`)
      .optional(),
    in: line(63).optional(),
    script: text.optional(),
    minutes: minutes.optional(),
    image: line().optional(),
    file: line().optional(),
    content: z.string().max(MAX_TEXT, "This is too long").optional(),
  })
  .superRefine((step, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    const what = only(step, ["start", "script", "image", "file"]);
    if (what.length !== 1) {
      issue(what[1] ?? "start", "Say one thing to do: start, script, image or file");
      return;
    }
    if (step.start === undefined && step.in === undefined) {
      issue("in", "Say in which service");
    }
    if (step.start !== undefined && step.in !== undefined) {
      issue("in", "Name the services to start under start");
    }
    if ((step.file === undefined) !== (step.content === undefined)) {
      issue("content", "A file goes with its content");
    }
    if (step.script === undefined && step.minutes !== undefined) {
      issue("minutes", "Only a script takes a time");
    }
  });
export type SeriesStep = z.infer<typeof seriesStep>;
const steps = z.array(seriesStep).max(MAX_SERIES_STEPS, `At most ${MAX_SERIES_STEPS} steps`).default([]);

const page = () => line().regex(/^\//, "Start with a slash, such as /contact");
const pages = z
  .array(page())
  .min(1, "Add at least one page")
  .max(MAX_TEST_PATHS, `At most ${MAX_TEST_PATHS} pages`);

/** Each check that is ready to use, by its name in a recipe. */
export const seriesReadyChecks = {
  firstVisit: "first-visit",
  signIn: "sign-in",
  contentPolicy: "content-policy",
} as const satisfies Record<string, ReadyCheck>;
export type SeriesReadyName = keyof typeof seriesReadyChecks;
const readyNames = Object.keys(seriesReadyChecks) as SeriesReadyName[];

/** What the panel asks of them is read once the words of a project are in place: any of it can be one. */
const ready = {
  firstVisit: z.strictObject({
    pages,
    accept: line(200).optional(),
    refuse: line(200).optional(),
    allow: z.array(line(120)).max(30, "At most 30").optional(),
  }),
  signIn: z.strictObject({
    /** The page with the fields for the name and the password, and one that only somebody signed in can open. */
    path: page(),
    page: page(),
    user: line(300),
    /** Of an account that the recipe makes in the copy: a recipe is kept, and every administrator reads it. */
    password: line(1000),
    secret: line(1000).optional(),
    shows: line(200).optional(),
    refusal: line(200).optional(),
    fields: z
      .strictObject({
        user: line(200).optional(),
        password: line(200).optional(),
        code: line(200).optional(),
        submit: line(200).optional(),
      })
      .optional(),
  }),
  contentPolicy: z.strictObject({
    pages,
    policy: line(16_000).optional(),
    enforce: z.boolean().optional(),
    accept: line(200).optional(),
    keepUnaccepted: z.boolean().optional(),
  }),
} satisfies Record<SeriesReadyName, z.ZodType>;

/**
 * One check, by what it names: a `script`, or a saved one to `run`, whose lines say what it found, `pages`, opened in
 * a real browser, or one of those that are ready to use: `firstVisit`, `signIn`, `contentPolicy`. A script says `ok - what holds` or `not ok - what doesn't`, a line each, as TAP has it, with
 * `# SKIP why` after what doesn't apply there. One that says none of it passes when it ends without an error.
 */
export const seriesCheck = z
  .strictObject({
    name: line(120),
    in: line(63),
    script: text.optional(),
    run: line(120).optional(),
    minutes: minutes.optional(),
    pages: pages.optional(),
    firstVisit: ready.firstVisit.optional(),
    signIn: ready.signIn.optional(),
    contentPolicy: ready.contentPolicy.optional(),
  })
  .superRefine((check, ctx) => {
    const what = only(check, ["script", "run", "pages", ...readyNames]);
    if (what.length !== 1) {
      const path = [what[1] ?? "script"];
      ctx.addIssue({
        code: "custom",
        path,
        message: `Say one thing to check with: script, run, pages, ${readyNames.slice(0, -1).join(", ")} or ${readyNames.at(-1)}`,
      });
    } else if (check.script === undefined && check.minutes !== undefined) {
      ctx.addIssue({ code: "custom", path: ["minutes"], message: "Only a script written here takes a time" });
    }
  });
export type SeriesCheck = z.infer<typeof seriesCheck>;

/** A project, with the words that differ from one to the next. */
export const seriesProject = z.strictObject({ project: projectName, values: values.default({}) });
export type SeriesProject = z.infer<typeof seriesProject>;
/** One that has no word of its own is named, and that is all. */
const namedProject = z.preprocess(
  (given) => (typeof given === "string" ? { project: given } : given),
  seriesProject,
);

/** `copies` leaves the projects alone. `services` checks them as they are, and changes nothing in them. */
export const seriesPlaces = ["copies", "services"] as const;

/** POST /api/v1/series */
export const seriesRecipe = z
  .strictObject({
    name: line(120),
    /** What it is about, such as the number of a ticket or its address. */
    ticket: line(300).optional(),
    on: z.enum(seriesPlaces, "Write copies or services").default("copies"),
    projects: z
      .array(namedProject)
      .min(1, "Name at least one project")
      .max(MAX_SERIES_PROJECTS, `At most ${MAX_SERIES_PROJECTS} projects`)
      .refine(
        (all) => new Set(all.map(({ project }) => project)).size === all.length,
        "A project is there twice",
      ),
    /** Values that hold for every project, unless it gives its own. */
    values: values.default({}),
    /** What gets a copy ready. Without any of it, what runs in the project is started in the copy. */
    prepare: steps,
    checks: z
      .array(seriesCheck)
      .min(1, "Add at least one check")
      .max(MAX_SERIES_CHECKS, `At most ${MAX_SERIES_CHECKS} checks`),
    /** Made after the checks, which are then run again. */
    change: steps,
    /** The copy of a project that fails can stay for a day, to be looked at. */
    keepFailed: z.boolean().default(false),
  })
  .superRefine((recipe, ctx) => {
    const issue = (path: PropertyKey[], message: string) => ctx.addIssue({ code: "custom", path, message });
    const names = recipe.checks.map(({ name }) => name);
    names.forEach((name, index) => {
      if (names.indexOf(name) !== index) {
        issue(["checks", index, "name"], "Another check has this name");
      }
    });
    if (recipe.on === "services") {
      for (const part of ["prepare", "change"] as const) {
        if (recipe[part].length > 0) {
          issue([part], "Only copies are changed: the services stay as they are");
        }
      }
      if (recipe.keepFailed) {
        issue(["keepFailed"], "There is no copy to keep");
      }
      recipe.checks.forEach((check, index) => {
        if (check.script !== undefined) {
          issue(
            ["checks", index, "script"],
            "On the services themselves, only a script they have already can run: name it under run",
          );
        }
        if (check.signIn !== undefined) {
          issue(
            ["checks", index, "signIn"],
            "A recipe is kept: no password of the services themselves goes in it. Sign in on copies, or from the Tests tab",
          );
        }
      });
    }
  });
export type SeriesRecipe = z.output<typeof seriesRecipe>;
export type SeriesRecipeInput = Omit<z.input<typeof seriesRecipe>, "projects"> & {
  projects: Array<string | z.input<typeof seriesProject>>;
};

/** `skipped` is what doesn't apply to a project, `undone` what could not be looked at: neither is a good answer. */
export const seriesOutcomes = ["passed", "failed", "skipped", "undone"] as const;
export const seriesOutcome = z.enum(seriesOutcomes);
export type SeriesOutcome = z.infer<typeof seriesOutcome>;

/** What the panel says of a point, or passes on. */
export const seriesNoteCodes = [
  /** What the script wrote after `# SKIP`, in `detail`. */
  "said",
  /** The script ended with the code in `detail`, and with the last line it printed. */
  "exit_code",
  /** Fewer points came than the script announced: both numbers are in `detail`. */
  "missing",
  /** The script said it before the change, and says nothing of it after. */
  "gone",
  /** The script printed more than is kept, or the panel lost it on the way: what it said is not all here. */
  "cut",
  /** It was still running after the minutes in `detail`. */
  "time_limit",
  /** It did not run, for the reason in `detail`. */
  "not_run",
] as const;
export const seriesNoteCode = z.enum(seriesNoteCodes);
export type SeriesNoteCode = z.infer<typeof seriesNoteCode>;

export const seriesPoint = z.object({
  name: z.string(),
  outcome: seriesOutcome,
  /** Why it doesn't hold, doesn't apply, or could not be looked at. */
  note: z.object({ code: seriesNoteCode, detail: z.string().nullable() }).nullable(),
  /** The first thing wrong with a page. Null for anything else. */
  problem: pageProblem.nullable(),
  /** What a check that is ready to use says of it, and where: its name is the same in English. Null for others. */
  ready: readyPoint.pick({ code: true, reason: true, page: true }).nullable().default(null),
});
export type SeriesPoint = z.infer<typeof seriesPoint>;

export const seriesFinding = z.object({
  check: z.string(),
  /** The worst of what it found: `failed`, then `undone`, then `passed`, and `skipped` when nothing applied. */
  outcome: seriesOutcome,
  /** How many of its points came to each outcome, all of them counted. */
  counts: z.record(seriesOutcome, z.int().min(0)),
  points: z.array(seriesPoint),
  /** Points past MAX_SERIES_POINTS, counted but not described. Those that hold in both rounds are left out first. */
  omitted: z.int().min(0),
  seconds: z.number().min(0),
});
export type SeriesFinding = z.infer<typeof seriesFinding>;

/** What a series is doing with a project. */
export const seriesDoings = ["room", "copy", "prepare", "before", "change", "after", "remove"] as const;
export type SeriesDoing = (typeof seriesDoings)[number];

/**
 * What the last round of checks came to: `passed` when nothing fails and something holds, `failed` when something
 * fails, `skipped` when nothing of it applies to the project, and `undone` when it could not be told. `stopped` is
 * one the series had not got to the end of when it stopped.
 */
export const seriesRowStates = [
  "waiting",
  "running",
  "passed",
  "failed",
  "skipped",
  "undone",
  "stopped",
] as const;
export const seriesRowState = z.enum(seriesRowStates);
export type SeriesRowState = z.infer<typeof seriesRowState>;

export const seriesRow = z.object({
  project: z.string(),
  state: seriesRowState,
  doing: z.enum(seriesDoings).nullable(),
  /** The name of its copy, as long as there is one. */
  copy: z.string().nullable(),
  /** What the first round of checks found. Null before it, and when it was not reached. */
  before: z.array(seriesFinding).nullable(),
  /** What they found after the change. Null for a series that makes none. */
  after: z.array(seriesFinding).nullable(),
  /** What kept it from being done, or its copy from going. */
  error: z.string().nullable(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
});
export type SeriesRow = z.infer<typeof seriesRow>;

/**
 * `passed` when every project it applies to did, and there is one. `interrupted` when the panel stopped in the middle
 * of it. One that stopped goes on when somebody asks.
 */
export const seriesStates = ["waiting", "running", "passed", "failed", "stopped", "interrupted"] as const;
export const seriesState = z.enum(seriesStates);
export type SeriesState = z.infer<typeof seriesState>;

export const series = z.object({
  id: z.string(),
  name: z.string(),
  ticket: z.string().nullable(),
  on: z.enum(seriesPlaces),
  state: seriesState,
  /** Who asked for it: an account, or the name of an API key. */
  askedBy: z.string(),
  createdAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
  /** The Action that runs it, for its log. */
  actionId: z.string().nullable(),
  /** How many projects are in each state. */
  counts: z.record(seriesRowState, z.int().min(0)),
});
export type Series = z.infer<typeof series>;

/** GET /api/v1/series: the newest first. */
export const seriesList = z.object({ series: z.array(series) });
export type SeriesList = z.infer<typeof seriesList>;

/** The recipe as it is kept, and as `POST /api/v1/series` takes it again. */
export const seriesDetail = series.extend({
  recipe: z.object({
    name: z.string(),
    ticket: z.string().optional(),
    on: z.enum(seriesPlaces),
    projects: z.array(z.object({ project: z.string(), values: z.record(z.string(), z.string()) })),
    values: z.record(z.string(), z.string()),
    prepare: z.array(z.record(z.string(), z.unknown())),
    checks: z.array(z.record(z.string(), z.unknown())),
    change: z.array(z.record(z.string(), z.unknown())),
    keepFailed: z.boolean(),
  }),
  /** One for each project, in the order they were named. */
  rows: z.array(seriesRow),
});
export type SeriesDetail = z.infer<typeof seriesDetail>;

export const seriesPath = z.object({ series: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid id") });

/** Those that are kept once they are over, the newest. */
export const KEPT_SERIES = 50;

/** What a change did to one point: null for a series that makes none, and for a point seen in one round only. */
export type SeriesEffect = "mended" | "broken" | "still_failing" | null;

export interface SeriesComparison {
  check: string;
  name: string;
  ready: SeriesPoint["ready"];
  before: SeriesOutcome | null;
  after: SeriesOutcome | null;
  effect: SeriesEffect;
}

/** The points of a project, each with what it was before the change and what it is after. */
export function compareSeries({ before, after }: Pick<SeriesRow, "before" | "after">): SeriesComparison[] {
  const points = new Map<string, SeriesComparison>();
  const note = (round: SeriesFinding[] | null, when: "before" | "after") => {
    for (const { check, points: found } of round ?? []) {
      const seen = new Map<string, number>();
      for (const { name, outcome, ready = null } of found) {
        // Two points of a check can have the same name: the first is told apart from the second.
        const nth = (seen.get(name) ?? 0) + 1;
        seen.set(name, nth);
        const key = JSON.stringify([check, name, nth]);
        const known = points.get(key) ?? { check, name, ready, before: null, after: null, effect: null };
        points.set(key, { ...known, [when]: outcome });
      }
    }
  };
  note(before, "before");
  note(after, "after");
  return [...points.values()].map((point) => ({ ...point, effect: effectOf(point) }));
}

function effectOf({ before, after }: Pick<SeriesComparison, "before" | "after">): SeriesEffect {
  if (before === "failed" && after === "failed") {
    return "still_failing";
  }
  if (before === "failed" && after === "passed") {
    return "mended";
  }
  return before === "passed" && after === "failed" ? "broken" : null;
}
