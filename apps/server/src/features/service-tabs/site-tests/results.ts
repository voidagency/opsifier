import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  MAX_TEST_ENTRIES,
  type PageProblem,
  pageProblemCode,
  type ReadyCheck,
  type ReadyPoint,
  readyOutcome,
  readyPointCode,
  readyPointName,
  readyPointsOf,
  readyReason,
  readyReasonText,
  TEST_REPORT_FILE,
  type TestCounts,
  type TestEntry,
  type TestFindings,
  type TestNote,
  type TestRun,
  testDevice,
  testDevices,
  testPath,
  testStatus,
} from "@opsifier/contract";
import { z } from "zod";
import { Redactor } from "../../../core/tools/redact";
import { endedWith } from "./docker";
import { openPlainFile, plainFileSize } from "./files";

/**
 * What a run left in its folder is whatever the site and the suite made of it: it is read as anybody's
 * text would be, its sizes counted, its control characters taken out, and nothing in it is trusted to
 * say what is kept.
 */

const MAX_RESULTS_BYTES = 16 * 1024 * 1024;
const MAX_PICTURE_BYTES = 12 * 1024 * 1024;
const MAX_PICTURES_BYTES = 60 * 1024 * 1024;
const MAX_REPORT_BYTES = 150 * 1024 * 1024;
const MAX_PICTURES_PER_TEST = 6;
const MAX_ERRORS = 10;
const MAX_ERROR_CHARS = 6_000;
const MAX_TITLE_CHARS = 400;
const MAX_URL_CHARS = 1_000;
const MAX_LINKS = 40;
const MAX_SEEN = 30;
const PICTURE_NAME = /^(?:page|test)-\d{1,5}\.(?:jpg|png|webp)$/;

const clip = (text: string, max: number): string => {
  const letters = Array.from(text);
  return letters.length > max ? `${letters.slice(0, max).join("")}…` : text;
};

/** Text as it can be shown, on one line or on several. */
function readable(value: string, max: number, lines = false): string {
  const text = Array.from(stripVTControlCharacters(value.slice(0, max * 4)), (char) => {
    const code = char.codePointAt(0) ?? 0;
    if (lines && (char === "\n" || char === "\t")) {
      return char;
    }
    return code < 0x20 || (code >= 0x7f && code < 0xa0) ? " " : char;
  }).join("");
  return clip(lines ? text.trimEnd() : text.trim(), max);
}

const line = (max: number) => z.string().transform((value) => readable(value, max));
const optionalLine = (max: number) => line(max).nullable().catch(null);
const wholeNumber = z.number().transform((value) => Math.max(0, Math.round(value)));
const list = <T extends z.ZodType>(item: T) =>
  z
    .array(z.unknown())
    .catch([])
    .transform((values) =>
      values.flatMap((value) => {
        const parsed = item.safeParse(value);
        return parsed.success ? [parsed.data as z.output<T>] : [];
      }),
    );

const foundProblem = z.object({
  level: z.enum(["error", "warning"]),
  code: pageProblemCode,
  detail: optionalLine(MAX_TITLE_CHARS),
  url: optionalLine(MAX_URL_CHARS),
  status: z.number().int().nullable().catch(null),
  count: z.number().int().positive().catch(1),
});

const foundNote = z.object({
  code: z.enum(["certificate", "out-of-time"]),
  detail: optionalLine(MAX_TITLE_CHARS),
});

const foundPages = z.object({
  /** What stopped the check before its end. */
  problem: optionalLine(MAX_TITLE_CHARS),
  notes: list(foundNote),
  links: list(testPath),
  pages: list(
    z.object({
      path: line(MAX_URL_CHARS),
      device: testDevice,
      url: optionalLine(MAX_URL_CHARS),
      title: optionalLine(MAX_TITLE_CHARS),
      httpStatus: z.number().int().nullable().catch(null),
      words: wholeNumber.nullable().catch(null),
      fingerprint: z
        .string()
        .regex(/^[\w-]{22}$/)
        .nullable()
        .catch(null),
      durationMs: wholeNumber.nullable().catch(null),
      problems: list(foundProblem),
      screenshot: z.string().nullable().catch(null),
    }),
  ),
});

const foundPoints = z.object({
  /** What stopped the check before its end. */
  problem: optionalLine(MAX_TITLE_CHARS),
  notes: list(foundNote),
  points: list(
    z.object({
      code: readyPointCode,
      device: testDevice,
      page: optionalLine(MAX_URL_CHARS),
      outcome: readyOutcome,
      reason: readyReason.nullable().catch(null),
      seen: list(line(MAX_URL_CHARS)),
      more: wholeNumber.catch(0),
      pictures: list(z.string()),
    }),
  ),
});

const foundSuite = z.object({
  status: z.enum(["passed", "failed", "timedout", "interrupted"]).nullable().catch(null),
  total: wholeNumber.catch(0),
  counts: z.object({
    passed: wholeNumber.catch(0),
    failed: wholeNumber.catch(0),
    flaky: wholeNumber.catch(0),
    skipped: wholeNumber.catch(0),
  }),
  tests: list(
    z.object({
      title: line(MAX_TITLE_CHARS),
      project: line(100).catch(""),
      file: optionalLine(MAX_URL_CHARS),
      line: z.number().int().nullable().catch(null),
      status: testStatus,
      durationMs: wholeNumber.nullable().catch(null),
      retries: wholeNumber.catch(0),
      errors: list(z.string()),
      pictures: list(z.object({ file: z.string(), name: line(200).catch("") })),
    }),
  ),
  errors: list(z.string()),
});

export const suiteProblemCodes = [
  "unreadable-archive",
  "install-failed",
  "no-folder",
  "playwright-version",
  "no-tests",
  "dash-file",
  "other-files",
  "unreadable-suite",
  "no-chromium",
  "runner-failed",
] as const;
export type SuiteProblemCode = (typeof suiteProblemCodes)[number];

const foundSummary = z.object({
  skipped: list(z.object({ name: line(100), browser: line(100) })),
  problem: z
    .object({
      code: z.enum(suiteProblemCodes).catch("runner-failed"),
      detail: z
        .string()
        .transform((value) => readable(value, MAX_ERROR_CHARS, true))
        .nullable()
        .catch(null),
    })
    .nullable()
    .catch(null),
});
export type SuiteSummary = z.output<typeof foundSummary>;

async function readJson(path: string): Promise<unknown> {
  const opened = await openPlainFile(path);
  if (opened === null) {
    return null;
  }
  try {
    return opened.size > MAX_RESULTS_BYTES ? null : JSON.parse(await opened.file.readFile("utf8"));
  } catch {
    return null;
  } finally {
    await opened.file.close();
  }
}

/** What a run amounts to, and the files it leaves that are worth keeping. */
export interface Outcome {
  status: TestRun["status"];
  counts: TestCounts;
  warnings: number;
  findings: TestFindings;
  reportBytes: number | null;
  files: string[];
}

/** Takes the pictures that are there, under the names they may have, until they weigh too much. */
class Pictures {
  readonly files: string[] = [];
  private bytes = 0;

  constructor(private readonly folder: string) {}

  async take(name: string): Promise<boolean> {
    if (!PICTURE_NAME.test(name) || this.files.includes(name)) {
      return false;
    }
    const size = await plainFileSize(join(this.folder, name));
    if (size === null || size > MAX_PICTURE_BYTES || this.bytes + size > MAX_PICTURES_BYTES) {
      return false;
    }
    this.bytes += size;
    this.files.push(name);
    return true;
  }
}

const isError = ({ level }: PageProblem): boolean => level === "error";

/** What looks like a secret whoever it belongs to, such as a password in an address. */
const anySecret = new Redactor();

/** The same warning on a computer's screen and on a phone's is one thing to look at. */
const warningsIn = (tests: readonly TestEntry[]): number =>
  new Set(
    tests.flatMap(({ title, problems }) =>
      problems
        .filter((problem) => !isError(problem))
        .map(({ code, detail, url, status }) => JSON.stringify([title, code, detail, url, status])),
    ),
  ).size;

const withoutSecrets = (text: string | null): string | null => (text === null ? null : anySecret.apply(text));

const cleanProblem = (problem: PageProblem): PageProblem => ({
  ...problem,
  detail: withoutSecrets(problem.detail),
  url: withoutSecrets(problem.url),
});

export interface PagesFound {
  /** Null when the check stopped before its first page. */
  outcome: Outcome | null;
  /** What stopped it before its end, when it had the time to say it. */
  problem: string | null;
}

export async function readPagesOutcome(
  folder: string,
  notes: readonly TestNote[],
  exitCode: number,
): Promise<PagesFound> {
  const parsed = foundPages.safeParse(await readJson(join(folder, "results.json")));
  if (!parsed.success || parsed.data.pages.length === 0) {
    return { outcome: null, problem: withoutSecrets(parsed.data?.problem ?? null) };
  }
  const { pages, links } = parsed.data;
  const problem = withoutSecrets(parsed.data.problem);
  // A check that was cut short has not seen every page: those it did see do not make it pass.
  const errors =
    problem === null && exitCode === 0
      ? []
      : [problem ?? `The browser did not see every page (${endedWith(exitCode)}).`];
  const pictures = new Pictures(folder);
  const tests: TestEntry[] = [];
  for (const page of pages.slice(0, MAX_TEST_ENTRIES)) {
    const picture =
      page.screenshot !== null && (await pictures.take(page.screenshot)) ? page.screenshot : null;
    tests.push({
      title: page.path,
      project: page.device,
      status: page.problems.some(isError) ? "failed" : "passed",
      durationMs: page.durationMs,
      pictures: picture === null ? [] : [{ file: picture, name: "" }],
      file: null,
      line: null,
      retries: 0,
      errors: [],
      page: {
        url: withoutSecrets(page.url),
        title: page.title,
        httpStatus: page.httpStatus,
        words: page.words,
        fingerprint: page.fingerprint,
      },
      problems: page.problems.map(cleanProblem),
      ready: null,
    });
  }
  const failed = tests.filter(({ status }) => status === "failed").length;
  const outcome: Outcome = {
    status: failed > 0 || errors.length > 0 ? "failed" : "passed",
    counts: { passed: tests.length - failed, failed, flaky: 0, skipped: 0 },
    warnings: warningsIn(tests),
    findings: {
      tests,
      omitted: 0,
      errors,
      notes: [...notes, ...parsed.data.notes],
      links: [...new Set(links)].slice(0, MAX_LINKS),
    },
    reportBytes: null,
    files: pictures.files,
  };
  return { outcome, problem };
}

/** What could not be seen is never taken for good: it fails, as what doesn't hold does. */
const statusOf = ({ outcome }: Pick<ReadyPoint, "outcome">): TestEntry["status"] =>
  outcome === "skipped" ? "skipped" : outcome === "failed" || outcome === "undone" ? "failed" : "passed";

/** What a ready-made check found, page by page, in the order its points are read, and both screens of each together. */
export async function readReadyOutcome(
  folder: string,
  check: ReadyCheck,
  notes: readonly TestNote[],
  exitCode: number,
  redact: (text: string) => string,
): Promise<PagesFound> {
  const clean = (text: string) => anySecret.apply(redact(text));
  const parsed = foundPoints.safeParse(await readJson(join(folder, "results.json")));
  const problem = parsed.data?.problem == null ? null : clean(parsed.data.problem);
  const order: readonly string[] = readyPointsOf[check];
  const found = (parsed.data?.points ?? []).filter(({ code }) => order.includes(code));
  if (found.length === 0) {
    return { outcome: null, problem };
  }
  const pages = [...new Set(found.map(({ page }) => page))];
  const sorted = [...found].sort(
    (a, b) =>
      pages.indexOf(a.page) - pages.indexOf(b.page) ||
      order.indexOf(a.code) - order.indexOf(b.code) ||
      testDevices.indexOf(a.device) - testDevices.indexOf(b.device),
  );
  const pictures = new Pictures(folder);
  const tests: TestEntry[] = [];
  for (const { code, device, page, outcome, reason, seen, more, pictures: shown } of sorted.slice(
    0,
    MAX_TEST_ENTRIES,
  )) {
    const taken: TestEntry["pictures"] = [];
    for (const file of shown.slice(0, MAX_PICTURES_PER_TEST)) {
      if (await pictures.take(file)) {
        taken.push({ file, name: "" });
      }
    }
    const ready: ReadyPoint = {
      code,
      outcome,
      reason,
      page,
      seen: seen.slice(0, MAX_SEEN).map(clean),
      more: more + Math.max(0, seen.length - MAX_SEEN),
    };
    tests.push({
      title: readyPointName(ready, "en"),
      project: device,
      status: statusOf(ready),
      durationMs: null,
      pictures: taken,
      file: null,
      line: null,
      retries: 0,
      errors:
        statusOf(ready) === "failed"
          ? [[...(reason === null ? [] : [readyReasonText(reason, "en")]), ...ready.seen].join("\n")]
          : [],
      page: null,
      problems: [],
      ready,
    });
  }
  const errors =
    problem === null && exitCode === 0
      ? []
      : [problem ?? `The browser did not see everything (${endedWith(exitCode)}).`];
  const count = (status: TestEntry["status"]) => tests.filter((test) => test.status === status).length;
  return {
    outcome: {
      status: count("failed") > 0 || errors.length > 0 ? "failed" : "passed",
      counts: { passed: count("passed"), failed: count("failed"), flaky: 0, skipped: count("skipped") },
      // The same on both screens is one thing to look at.
      warnings: new Set(tests.flatMap(({ title, ready }) => (ready?.outcome === "warned" ? [title] : [])))
        .size,
      findings: { tests, omitted: 0, errors, notes: [...notes, ...(parsed.data?.notes ?? [])], links: [] },
      reportBytes: null,
      files: pictures.files,
    },
    problem,
  };
}

/** What the launcher says of the suite it was given: why it did not run, or what it left out. */
export async function readSuiteSummary(folder: string): Promise<SuiteSummary | null> {
  const parsed = foundSummary.safeParse(await readJson(join(folder, "suite.json")));
  return parsed.success ? parsed.data : null;
}

const errorTexts = (errors: readonly string[], redact: (text: string) => string): string[] =>
  errors.slice(0, MAX_ERRORS).map((error) => redact(readable(error, MAX_ERROR_CHARS, true)));

/** Null when the suite stopped before its first result. */
export async function readSuiteOutcome(
  folder: string,
  { skipped }: Pick<SuiteSummary, "skipped">,
  redact: (text: string) => string,
): Promise<Outcome | null> {
  const parsed = foundSuite.safeParse(await readJson(join(folder, "results.json")));
  if (!parsed.success) {
    return null;
  }
  const found = parsed.data;
  const pictures = new Pictures(folder);
  const tests: TestEntry[] = [];
  for (const test of found.tests.slice(0, MAX_TEST_ENTRIES)) {
    const taken: TestEntry["pictures"] = [];
    for (const picture of test.pictures.slice(0, MAX_PICTURES_PER_TEST)) {
      if (await pictures.take(picture.file)) {
        taken.push(picture);
      }
    }
    tests.push({
      ...test,
      title: redact(test.title),
      pictures: taken,
      errors: errorTexts(test.errors, redact),
      page: null,
      problems: [],
      ready: null,
    });
  }
  const notes: TestNote[] = skipped.map(({ name, browser }) => ({
    code: "browser-missing",
    detail: name === "" ? browser : `${name} (${browser})`,
  }));
  const ended = Object.values(found.counts).reduce((sum, count) => sum + count, 0);
  if (found.status === "timedout") {
    notes.push({ code: "out-of-time", detail: found.total > ended ? String(found.total - ended) : null });
  }
  const reportSize = await plainFileSize(join(folder, TEST_REPORT_FILE));
  const keepsReport = reportSize !== null && reportSize <= MAX_REPORT_BYTES;
  if (reportSize !== null && !keepsReport) {
    notes.push({ code: "report-too-large", detail: null });
  }
  const errors = errorTexts(found.errors, redact);
  if (found.status === null) {
    errors.push("The suite was cut short before it ended.");
  }
  return {
    status: found.status === "passed" && found.counts.failed === 0 ? "passed" : "failed",
    counts: found.counts,
    warnings: 0,
    findings: { tests, omitted: Math.max(0, ended - tests.length), errors, notes, links: [] },
    reportBytes: keepsReport ? reportSize : null,
    files: [...pictures.files, ...(keepsReport ? [TEST_REPORT_FILE] : [])],
  };
}
