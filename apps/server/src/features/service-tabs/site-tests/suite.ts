import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BOX_WORKSPACE_PATH,
  DEFAULT_PLAYWRIGHT_VERSION,
  MAX_TEST_SUITES,
  OLDEST_PLAYWRIGHT_VERSION,
  playwrightVersion,
  type SuiteAddress,
  type WorkspaceSuite,
  workspaceSuite,
} from "@opsifier/contract";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { conflict } from "../../../core/errors";
import { Redactor } from "../../../core/tools/redact";
import { boxWorkspaceDir } from "../../box/service";
import { runInWorkspace } from "../../box/workspace-run";
import { closedNetworkRefusal, hasClosedNetwork } from "../../projects/closed-network";
import { envNames, openEnv } from "../../services/env-store";
import type { ServiceRecord } from "../../services/repo";
import { requireProject, type ServiceTarget } from "../../services/service";
import { runTestContainer, type TestFolder } from "./container";
import { endedWith, lastWords, withoutTrail } from "./docker";
import { ensureTestImage } from "./image";
import { type Outcome, readSuiteOutcome, readSuiteSummary, type SuiteSummary } from "./results";
import { simulateSuite } from "./simulated";
import { containerOf, gateCookies, portOf, routeToSite, type Site, type SiteCookie } from "./site";
import type { SentSuite } from "./uploads";

const MINUTE_MS = 60_000;
const BUDGET_MS = 30 * MINUTE_MS;
const TIMEOUT_MS = 35 * MINUTE_MS;
const ASK_TIMEOUT_MS = MINUTE_MS;
const MAX_WORKERS = 2;
const FALLBACK_PORT = 80;
const MAX_REASON_CHARS = 600;

export interface SuiteRun {
  pinnedConfig?: string;
  /** The only files that may run, whatever `files` finds. With any other one in the suite, none does. */
  pinnedFiles?: readonly string[];
  /** In the workspace, or in what was sent. */
  folder: string;
  sent: SentSuite | null;
  playwright: string | null;
  projects: readonly string[];
  grep: string | null;
  files: readonly string[];
  address: SuiteAddress;
  trace: boolean;
  env: Readonly<Record<string, string>>;
}

/**
 * The Playwright installed for a folder of the workspace, as Node would find it from there. Nothing it
 * says is trusted beyond the number it must be.
 */
const FIND_PLAYWRIGHT = `
while :; do
  file="$PWD/node_modules/@playwright/test/package.json"
  if [ -f "$file" ]; then
    sed -n 's/^[[:space:]]*"version":[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$file" | head -n 1
    exit 0
  fi
  [ "$PWD" = ${BOX_WORKSPACE_PATH} ] || [ "$PWD" = / ] && exit 0
  cd ..
done`;

async function workspaceVersion(
  deps: AppDeps,
  ctx: ActionContext,
  target: ServiceTarget,
  folder: string,
): Promise<string | null> {
  const { exitCode, stdout } = await runInWorkspace(
    deps,
    target,
    { command: ["sh", "-c", FIND_PLAYWRIGHT], folder },
    { signal: ctx.signal, timeoutMs: ASK_TIMEOUT_MS },
  );
  if (exitCode !== 0) {
    throw new Error(describeProblem({ code: "no-folder", detail: folder }, false));
  }
  const version = stdout.toString("utf8").trim();
  return version === "" ? null : version;
}

const CONFIG = /^playwright\.config\.(?:ts|mts|cts|js|mjs|cjs)$/;
const MAX_DEPTH = "6";
const FIND_SUITES = [
  "find",
  ".",
  "-maxdepth",
  MAX_DEPTH,
  "(",
  "-name",
  "node_modules",
  "-o",
  "-name",
  "vendor",
  "-o",
  "-name",
  ".?*",
  ")",
  "-prune",
  "-o",
  "-type",
  "f",
  "-name",
  "playwright.config.*",
  "-print0",
];

/** The folders of a box's workspace with a Playwright configuration in them, the shallowest first. */
export async function findWorkspaceSuites(deps: AppDeps, target: ServiceTarget): Promise<WorkspaceSuite[]> {
  const { stdout } = await runInWorkspace(
    deps,
    target,
    { command: FIND_SUITES },
    { timeoutMs: ASK_TIMEOUT_MS },
  );
  const depth = (path: string) => path.split("/").length;
  return stdout
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .sort((one, other) => depth(one) - depth(other) || one.localeCompare(other))
    .flatMap((path) => {
      const relative = path.replace(/^\.\//, "");
      const at = relative.lastIndexOf("/");
      const config = relative.slice(at + 1);
      const suite = workspaceSuite.safeParse({ folder: at === -1 ? "." : relative.slice(0, at), config });
      return suite.success && CONFIG.test(config) ? [suite.data] : [];
    })
    .slice(0, MAX_TEST_SUITES);
}

/** What these decide is the test container's own business, not the service's. */
const NOT_PASSED = new Set([
  "HOME",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "NODE_OPTIONS",
  "NODE_PATH",
  "PATH",
  "PLAYWRIGHT_BROWSERS_PATH",
  "TMPDIR",
]);

/**
 * The variables somebody gave a box or its project, as its running container has them: a suite run in
 * the box would see the same. An app's are its own, and a suite beside it is not the app.
 */
async function boxVariables(
  deps: AppDeps,
  { projectName }: ServiceTarget,
  record: ServiceRecord,
  container: string,
): Promise<Record<string, string>> {
  const names = new Set(
    [record.spec.sealedEnv, requireProject(deps, projectName).sealedEnv].flatMap((sealed) =>
      envNames(openEnv(deps, sealed)),
    ),
  );
  const env = (await deps.docker.inspectPlainContainer(container))?.env ?? [];
  return Object.fromEntries(
    env.flatMap((pair) => {
      const at = pair.indexOf("=");
      const name = pair.slice(0, at);
      return names.has(name) && !NOT_PASSED.has(name) ? [[name, pair.slice(at + 1)]] : [];
    }),
  );
}

/** Cookies as Playwright's `storageState` has them, for the one line a suite adds to its configuration. */
const storageState = (cookies: readonly SiteCookie[]) => ({
  cookies: cookies.map(({ name, value, url }) => ({
    name,
    value,
    domain: new URL(url).hostname,
    path: "/",
    expires: -1,
    httpOnly: true,
    secure: url.startsWith("https:"),
    sameSite: "Lax",
  })),
  origins: [],
});

/** Where a site is, and nothing else: no secret, and errors are full of it. */
function siteAddress(value: string | undefined): string | null {
  const url = value === undefined ? null : URL.parse(value);
  const isPlain =
    url !== null &&
    /^https?:$/.test(url.protocol) &&
    `${url.username}${url.password}${url.search}${url.hash}` === "" &&
    url.pathname === "/";
  return isPlain ? url.origin : null;
}

interface Surroundings {
  network: string[];
  baseUrl: string;
  env: Record<string, string>;
}

/** Where the suite runs: beside the service's program, or where the site's visitors come from. */
async function surroundings(
  deps: AppDeps,
  target: ServiceTarget,
  site: Site | null,
  address: SuiteAddress,
  container: string,
  folder: TestFolder,
): Promise<Surroundings> {
  const env: Record<string, string> = site === null ? {} : { OPSIFIER_PUBLIC_URL: site.origin };
  if (address === "internal") {
    const port = portOf(deps, target) ?? FALLBACK_PORT;
    const baseUrl = port === 80 ? "http://localhost" : `http://localhost:${port}`;
    // The container's own network, loopback included: what answers the proxy answers here.
    return { network: [`--network=container:${container}`], baseUrl, env };
  }
  if (site === null) {
    throw conflict("no_domain", "This service has no domain of its own to run the suite against.");
  }
  await writeFile(
    join(folder.input, "storage-state.json"),
    JSON.stringify(storageState(gateCookies(deps, site))),
  );
  const { network } = await routeToSite(deps, target, site);
  return {
    network,
    baseUrl: site.origin,
    env: { ...env, OPSIFIER_STORAGE_STATE: "/input/storage-state.json" },
  };
}

const reason = (detail: string | null): string => {
  const text = withoutTrail(detail ?? "");
  return text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS)}…` : text;
};

function describeProblem({ code, detail }: NonNullable<SuiteSummary["problem"]>, sent: boolean): string {
  switch (code) {
    case "unreadable-archive":
      return `The suite that was sent could not be unpacked. ${reason(detail)}`;
    case "install-failed":
      return `The suite's packages could not be installed. ${reason(detail)}`;
    case "no-folder":
      return `There is no folder named ${reason(detail)} in ${sent ? "what was sent" : "the workspace"}.`;
    case "playwright-version":
      return `The suite uses Playwright ${reason(detail)}, which the panel can't run. Use ${OLDEST_PLAYWRIGHT_VERSION} or newer.`;
    case "no-tests":
      return detail === null
        ? "No test of the suite matches what was asked."
        : `No test of the suite is in a file that matches ${reason(detail)}.`;
    case "dash-file":
      return `${reason(detail)} begins with a dash, as an option does. Write ./ in front of a file's name that does.`;
    case "other-files":
      return `The suite would also run ${reason(detail)}, which this check was not promised. None of it was run.`;
    case "unreadable-suite":
      return `Playwright could not read the suite. ${reason(detail)}`;
    case "no-chromium":
      return `Every project of the suite asks for a browser the panel doesn't have (${reason(detail)}). It has Chromium.`;
    case "runner-failed":
      return `The suite could not be started. ${reason(detail)}`;
  }
}

/** The version to run a suite with, when it is one the panel can. */
function runnableVersion(version: string): string {
  if (!playwrightVersion.safeParse(version).success) {
    throw new Error(describeProblem({ code: "playwright-version", detail: version.slice(0, 40) }, false));
  }
  return version;
}

/**
 * Runs a project's own Playwright tests in a container of their own, with the browser their version of
 * Playwright expects. Whatever the suite does, it does there.
 */
export async function runSuite(
  deps: AppDeps,
  ctx: ActionContext,
  target: ServiceTarget,
  record: ServiceRecord,
  site: Site | null,
  run: SuiteRun,
  folder: TestFolder,
): Promise<{ outcome: Outcome; playwright: string; address: string; startedAt: number }> {
  const container = await containerOf(deps, target);
  if (container === null) {
    throw conflict(
      "service_not_running",
      "This service has no container running on the panel's server. Deploy or start it first.",
    );
  }
  const { sent } = run;
  if (run.pinnedConfig && hasClosedNetwork(deps.db, target.projectName)) {
    throw closedNetworkRefusal(target.projectName, "a suite that opens a public address can't run in it.");
  }
  const { network, baseUrl, env } = run.pinnedConfig
    ? { network: ["--network=bridge"], baseUrl: run.env.BASE_URL ?? "", env: {} }
    : await surroundings(deps, target, site, run.address, container, folder);
  const own =
    run.pinnedConfig || record.spec.box === null ? {} : await boxVariables(deps, target, record, container);
  const address = run.env.BASE_URL ?? baseUrl;
  const variables = { ...own, ...env, BASE_URL: address, PLAYWRIGHT_TEST_BASE_URL: address, ...run.env };
  const redactor = new Redactor([target.projectName, target.serviceName]);
  for (const [name, value] of [...Object.entries(own), ...Object.entries(run.env)]) {
    if (siteAddress(value) === null) {
      redactor.addVariable(name, value);
    }
  }

  const found =
    run.playwright ?? (sent === null ? await workspaceVersion(deps, ctx, target, run.folder) : null);
  let playwright = runnableVersion(found ?? DEFAULT_PLAYWRIGHT_VERSION);
  let startedAt = deps.now();

  const attempt = async (): Promise<SuiteSummary> => {
    const image = await ensureTestImage(deps, ctx, playwright);
    await rm(join(folder.output, "suite.json"), { force: true });
    startedAt = deps.now();
    ctx.phase("tests-suite");
    ctx.log(
      `Running the suite in ${run.folder === "." ? (sent === null ? "the workspace" : "what was sent") : run.folder} with Playwright ${playwright}, against ${siteAddress(address) ?? "the address it was given"}.`,
    );
    const result = await runTestContainer(deps, ctx, folder, {
      image,
      script: "suite.mjs",
      input: {
        root: BOX_WORKSPACE_PATH,
        archive: sent === null ? null : "/suite.tar.gz",
        folder: run.folder,
        playwright,
        env: variables,
        projects: run.projects,
        grep: run.grep,
        files: run.files,
        ...(run.pinnedConfig ? { config: run.pinnedConfig } : {}),
        ...(run.pinnedFiles ? { only: run.pinnedFiles } : {}),
        trace: run.trace,
        workers: MAX_WORKERS,
        budgetMs: BUDGET_MS,
      },
      network,
      mounts: [
        sent === null
          ? {
              source: boxWorkspaceDir(deps, target),
              target: BOX_WORKSPACE_PATH,
              ...(run.pinnedConfig ? { readOnly: true } : {}),
            }
          : { source: sent.file, target: "/suite.tar.gz", readOnly: true },
      ],
      // A suite may install packages and write next to itself, as it does anywhere else.
      readOnly: false,
      timeoutMs: TIMEOUT_MS,
      redact: redactor,
    });
    if (deps.tools.kind === "fake" && result.exitCode === 0) {
      await simulateSuite(folder.output);
    }
    const summary = await readSuiteSummary(folder.output);
    if (summary === null) {
      throw new Error(
        `The suite stopped before it could say anything (${endedWith(result.exitCode)}). ${lastWords(result.tail)}`.trim(),
      );
    }
    return summary;
  };

  let summary = await attempt();
  // What the suite imports is only known for sure once it is asked to run.
  if (summary.problem?.code === "playwright-version" && summary.problem.detail !== null) {
    playwright = runnableVersion(summary.problem.detail);
    summary = await attempt();
  }
  if (summary.problem !== null) {
    throw new Error(redactor.apply(describeProblem(summary.problem, sent !== null)).trim());
  }
  const outcome = await readSuiteOutcome(folder.output, summary, (text) =>
    text
      .split("\n")
      .map((line) => redactor.apply(line))
      .join("\n"),
  );
  if (outcome === null) {
    throw new Error("The suite stopped before its first result.");
  }
  return { outcome, playwright, address: siteAddress(address) ?? baseUrl, startedAt };
}
