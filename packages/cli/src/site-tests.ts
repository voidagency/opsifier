import { mkdir, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { ClientError, type ServiceRef } from "@opsifier/client";
import {
  type ActionEntry,
  MAX_TEST_SUITE_BYTES,
  type PageProblem,
  type ServiceTests,
  type StartSuiteRunRequest,
  TEST_REPORT_FILE,
  type TestEntry,
  type TestRun,
  type TestRunDetail,
} from "@opsifier/contract";
import { formatTime, renderTable, sizeText } from "./format";
import { packToSend } from "./sending";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  detachOption,
  type Form,
  label,
  onlyService,
  queued,
  runForm,
  textFlag,
  usage,
} from "./shared";
import { elapsedText, endedAction, followAction } from "./wait";
import { workspaceFolderFrom, workspacePath } from "./workspace";

/** What a real browser makes of a service's site: its pages, and the project's own Playwright tests. */

/** Never part of a suite: what its packages are installed in, and what its last runs left behind. */
const NOT_A_SUITE = ["node_modules", "test-results", "playwright-report", "blob-report"];

const listFlag = (context: CommandContext, name: string): string[] | undefined =>
  context.flags[name] as string[] | undefined;

/** `--path /contact,/about`. A comma inside a path, as in /node/1,2, is part of it. */
const pathsFrom = (context: CommandContext): string[] | undefined =>
  listFlag(context, "path")?.flatMap((value) => value.split(/,(?=\/)/));

/** The same problem on both screens is said once, with the screens it was seen on. */
interface SeenProblem {
  problem: PageProblem;
  screens: string[];
}

interface FoundPage {
  path: string;
  screens: number;
  problems: SeenProblem[];
  failed: boolean;
}

function pagesOf(tests: readonly TestEntry[]): FoundPage[] {
  const pages = new Map<string, TestEntry[]>();
  for (const test of tests) {
    pages.set(test.title, [...(pages.get(test.title) ?? []), test]);
  }
  return [...pages].map(([path, views]) => {
    const seen = new Map<string, SeenProblem>();
    for (const { project, problems } of views) {
      for (const problem of problems) {
        const { level, code, detail, url, status } = problem;
        const key = JSON.stringify([level, code, detail, url, status]);
        const screens = seen.get(key)?.screens ?? [];
        seen.set(key, { problem, screens: [...screens, project] });
      }
    }
    const isError = ({ problem }: SeenProblem) => problem.level === "error";
    const problems = [...seen.values()];
    return {
      path,
      screens: views.length,
      problems: [...problems.filter(isError), ...problems.filter((one) => !isError(one))],
      failed: views.some(({ status }) => status === "failed"),
    };
  });
}

/** What these say of a problem already holds its detail. */
const SAID_WITH_DETAIL: ReadonlySet<PageProblem["code"]> = new Set(["timeout", "slow-load", "wide-page"]);

function problemText({ t }: CommandContext, { problem, screens }: SeenProblem, page: FoundPage): string {
  const { code, detail, status, url, count } = problem;
  const [screen] = screens;
  const only = page.screens > 1 && screens.length === 1 && (screen === "desktop" || screen === "phone");
  return [
    t(`tests.problem.${code}`, { detail: detail ?? "", status: status ?? "" }),
    ...(only ? [t(`tests.only.${screen}`)] : []),
    ...(count > 1 ? [t("tests.times", { count })] : []),
    ...(detail === null || SAID_WITH_DETAIL.has(code) ? [] : [detail]),
    ...(url === null ? [] : [url]),
  ].join(" · ");
}

type PageState = "failed" | "warning" | "passed";
const PAGE_STATES: readonly PageState[] = ["failed", "warning", "passed"];
const stateOf = ({ failed, problems }: FoundPage): PageState =>
  failed ? "failed" : problems.length > 0 ? "warning" : "passed";

function pagesText(context: CommandContext, pages: readonly FoundPage[]): string {
  const { t } = context;
  const ordered = PAGE_STATES.flatMap((state) => pages.filter((page) => stateOf(page) === state));
  return renderTable(
    [t("col.state"), t("col.page"), t("col.problem")],
    ordered.flatMap((page) => {
      const [first = "-", ...others] = page.problems.map((seen) => problemText(context, seen, page));
      return [
        [t(`tests.state.${stateOf(page)}`), page.path, first],
        ...others.map((other) => ["", "", other]),
      ];
    }),
  );
}

const indented = (text: string): string =>
  text
    .split("\n")
    .map((line) => (line === "" ? "" : `  ${line}`))
    .join("\n");

/** The tests to look at. Those that passed, or were skipped, are only counted: JSON has every one. */
function suiteText({ t }: CommandContext, { tests }: TestRunDetail): string {
  return (["failed", "flaky"] as const)
    .flatMap((state) =>
      tests
        .filter(({ status }) => status === state)
        .map(({ title, project, file, line, retries, errors }) =>
          [
            [
              `${t(`tests.state.${state}`)}  ${title}`,
              ...(project === "" ? [] : [project]),
              ...(state === "flaky" ? [t("tests.tries", { count: retries + 1 })] : []),
            ].join(" · "),
            ...(file === null ? [] : [indented(line === null ? file : `${file}:${line}`)]),
            ...errors.map(indented),
          ].join("\n"),
        ),
    )
    .join("\n\n");
}

const pageCounts = (run: TestRunDetail): { failed: number; total: number } => {
  const pages = pagesOf(run.tests);
  return { failed: pages.filter(({ failed }) => failed).length, total: pages.length };
};

/** What a project's own tests gave. A run that failed without a failing test was stopped by something else. */
const suiteResult = (
  { t }: CommandContext,
  { status, counts }: Pick<TestRun, "status" | "counts">,
): string =>
  counts.failed === 0 && status === "failed" ? t("tests.stoppedOutside") : t("tests.counts", { ...counts });

/** What a run amounts to, in one line. */
const headlineOf = (context: CommandContext, run: TestRunDetail): string =>
  run.kind === "pages"
    ? context.t("tests.pageCounts", { ...pageCounts(run), warnings: run.warnings })
    : suiteResult(context, run);

/** What ends the command when tests failed, under their results. */
function failureOf(context: CommandContext, target: string, run: TestRunDetail): string {
  if (run.kind === "suite") {
    return context.t("tests.suiteFailed", { target, result: headlineOf(context, run) });
  }
  const counts = pageCounts(run);
  // No page was wrong among those it saw: it did not see them all.
  return counts.failed === 0
    ? context.t("tests.pagesStopped", { target })
    : context.t("tests.pagesFailed", { target, ...counts });
}

/** Where a run's tests were: a folder as it is called in the box, or the one sent from a machine. */
function placeOf({ t }: CommandContext, run: Pick<TestRun, "folder" | "sent">): string {
  const folder = run.folder ?? ".";
  if (!run.sent) {
    return workspacePath(folder);
  }
  return folder === "." ? t("tests.sentRoot") : t("tests.sentFolder", { folder });
}

/** Links shown at most: enough to choose from. JSON has the others. */
const SHOWN_LINKS = 10;

function runText(context: CommandContext, target: ServiceRef, run: TestRunDetail, latest: boolean): string {
  const { t, styles } = context;
  const isPages = run.kind === "pages";
  const named = latest ? label(target) : `${label(target)} --run ${run.id}`;
  const params = {
    target: label(target),
    address: run.address,
    date: formatTime(run.startedAt),
    duration: elapsedText(run.durationMs),
  };
  const hasPictures = run.tests.some(({ pictures }) => pictures.length > 0);
  const links = run.links.filter((path) => !run.tests.some(({ title }) => title === path));
  const blocks = [
    [
      isPages
        ? t("tests.pagesHeading", params)
        : t("tests.suiteHeading", { ...params, place: placeOf(context, run), playwright: run.playwright }),
      headlineOf(context, run),
      ...run.notes.map(({ code, detail }) => t(`tests.note.${code}`, { detail: detail ?? "-" })),
      ...(run.simulated ? [styles.dim(t("simulated"))] : []),
    ],
    [isPages ? pagesText(context, pagesOf(run.tests)) : suiteText(context, run)],
    run.errors.length === 0
      ? []
      : [t(isPages ? "tests.checkStopped" : "tests.errorsOutside"), ...run.errors.map(indented)],
    run.omitted === 0 ? [] : [t("tests.omitted", { count: run.omitted })],
    [
      ...(links.length === 0 ? [] : [t("tests.links", { paths: links.slice(0, SHOWN_LINKS).join(", ") })]),
      ...(hasPictures ? [t("tests.nextPictures", { target: named })] : []),
      ...(run.reportBytes === null
        ? []
        : [t("tests.nextReport", { target: named, size: sizeText(run.reportBytes) })]),
    ].map(styles.dim),
  ];
  return blocks
    .map((lines) => lines.join("\n"))
    .filter((block) => block !== "")
    .join("\n\n");
}

function settingsText({ t }: CommandContext, { settings, hasWorkspace }: ServiceTests): string {
  const { paths, afterDeploy, suiteFolder } = settings;
  return [
    t("tests.checked", { paths: paths.join(", ") }),
    t(afterDeploy ? "tests.afterDeploy" : "tests.notAfterDeploy"),
    ...(hasWorkspace && suiteFolder !== null
      ? [t("tests.suiteFolder", { folder: workspacePath(suiteFolder) })]
      : []),
  ].join(" ");
}

function overviewText(context: CommandContext, target: ServiceRef, document: ServiceTests): string {
  const { t, styles } = context;
  const { latest, runs, pagesUnavailable } = document;
  const last =
    latest === null
      ? t(pagesUnavailable === null ? "tests.none" : `tests.${pagesUnavailable}`, { target: label(target) })
      : runText(context, target, latest, true);
  return [
    last,
    "",
    settingsText(context, document),
    ...(runs.length > 1
      ? [styles.dim(t("tests.nextHistory", { count: runs.length, target: label(target) }))]
      : []),
  ].join("\n");
}

async function show(context: CommandContext, target: ServiceRef): Promise<CommandResult> {
  const id = textFlag(context, "run");
  if (id !== undefined) {
    const run = await context.api.tests.run(target, id);
    return { data: run, text: () => runText(context, target, run, false) };
  }
  const document = await context.api.tests.read(target);
  return { data: document, text: () => overviewText(context, target, document) };
}

function historyText(context: CommandContext, target: ServiceRef, runs: readonly TestRun[]): string {
  const { t } = context;
  if (runs.length === 0) {
    return t("tests.none", { target: label(target) });
  }
  const resultOf = (run: TestRun): string =>
    run.kind === "suite"
      ? suiteResult(context, run)
      : `${t(`tests.state.${run.status}`)}${run.warnings === 0 ? "" : `, ${t("tests.warnings", { count: run.warnings })}`}`;
  return renderTable(
    [t("col.started"), t("col.tested"), t("col.result"), t("col.duration"), t("col.run")],
    runs.map((run) => [
      formatTime(run.startedAt),
      run.kind === "pages" ? t("tests.pages") : placeOf(context, run),
      resultOf(run),
      elapsedText(run.durationMs),
      run.id,
    ]),
  );
}

/** Undefined when the work ended before it had anything to keep. */
async function keptRun(
  { api }: CommandContext,
  target: ServiceRef,
  id: string,
): Promise<TestRunDetail | undefined> {
  try {
    return await api.tests.run(target, id);
  } catch (error) {
    if (error instanceof ClientError && error.status === 404) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Follows a run and gives what it found. Tests that fail are a result like another, printed the same way,
 * and end the command with exit code 1 under a code of their own: the tests ran, and that is their answer.
 */
async function tested(
  context: CommandContext,
  target: ServiceRef,
  action: ActionEntry,
): Promise<CommandResult> {
  const name = label(target);
  if (context.flags.detach === true) {
    return queued(context, action, "tests.queued", name);
  }
  const ended = await followAction(context, action, name);
  const run = await keptRun(context, target, action.id);
  if (run === undefined) {
    return endedAction(context, ended, name);
  }
  const result = { data: run, text: () => runText(context, target, run, true) };
  if (run.status === "passed") {
    return result;
  }
  context.print(context.mode === "json" ? JSON.stringify(run, null, 2) : `\n${result.text()}`);
  throw new ClientError("tests_failed", failureOf(context, name, run));
}

/** `-e NAME=value`, or `-e NAME` for the value it has here: a password is then in no command line. */
function variablesFrom(context: CommandContext): Record<string, string> | undefined {
  const pairs = listFlag(context, "env")?.map((pair): [string, string] => {
    const at = pair.indexOf("=");
    const name = at === -1 ? pair : pair.slice(0, at);
    const value = at === -1 ? context.env[name] : pair.slice(at + 1);
    if (value === undefined) {
      throw usage(context.t("usage.testsEnv", { name }));
    }
    return [name, value];
  });
  return pairs === undefined ? undefined : Object.fromEntries(pairs);
}

function suiteRequest(context: CommandContext): StartSuiteRunRequest {
  const { flags } = context;
  const folder = textFlag(context, "folder");
  const env = variablesFrom(context);
  const [projects, files, grep, playwright] = [
    listFlag(context, "project"),
    listFlag(context, "file"),
    textFlag(context, "grep"),
    textFlag(context, "playwright"),
  ];
  return {
    kind: "suite",
    ...(folder === undefined ? {} : { folder: workspaceFolderFrom(folder) }),
    ...(playwright === undefined ? {} : { playwright }),
    ...(projects === undefined ? {} : { projects }),
    ...(grep === undefined ? {} : { grep }),
    ...(files === undefined ? {} : { files }),
    ...(flags.public === true ? { address: "public" as const } : {}),
    ...(flags.trace === true ? { trace: true } : {}),
    ...(env === undefined ? {} : { env }),
  };
}

async function runSuite(context: CommandContext, next: number): Promise<CommandResult> {
  const request = suiteRequest(context);
  const from = textFlag(context, "from");
  if (from === undefined && context.flags["include-secrets"] === true) {
    throw usage(context.t("usage.testsSecretsAlone"));
  }
  const target = await onlyService(context, next);
  if (from === undefined) {
    return tested(context, target, await context.api.tests.start(target, request));
  }
  const { archive } = await packToSend(context, resolve(context.cwd, from), {
    maxBytes: MAX_TEST_SUITE_BYTES,
    leaveOut: NOT_A_SUITE,
  });
  const { id } = await context.api.tests.upload(target, archive, context.signal);
  if (context.signal.aborted) {
    throw new ClientError("cancelled", context.t("tests.interrupted"));
  }
  return tested(context, target, await context.api.tests.start(target, { ...request, upload: id }));
}

async function listSuites(context: CommandContext, target: ServiceRef): Promise<CommandResult> {
  const { t } = context;
  const document = await context.api.tests.suites(target);
  return {
    data: document,
    text: () =>
      document.suites.length === 0
        ? t("tests.noSuites", { target: label(target) })
        : renderTable(
            [t("col.folder"), t("col.file")],
            document.suites.map(({ folder, config }) => [workspacePath(folder), config]),
          ),
  };
}

async function setSettings(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, flags } = context;
  const paths = pathsFrom(context);
  const folder = textFlag(context, "folder");
  const [after, notAfter] = [flags["after-deploy"] === true, flags["no-after-deploy"] === true];
  if (after && notAfter) {
    throw usage(t("usage.testsBothWays"));
  }
  if (paths === undefined && folder === undefined && !after && !notAfter) {
    throw usage(t("usage.testsNothing"));
  }
  const target = await onlyService(context, next);
  const document = await context.api.tests.read(target);
  const settings = await context.api.tests.saveSettings(target, {
    paths: paths ?? document.settings.paths,
    suiteFolder: folder === undefined ? document.settings.suiteFolder : workspaceFolderFrom(folder),
    afterDeploy: after || (document.settings.afterDeploy && !notAfter),
  });
  return { data: settings, text: () => settingsText(context, { ...document, settings }) };
}

/** A word or two for a file's name. Empty for a path that is only the site's root. */
const slugOf = (text: string): string =>
  text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    .slice(0, 60);

/** Files of a run land beside where the command runs, under a name that says which service and when. */
const outputOf = (context: CommandContext, target: ServiceRef, what: string, run: TestRun): string => {
  const when = formatTime(run.startedAt).replace(/\D+/g, "-");
  const given = textFlag(context, "output");
  return resolve(context.cwd, given ?? `${target.project}-${target.service}-${what}-${when}`);
};

/** Never over a file that is already there: it may be the one a ticket points to. */
async function save(context: CommandContext, file: string, content: Uint8Array): Promise<void> {
  try {
    await writeFile(file, content, { flag: "wx" });
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    throw usage(
      code === "EEXIST"
        ? context.t("tests.alreadyThere", { file })
        : context.t("tests.notSaved", { file, reason: message }),
    );
  }
}

const nothingToSave = (message: string) => new ClientError("nothing_to_save", message, 404);

async function savePictures(context: CommandContext, target: ServiceRef): Promise<CommandResult> {
  const { t, api } = context;
  const id = textFlag(context, "run");
  const run = id === undefined ? (await api.tests.read(target)).latest : await api.tests.run(target, id);
  const pictures = (run?.tests ?? []).flatMap((test) =>
    test.pictures.map((picture) => ({ ...picture, test })),
  );
  if (run === null || pictures.length === 0) {
    throw nothingToSave(t("tests.noPictures", { target: label(target) }));
  }
  const folder = outputOf(context, target, "pictures", run);
  await mkdir(folder, { recursive: true }).catch((error: Error) => {
    throw usage(t("tests.notSaved", { file: folder, reason: error.message }));
  });
  const saved: Array<{ path: string; title: string; project: string; status: TestEntry["status"] }> = [];
  for (const [index, { file, name, test }] of pictures.entries()) {
    const { title, project, status } = test;
    const words = [slugOf(title) || (title === "/" ? "home" : "untitled"), slugOf(project), slugOf(name)];
    const number = String(index + 1).padStart(2, "0");
    const path = join(folder, `${[number, ...words.filter(Boolean)].join("-")}${extname(file)}`);
    await save(context, path, await api.tests.file(target, run.id, file, context.signal));
    saved.push({ path, title, project, status });
  }
  return {
    data: { run: run.id, folder, pictures: saved },
    text: () => [t("tests.picturesSaved", { folder }), ...saved.map(({ path }) => `  ${path}`)].join("\n"),
  };
}

async function saveReport(context: CommandContext, target: ServiceRef): Promise<CommandResult> {
  const { t, api } = context;
  const id = textFlag(context, "run");
  const run: TestRun | undefined =
    id === undefined
      ? // The newest that has one: a check of the pages since then has none.
        (await api.tests.read(target)).runs.find(({ reportBytes }) => reportBytes !== null)
      : await api.tests.run(target, id);
  if (run === undefined || run.reportBytes === null) {
    throw nothingToSave(t("tests.noReport", { target: label(target) }));
  }
  const chosen = outputOf(context, target, "report", run);
  const file = textFlag(context, "output") === undefined ? `${chosen}.tar.gz` : chosen;
  await save(context, file, await api.tests.file(target, run.id, TEST_REPORT_FILE, context.signal));
  return {
    data: { run: run.id, path: file, sizeBytes: run.reportBytes },
    text: () => t("tests.reportSaved", { file, size: sizeText(run.reportBytes as number) }),
  };
}

const FORMS: Readonly<Record<string, Form>> = {
  "": { flags: ["run"], run: async (context, next) => show(context, await onlyService(context, next)) },
  pages: {
    flags: ["path", "detach"],
    async run(context, next) {
      const paths = pathsFrom(context);
      const target = await onlyService(context, next);
      const request = { kind: "pages" as const, ...(paths === undefined ? {} : { paths }) };
      return tested(context, target, await context.api.tests.start(target, request));
    },
  },
  run: {
    flags: [
      "folder",
      "from",
      "grep",
      "project",
      "file",
      "public",
      "trace",
      "env",
      "playwright",
      "include-secrets",
      "detach",
    ],
    run: runSuite,
  },
  suites: { run: async (context, next) => listSuites(context, await onlyService(context, next)) },
  set: { flags: ["path", "after-deploy", "no-after-deploy", "folder"], run: setSettings },
  history: {
    async run(context, next) {
      const target = await onlyService(context, next);
      const { runs } = await context.api.tests.read(target);
      return { data: { runs }, text: () => historyText(context, target, runs) };
    },
  },
  pictures: {
    flags: ["run", "output"],
    run: async (context, next) => savePictures(context, await onlyService(context, next)),
  },
  report: {
    flags: ["run", "output"],
    run: async (context, next) => saveReport(context, await onlyService(context, next)),
  },
};

export const TESTS_COMMAND: Command = {
  name: "tests",
  group: "everyday",
  verbs: Object.keys(FORMS).filter((form) => form !== ""),
  args: "[<project>/<service>] [--run <id>]",
  more: [
    "tests pages [<project>/<service>] [--path /contact,/about] [--detach]",
    "tests run [<project>/<service>] [--folder <path> | --from <folder>] [--grep <text>] [--project <name>] [--file <path>] [--public] [--trace] [-e NAME[=value]] [--playwright 1.66.0] [--detach]",
    "tests suites [<project>/<service>]",
    "tests set [<project>/<service>] [--path /contact,/about] [--after-deploy | --no-after-deploy] [--folder <path>]",
    "tests history [<project>/<service>]",
    "tests pictures [<project>/<service>] [--run <id>] [--output <folder>]",
    "tests report [<project>/<service>] [--run <id>] [--output <file>]",
  ],
  options: {
    path: { type: "string", multiple: true, description: "flag.testsPath" },
    folder: { type: "string", description: "flag.testsFolder" },
    from: { type: "string", description: "flag.testsFrom" },
    grep: { type: "string", description: "flag.testsGrep" },
    project: { type: "string", multiple: true, description: "flag.testsProject" },
    file: { type: "string", multiple: true, description: "flag.testsFile" },
    public: { type: "boolean", description: "flag.testsPublic" },
    trace: { type: "boolean", description: "flag.testsTrace" },
    env: { type: "string", short: "e", multiple: true, description: "flag.testsEnv" },
    playwright: { type: "string", description: "flag.testsPlaywright" },
    "include-secrets": { type: "boolean", description: "flag.includeSecrets" },
    "after-deploy": { type: "boolean", description: "flag.testsAfterDeploy" },
    "no-after-deploy": { type: "boolean", description: "flag.testsNoAfterDeploy" },
    run: { type: "string", description: "flag.testsRun" },
    output: { type: "string", short: "o", description: "flag.testsOutput" },
    ...detachOption,
  },
  run: (context) => runForm(context, "tests", FORMS),
};
