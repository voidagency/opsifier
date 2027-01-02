import { z } from "zod";
import {
  contentPolicyOptions,
  firstVisitOptions,
  readyCheck,
  readyPoint,
  signInOptions,
} from "../ready-checks";
import { servicePath } from "../services";
import { workspaceFolder } from "./box-modules";

/** Runs kept for each service, the newest, with their pictures and their reports. */
export const KEPT_TEST_RUNS = 10;
/** Pages one check opens, each on a computer's screen and on a phone's. */
export const MAX_TEST_PATHS = 20;
/** Tests described one by one in a run. The counts cover every one of them. */
export const MAX_TEST_ENTRIES = 500;
/** Suites listed in one workspace. */
export const MAX_TEST_SUITES = 50;
/** A suite sent for one run, packed. It holds tests, not the packages they need. */
export const MAX_TEST_SUITE_BYTES = 50 * 1024 * 1024;
const MAX_TEST_ENV = 50;
const MAX_TEST_FILTERS = 20;

/** The Playwright a check uses when a suite does not bring its own. */
export const DEFAULT_PLAYWRIGHT_VERSION = "1.66.0";
/** Older ones know neither the test image's system nor the options the panel gives them. */
export const OLDEST_PLAYWRIGHT_VERSION = "1.40.0";

/** `pages` opens pages of the site and says what is wrong with them. `suite` runs the project's own tests. */
export const testKinds = ["pages", "suite"] as const;
export const testKind = z.enum(testKinds);
export type TestKind = z.infer<typeof testKind>;

export const testDevices = ["desktop", "phone"] as const;
export const testDevice = z.enum(testDevices);
export type TestDevice = z.infer<typeof testDevice>;

/**
 * A page of the site, from its root. Never another address: browsers read two slashes, or a backslash,
 * as the start of another site's name.
 */
export const testPath = z
  .string()
  .trim()
  .min(1, "Required")
  .max(500, "This is too long")
  .regex(/^\/(?!\/)[^\s\\#]*$/, "Start with a slash, such as /contact");

const [, oldestMinor = 0] = OLDEST_PLAYWRIGHT_VERSION.split(".").map(Number);

export const playwrightVersion = z
  .string()
  .regex(/^1\.\d{1,3}\.\d{1,3}$/, "Use a released version, such as 1.66.0")
  .refine(
    (value) => Number(value.split(".")[1]) >= oldestMinor,
    `Use Playwright ${OLDEST_PLAYWRIGHT_VERSION} or newer`,
  );

const uniquePaths = (paths: string[]) => new Set(paths).size === paths.length;

const testPaths = z
  .array(testPath)
  .min(1, "Add at least one page")
  .max(MAX_TEST_PATHS, `At most ${MAX_TEST_PATHS} pages`)
  .refine(uniquePaths, "A page is there twice");

/** What a service's checks look at, unless one is asked for something else. */
export const siteTestSettings = z.strictObject({
  paths: testPaths,
  /** The folder of a box's workspace whose Playwright suite runs when none is named. */
  suiteFolder: workspaceFolder.nullable(),
  /** Checks the pages each time a deployment succeeds. */
  afterDeploy: z.boolean(),
});
export type SiteTestSettings = z.infer<typeof siteTestSettings>;

export const defaultSiteTestSettings: SiteTestSettings = {
  paths: ["/"],
  suiteFolder: null,
  afterDeploy: false,
};

/** Where a suite finds the site: beside its container, or through its domain as a visitor would. */
export const suiteAddresses = ["internal", "public"] as const;
export const suiteAddress = z.enum(suiteAddresses);
export type SuiteAddress = z.infer<typeof suiteAddress>;

const environmentName = z
  .string()
  .max(128, "This is too long")
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Use letters, digits and underscores");

const filter = z.string().min(1, "Required").max(300, "This is too long");
const fileFilter = filter.refine(
  (value) => !value.startsWith("-"),
  "Write ./ in front of a name that begins with a dash",
);

/** Whether the site was deployed a moment ago: it is then given the time to start before it is judged. */
const justDeployed = z.boolean().optional();

/** The checks that are ready to use, each asked for by its name. */
export const startReadyRunRequest = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("first-visit"),
    /** Instead of the pages the service's settings name. */
    paths: testPaths.optional(),
    justDeployed,
    ...firstVisitOptions,
  }),
  z.strictObject({
    kind: z.literal("sign-in"),
    /** The page with the fields for the name and the password. */
    path: testPath,
    /** A page that only somebody signed in can open. */
    page: testPath,
    justDeployed,
    ...signInOptions,
  }),
  z.strictObject({
    kind: z.literal("content-policy"),
    paths: testPaths.optional(),
    justDeployed,
    ...contentPolicyOptions,
  }),
]);
export type StartReadyRunRequest = z.infer<typeof startReadyRunRequest>;

/** POST /api/v1/projects/{project}/services/{service}/tests/runs */
export const startTestRunRequest = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("pages"),
    /** Instead of the pages the service's settings name. */
    paths: testPaths.optional(),
    justDeployed,
  }),
  z.strictObject({
    kind: z.literal("suite"),
    /** A folder of the box's workspace, or of the suite that was sent. */
    folder: workspaceFolder.optional(),
    /** A suite sent for this run, in place of one of the box's folders. */
    upload: z.string().min(1).max(64).optional(),
    /** The version a sent suite was written with. A box's suite says it itself. */
    playwright: playwrightVersion.optional(),
    /** The projects of its configuration to run. All of those Chromium can run, without it. */
    projects: z.array(filter).max(MAX_TEST_FILTERS).optional(),
    /** Runs only the tests whose title matches this expression. */
    grep: filter.optional(),
    /** Runs only the test files these name, or whose path matches one of them. */
    files: z.array(fileFilter).max(MAX_TEST_FILTERS).optional(),
    address: suiteAddress.optional(),
    /** Keeps a trace of each test that fails: what the page was, step by step. */
    trace: z.boolean().optional(),
    /** Given to the tests, for this run only. Never kept, and never in the log. */
    env: z
      .record(environmentName, z.string().max(8192, "This is too long"))
      .refine((env) => Object.keys(env).length <= MAX_TEST_ENV, `At most ${MAX_TEST_ENV} variables`)
      .optional(),
  }),
  ...startReadyRunRequest.options,
]);
export type StartTestRunRequest = z.infer<typeof startTestRunRequest>;
export type StartSuiteRunRequest = Extract<StartTestRunRequest, { kind: "suite" }>;

export const testStatuses = ["passed", "failed", "flaky", "skipped"] as const;
export const testStatus = z.enum(testStatuses);
export type TestStatus = z.infer<typeof testStatus>;

/**
 * What can be wrong with a page. The first ones fail it, the others are worth knowing: a site is not
 * broken because another site's script did not load.
 */
export const pageProblemCodes = [
  /** Nothing answered. The browser's own reason is in `detail`. */
  "unreachable",
  /** No answer within the seconds in `detail`. */
  "timeout",
  /** The page took the browser's tab down, as one that needs more memory than a test has. */
  "crashed",
  /** The page answered with the error in `status`. */
  "http-status",
  /** The page has no text and no picture. */
  "blank",
  /** The address sends a file, not a page. */
  "download",
  /** A script stopped on the error in `detail`. */
  "script-error",
  /** A file the page needs answered with the error in `status`. */
  "request-status",
  /** A file the page needs did not come, for the reason in `detail`. */
  "request-failed",
  "broken-image",
  /** The page wrote the error in `detail` in the browser's console. */
  "console-error",
  /** The page was still loading after the seconds in `detail`. */
  "slow-load",
  /** The page is wider than a phone's screen by the pixels in `detail`. */
  "wide-page",
  /** The address led to another site, the one in `url`. */
  "left-site",
] as const;
export const pageProblemCode = z.enum(pageProblemCodes);
export type PageProblemCode = z.infer<typeof pageProblemCode>;

export const pageProblem = z.object({
  /** An error fails the page. A warning does not. */
  level: z.enum(["error", "warning"]),
  code: pageProblemCode,
  detail: z.string().nullable(),
  url: z.string().nullable(),
  status: z.number().int().nullable(),
  /** How many times it was seen while the page was open. */
  count: z.number().int().positive(),
});
export type PageProblem = z.infer<typeof pageProblem>;

/** A picture kept with a run, at `…/tests/runs/{run}/files/{file}`. */
export const testPicture = z.object({ file: z.string(), name: z.string() });
export type TestPicture = z.infer<typeof testPicture>;

/** One page on one screen, or one test of a suite in one of its projects. */
export const testEntry = z.object({
  /** The page's path, or the test's title with those of the groups it is in. */
  title: z.string(),
  /** The screen, `desktop` or `phone`, or the suite's project, empty when it has none. */
  project: z.string(),
  status: testStatus,
  durationMs: z.number().int().nonnegative().nullable(),
  pictures: z.array(testPicture),
  /** Where a suite's test is written. */
  file: z.string().nullable(),
  line: z.number().int().nullable(),
  /** How many times a suite's test was tried again. */
  retries: z.number().int().nonnegative(),
  /** What a suite's test failed for, in Playwright's words. */
  errors: z.array(z.string()),
  /** What a page answered. Null for a suite's test. */
  page: z
    .object({
      /** Where the browser ended up. */
      url: z.string().nullable(),
      title: z.string().nullable(),
      httpStatus: z.number().int().nullable(),
      /** How many words it shows. Null when they were not counted, as in runs from before they were. */
      words: z.number().int().nonnegative().nullable().default(null),
      /**
       * A digest of its title and its text: the same for two pages that say the same. Null when it was not read,
       * and from a server behind this version.
       */
      fingerprint: z.string().nullable().default(null),
    })
    .nullable(),
  problems: z.array(pageProblem),
  /**
   * What a ready-made check says of one point. Its title is that point in English, and its errors what was seen, for
   * whoever doesn't know of these. Null for a page, for a suite's test, and from a server behind this version.
   */
  ready: readyPoint.nullable().default(null),
});
export type TestEntry = z.infer<typeof testEntry>;

export const testCounts = z.object({
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  flaky: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
});
export type TestCounts = z.infer<typeof testCounts>;

/** What is true of a whole run, and of no test in particular. */
export const testNoteCodes = [
  /** A browser would not trust the site's certificate, for the reason in `detail`. */
  "certificate",
  /** The time ran out before the tests did. `detail` says how many were left, when that is known. */
  "out-of-time",
  /** A project of the suite asks for a browser the panel has not, both in `detail`. */
  "browser-missing",
  /** The site asks for a password the panel keeps no copy of. */
  "password-unknown",
  /** The report was too large to keep. */
  "report-too-large",
] as const;
export const testNoteCode = z.enum(testNoteCodes);
export type TestNoteCode = z.infer<typeof testNoteCode>;

export const testNote = z.object({ code: testNoteCode, detail: z.string().nullable() });
export type TestNote = z.infer<typeof testNote>;

export const testRun = z.object({
  id: z.string(),
  /** The Action that ran it, for its log. */
  actionId: z.string().nullable(),
  /** A ready-made check is a suite that the panel brings along: `check` says which. */
  kind: testKind,
  check: readyCheck.nullable().default(null),
  /** Failed when a test did, or when the suite stopped on an error of its own. */
  status: z.enum(["passed", "failed"]),
  counts: testCounts,
  /** Problems that failed no page. */
  warnings: z.number().int().nonnegative(),
  startedAt: z.string(),
  durationMs: z.number().int().nonnegative(),
  /** The site's address as the tests were given it. */
  address: z.string(),
  /** The suite's folder, in the workspace or in what was sent. Null for pages. */
  folder: z.string().nullable(),
  /** The suite was sent for this run, and is in no workspace. */
  sent: z.boolean(),
  playwright: z.string(),
  /** The size of the report that can be downloaded. Null when the run has none. */
  reportBytes: z.number().int().nonnegative().nullable(),
  /** Made up by the fake driver, never by a real browser. */
  simulated: z.boolean(),
});
export type TestRun = z.infer<typeof testRun>;

/** What a run found, past what its row in the list says. */
export const testFindings = z.object({
  tests: z.array(testEntry),
  /** Tests past MAX_TEST_ENTRIES, counted but not described. */
  omitted: z.number().int().nonnegative(),
  /** What stopped the suite outside any test, such as its setup. */
  errors: z.array(z.string()),
  notes: z.array(testNote),
  /** Other pages the first one links to, to add to the ones that are checked. */
  links: z.array(z.string()),
});
export type TestFindings = z.infer<typeof testFindings>;

export const testRunDetail = testRun.extend(testFindings.shape);
export type TestRunDetail = z.infer<typeof testRunDetail>;

export const pagesUnavailableReasons = [
  "not_deployed",
  "no_domain",
  /** The server asks for a password on every site, and nobody has one yet. */
  "locked",
] as const;
export const suiteUnavailableReasons = [
  "not_deployed",
  /** A stack has several containers, and none of them is the service. */
  "not_supported",
  /** The service reaches the server, and only an administrator runs programs beside it. */
  "administrators_only",
] as const;

/** GET /api/v1/projects/{project}/services/{service}/tests */
export const serviceTests = z.object({
  /** Null when its pages can be checked, otherwise why not. */
  pagesUnavailable: z.enum(pagesUnavailableReasons).nullable(),
  /** Null when a suite can run beside it, otherwise why not. */
  suiteUnavailable: z.enum(suiteUnavailableReasons).nullable(),
  /** It is a box, whose workspace can hold suites. */
  hasWorkspace: z.boolean(),
  /** The address whose pages are checked: its main domain. */
  address: z.string().nullable(),
  settings: siteTestSettings,
  /** The newest run, in full. */
  latest: testRunDetail.nullable(),
  /** Every kept run, newest first. */
  runs: z.array(testRun),
});
export type ServiceTests = z.infer<typeof serviceTests>;

/** GET /api/v1/projects/{project}/services/{service}/tests/suites */
export const workspaceSuite = z.object({
  folder: workspaceFolder,
  /** Its configuration's file name. */
  config: z.string(),
});
export type WorkspaceSuite = z.infer<typeof workspaceSuite>;
export const workspaceSuites = z.object({ suites: z.array(workspaceSuite) });
export type WorkspaceSuites = z.infer<typeof workspaceSuites>;

/** POST /api/v1/projects/{project}/services/{service}/tests/uploads, the packed suite as its body. */
export const uploadedSuite = z.object({
  /** What to name in the run. */
  id: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  /** Until when it waits for its run. */
  expiresAt: z.string(),
});
export type UploadedSuite = z.infer<typeof uploadedSuite>;

const runId = z.string().min(1).max(64);
export const testRunPath = servicePath.extend({ run: runId });
export const testRunFilePath = testRunPath.extend({
  file: z.string().regex(/^[a-z0-9-]{1,64}\.(?:jpg|png|webp|tar\.gz)$/, "No such file"),
});
/** The name of a run's report among its files. */
export const TEST_REPORT_FILE = "report.tar.gz";
