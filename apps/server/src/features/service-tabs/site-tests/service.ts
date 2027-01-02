import {
  deployActionType,
  type ReadyCheck,
  readyCheckName,
  type ServiceTests,
  type SiteTestSettings,
  type StartReadyRunRequest,
  type StartSuiteRunRequest,
  type StartTestRunRequest,
  TEST_REPORT_FILE,
  type TestCounts,
  type TestEntry,
  type TestRunDetail,
  type UploadedSuite,
  type WorkspaceSuites,
} from "@opsifier/contract";
import { type ActionContext, type ActionRow, interruptedByRestart } from "../../../core/actions";
import { runAs } from "../../../core/actions/source";
import type { AppDeps } from "../../../core/context";
import { AppError, badRequest, conflict, forbidden, notFound } from "../../../core/errors";
import { holdToRequester, requireHostAccessNow } from "../../access/guard";
import type { Access } from "../../access/rules";
import { requireRunningBox } from "../../box/availability";
import { isBoxRecord, requireBox } from "../../box/service";
import type { Upload } from "../../data-import/receive";
import { emitEvent } from "../../notifications/service";
import { isSandboxKey } from "../../sandboxes/calls";
import { findService, type ServiceRecord } from "../../services/repo";
import { requireService, type ServiceTarget } from "../../services/service";
import { sandboxLane, type TestFolder, testLane, withTestFolder } from "./container";
import { findRunFile, keepFiles, type RunFile, removeRunFile, sweepRunFiles } from "./files";
import { checkPages, SETTLE_MS } from "./pages";
import { runReadyCheck } from "./ready";
import {
  findTestRun,
  forgetReport,
  insertTestRun,
  listRunIds,
  listTestRuns,
  readSettings,
  toTestRun,
  toTestRunDetail,
  writeSettings,
} from "./repo";
import type { Outcome } from "./results";
import { isDeployed, isLocked, type Site, siteOf } from "./site";
import { findWorkspaceSuites, runSuite, type SuiteRun } from "./suite";
import { receiveSuite, type SentSuite, takeSuite } from "./uploads";

export const PAGES_ACTION_TYPE = "service.pages-check";
export const SUITE_ACTION_TYPE = "service.tests-run";
export const READY_ACTION_TYPE = "service.ready-check";

/** What the reports of one service may weigh in all. The oldest go first, and their runs stay. */
const MAX_REPORTS_BYTES = 300 * 1024 * 1024;

export interface Requester {
  access: Access;
  actorEmail: string | undefined;
}

const nameOf = ({ projectName, serviceName }: ServiceTarget): string => `${projectName}/${serviceName}`;

function pagesUnavailable(
  deps: AppDeps,
  target: ServiceTarget,
  record: ServiceRecord,
): ServiceTests["pagesUnavailable"] {
  if (siteOf(deps, target) === null) {
    return "no_domain";
  }
  if (!isDeployed(record)) {
    return "not_deployed";
  }
  return isLocked(deps, target) ? "locked" : null;
}

/** Whether a program of the project's may run beside the service, for this person. */
async function suiteUnavailable(
  deps: AppDeps,
  target: ServiceTarget,
  record: ServiceRecord,
  access: Access,
): Promise<ServiceTests["suiteUnavailable"]> {
  const { compose, database, registry } = record.spec;
  if (compose !== null || database !== null || registry !== null) {
    return "not_supported";
  }
  if (!isDeployed(record)) {
    return "not_deployed";
  }
  try {
    await requireHostAccessNow(deps, access, target, record);
    return null;
  } catch (error) {
    if (error instanceof AppError && error.status === 403) {
      return "administrators_only";
    }
    throw error;
  }
}

export async function readTests(deps: AppDeps, target: ServiceTarget, access: Access): Promise<ServiceTests> {
  const record = requireService(deps, target);
  const runs = listTestRuns(deps.db, target);
  const newest = runs[0] === undefined ? undefined : findTestRun(deps.db, target, runs[0].id);
  return {
    pagesUnavailable: pagesUnavailable(deps, target, record),
    suiteUnavailable: await suiteUnavailable(deps, target, record, access),
    hasWorkspace: isBoxRecord(record),
    address: siteOf(deps, target)?.origin ?? null,
    settings: readSettings(deps.db, target),
    latest: newest === undefined ? null : toTestRunDetail(newest),
    runs: runs.map(toTestRun),
  };
}

function requireRun(deps: AppDeps, target: ServiceTarget, id: string) {
  requireService(deps, target);
  const row = findTestRun(deps.db, target, id);
  if (row === undefined) {
    throw notFound("This run does not exist, or is no longer kept.");
  }
  return row;
}

export const readTestRun = (deps: AppDeps, target: ServiceTarget, id: string): TestRunDetail =>
  toTestRunDetail(requireRun(deps, target, id));

export function readRunFile(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
  name: string,
): Promise<RunFile> {
  return findRunFile(deps, requireRun(deps, target, id).id, name);
}

export function saveTestSettings(
  deps: AppDeps,
  target: ServiceTarget,
  settings: SiteTestSettings,
  actorEmail: string | undefined,
): SiteTestSettings {
  const record = requireService(deps, target);
  if (settings.suiteFolder !== null && !isBoxRecord(record)) {
    throw badRequest("no_workspace", "Only a box has a workspace with suites in it.", {
      suiteFolder: "Only a box has a workspace",
    });
  }
  writeSettings(deps.db, target, settings);
  deps.actions.record({
    type: "service.tests-settings",
    title: `Change what is tested on ${nameOf(target)}`,
    ...target,
    actorEmail,
  });
  return readSettings(deps.db, target);
}

/** The suites of a box's workspace. Anyone who may use its console may see them. */
export async function listSuites(
  deps: AppDeps,
  target: ServiceTarget,
  access: Access,
): Promise<WorkspaceSuites> {
  const record = requireBox(deps, target);
  await requireHostAccessNow(deps, access, target, record);
  await requireRunningBox(deps, target, record);
  return { suites: await findWorkspaceSuites(deps, target) };
}

const plural = (count: number, one: string, many = `${one}s`): string =>
  `${count} ${count === 1 ? one : many}`;

type Found = Pick<Outcome, "status" | "counts" | "warnings" | "findings">;
type Kind = "pages" | "suite" | ReadyCheck;
const isReady = (kind: Kind): kind is ReadyCheck => kind !== "pages" && kind !== "suite";

/** What failed, in one line: the Action ends on it. Null when nothing did. */
function failureOf(kind: Kind, { status, counts, findings }: Found): string | null {
  if (status === "passed") {
    return null;
  }
  if (isReady(kind)) {
    const inState = (outcome: string) =>
      pagesOf(findings.tests.filter(({ ready }) => ready?.outcome === outcome));
    const failed = inState("failed");
    const unseen = inState("undone").filter((title) => !failed.includes(title));
    const [stop] = findings.errors;
    return [
      ...(failed.length > 0 ? [`Does not hold: ${failed.join("; ")}.`] : []),
      ...(unseen.length > 0 ? [`Could not be seen: ${unseen.join("; ")}.`] : []),
      ...(stop === undefined ? [] : [`The check stopped before its end. ${stop}`]),
    ].join(" ");
  }
  if (kind === "pages") {
    // A page is opened on two screens, and is one page all the same.
    const failed = pagesOf(findings.tests.filter((test) => test.status === "failed"));
    const [stop] = findings.errors;
    return [
      ...(failed.length > 0
        ? [`${failed.length} of ${plural(pagesOf(findings.tests).length, "page")} failed.`]
        : []),
      ...(stop === undefined ? [] : [`The check stopped before its end. ${stop}`]),
    ].join(" ");
  }
  return counts.failed > 0
    ? `${counts.failed} of ${plural(totalOf(counts), "test")} failed.`
    : `The suite did not end well. ${findings.errors[0]?.split("\n")[0] ?? ""}`.trim();
}

const pagesOf = (tests: readonly TestEntry[]): string[] => [...new Set(tests.map(({ title }) => title))];

const totalOf = ({ passed, failed, flaky, skipped }: TestCounts): number => passed + failed + flaky + skipped;

function summaryOf(kind: Kind, outcome: Found): string {
  const { counts, warnings, findings } = outcome;
  if (kind !== "suite") {
    const total = pagesOf(findings.tests).length;
    const said =
      failureOf(kind, outcome) ??
      (kind === "pages" ? `${plural(total, "page")} opened without an error.` : "All of it holds.");
    return warnings === 0 ? said : `${said} ${plural(warnings, "warning")}.`;
  }
  return `${[
    `${counts.passed} passed`,
    `${counts.failed} failed`,
    ...(counts.flaky > 0 ? [`${counts.flaky} passed after another try`] : []),
    ...(counts.skipped > 0 ? [`${counts.skipped} skipped`] : []),
  ].join(", ")}.`;
}

/** The oldest reports go once those of a service weigh too much together. */
async function trimReports(deps: AppDeps, target: ServiceTarget): Promise<void> {
  let bytes = 0;
  for (const { id, reportBytes } of listTestRuns(deps.db, target)) {
    bytes += reportBytes ?? 0;
    if (reportBytes !== null && bytes > MAX_REPORTS_BYTES) {
      forgetReport(deps.db, id);
      await removeRunFile(deps, id, TEST_REPORT_FILE);
    }
  }
}

interface Finished {
  outcome: Outcome;
  playwright: string;
  /** When the tests themselves began, once the browser was ready. */
  startedAt: number;
  address: string;
  folder: string | null;
  sent: boolean;
}

/**
 * One run, from its turn to its place in the history. What it found is kept whether it passed or not:
 * a test that fails is a result, and only then does the Action fail.
 */
async function conduct(
  deps: AppDeps,
  ctx: ActionContext,
  target: ServiceTarget,
  kind: Kind,
  work: (folder: TestFolder) => Promise<Finished>,
  lane = testLane(deps),
): Promise<void> {
  await lane.run(
    ctx.signal,
    () => ctx.log("Waiting for the tests of another service to finish."),
    () =>
      withTestFolder(deps, async (folder) => {
        const { outcome, playwright, startedAt, address, folder: suiteFolder, sent } = await work(folder);
        ctx.signal.throwIfAborted();
        await keepFiles(deps, ctx.id, folder.output, outcome.files);
        insertTestRun(deps.db, {
          id: ctx.id,
          ...target,
          actionId: ctx.id,
          ...(isReady(kind) ? { kind: "suite", check: kind } : { kind }),
          status: outcome.status,
          counts: outcome.counts,
          warnings: outcome.warnings,
          address,
          folder: suiteFolder,
          sent,
          playwright,
          reportBytes: outcome.reportBytes,
          simulated: deps.tools.kind === "fake",
          findings: outcome.findings,
          startedAt: new Date(startedAt),
          durationMs: Math.max(0, deps.now() - startedAt),
        });
        await trimReports(deps, target);
        await sweepTestFiles(deps);
        ctx.log(summaryOf(kind, outcome));
        const failure = failureOf(kind, outcome);
        if (failure !== null) {
          throw new Error(failure);
        }
      }),
  );
}

export const sweepTestFiles = (deps: AppDeps): Promise<void> =>
  sweepRunFiles(deps, listRunIds(deps.db)).catch((error: unknown) => {
    deps.logger.warn({ err: error }, "Could not remove the files of old tests");
  });

function refusePages(reason: ServiceTests["pagesUnavailable"]): void {
  if (reason === "no_domain") {
    throw conflict("no_domain", "This service has no domain: there is no page to open. Give it one first.");
  }
  if (reason === "not_deployed") {
    throw conflict("service_not_deployed", "Deploy this service first: its pages are opened on its site.");
  }
  if (reason === "locked") {
    throw conflict(
      "site_locked",
      "Every site of this server is locked: nobody has a password for them yet. Choose what the server is for, or add a user, in its settings.",
    );
  }
}

/** Queues a check of the site's pages: those named here, or else those of the service's settings. */
function enqueuePages(
  deps: AppDeps,
  target: ServiceTarget,
  {
    paths,
    fresh = false,
    sandbox = false,
  }: { paths?: readonly string[]; fresh?: boolean; sandbox?: boolean },
  actorEmail: string | undefined,
): ActionRow {
  refusePages(pagesUnavailable(deps, target, requireService(deps, target)));
  return deps.actions.enqueue({
    type: PAGES_ACTION_TYPE,
    title: `Check the pages of ${nameOf(target)}`,
    ...target,
    actorEmail,
    run: (ctx) =>
      conduct(
        deps,
        ctx,
        target,
        "pages",
        async (folder) => {
          // Both may have changed while this waited for its turn.
          const record = requireService(deps, target);
          refusePages(pagesUnavailable(deps, target, record));
          const site = siteOf(deps, target) as Site;
          const checked = paths ?? readSettings(deps.db, target).paths;
          const found = await checkPages(
            deps,
            ctx,
            target,
            record,
            { site, paths: checked, settleMs: fresh ? SETTLE_MS : 0 },
            folder,
          );
          return { ...found, address: site.origin, folder: null, sent: false };
        },
        sandbox ? sandboxLane(deps) : undefined,
      ),
    // The same pages, opened once for everyone who asked. A check of other pages is another check.
    join: paths === undefined ? (waiting) => waiting : undefined,
  });
}

/** Queues one of the ready-made checks. Each has its own words, so nobody joins that of somebody else. */
function enqueueReady(
  deps: AppDeps,
  target: ServiceTarget,
  request: StartReadyRunRequest,
  { sandbox }: { sandbox: boolean },
  actorEmail: string | undefined,
): ActionRow {
  refusePages(pagesUnavailable(deps, target, requireService(deps, target)));
  return deps.actions.enqueue({
    type: READY_ACTION_TYPE,
    title: `${readyCheckName(request.kind, "en")} of ${nameOf(target)}`,
    ...target,
    actorEmail,
    run: (ctx) =>
      conduct(
        deps,
        ctx,
        target,
        request.kind,
        async (folder) => {
          // Both may have changed while this waited for its turn.
          const record = requireService(deps, target);
          refusePages(pagesUnavailable(deps, target, record));
          const site = siteOf(deps, target) as Site;
          const paths =
            request.kind === "sign-in" ? [] : (request.paths ?? readSettings(deps.db, target).paths);
          const found = await runReadyCheck(deps, ctx, target, record, { site, request, paths }, folder);
          return { ...found, address: site.origin, folder: null, sent: false };
        },
        sandbox ? sandboxLane(deps) : undefined,
      ),
  });
}

/** A suite is a program beside the service: whoever sends or starts one may run what they like there. */
async function requireSuiteAccess(
  deps: AppDeps,
  target: ServiceTarget,
  access: Access,
): Promise<ServiceRecord> {
  const record = requireService(deps, target);
  await requireHostAccessNow(deps, access, target, record);
  const reason = await suiteUnavailable(deps, target, record, access);
  if (reason === "not_supported") {
    throw conflict("suite_not_supported", "A suite runs beside an app or a box. This service is neither.");
  }
  if (reason === "not_deployed") {
    throw conflict("service_not_deployed", "Deploy this service first: the suite runs beside it.");
  }
  return record;
}

async function enqueueSuite(
  deps: AppDeps,
  target: ServiceTarget,
  request: StartSuiteRunRequest,
  { access, actorEmail }: Requester,
): Promise<ActionRow> {
  const record = await requireSuiteAccess(deps, target, access);
  if (request.upload === undefined && !isBoxRecord(record)) {
    throw badRequest(
      "suite_missing",
      "An app has no workspace to take a suite from: send the suite, as `opsifier tests run --from` does.",
    );
  }
  if (isBoxRecord(record)) {
    await requireRunningBox(deps, target, record);
  }
  const address = request.address ?? "internal";
  if (address === "public") {
    refusePages(pagesUnavailable(deps, target, record));
  }
  const sent: SentSuite | null =
    request.upload === undefined ? null : takeSuite(deps, target, request.upload);
  const run: SuiteRun = {
    folder: request.folder ?? (sent === null ? (readSettings(deps.db, target).suiteFolder ?? ".") : "."),
    sent,
    playwright: request.playwright ?? null,
    projects: request.projects ?? [],
    grep: request.grep ?? null,
    files: request.files ?? [],
    address,
    trace: request.trace ?? false,
    env: request.env ?? {},
  };
  const stillAllowed = holdToRequester(deps, access, target);
  let row: ActionRow;
  try {
    row = deps.actions.enqueue({
      type: SUITE_ACTION_TYPE,
      title: `Run the tests of ${nameOf(target)}`,
      ...target,
      actorEmail,
      run: async (ctx) => {
        await stillAllowed();
        await conduct(deps, ctx, target, "suite", async (folder) => {
          const found = await runSuite(
            deps,
            ctx,
            target,
            requireService(deps, target),
            siteOf(deps, target),
            run,
            folder,
          );
          return { ...found, folder: run.folder, sent: sent !== null };
        });
      },
    });
  } catch (error) {
    await sent?.discard();
    throw error;
  }
  if (sent !== null) {
    // It goes with the run it was sent for, whichever way that ends, started or not.
    const stopListening = deps.actions.onFinished((finished) => {
      if (finished.id === row.id) {
        stopListening();
        void sent.discard();
      }
    });
  }
  return row;
}

export async function startTestRun(
  deps: AppDeps,
  target: ServiceTarget,
  request: StartTestRunRequest,
  requester: Requester,
): Promise<ActionRow> {
  const sandbox = isSandboxKey(requester.access.principal);
  if (request.kind === "pages") {
    const { paths, justDeployed: fresh } = request;
    return enqueuePages(deps, target, { paths, fresh, sandbox }, requester.actorEmail);
  }
  if (request.kind !== "suite") {
    return enqueueReady(deps, target, request, { sandbox }, requester.actorEmail);
  }
  if (sandbox) {
    // A suite runs beside the service, where what the sandbox is held to doesn't count.
    throw forbidden(
      "sandbox_key",
      "This API key can only have the sites of its sandboxes looked at, and runs no suite.",
    );
  }
  return enqueueSuite(deps, target, request, requester);
}

/** Takes in a suite for the run that will name it. */
export async function uploadSuite(
  deps: AppDeps,
  target: ServiceTarget,
  upload: Upload,
  { access }: Requester,
): Promise<UploadedSuite> {
  await requireSuiteAccess(deps, target, access);
  return receiveSuite(deps, target, upload);
}

/** The checks the panel started by itself, which nobody is watching. */
const unattended = new WeakMap<AppDeps, Set<string>>();

function unattendedOf(deps: AppDeps): Set<string> {
  let ids = unattended.get(deps);
  if (ids === undefined) {
    ids = new Set();
    unattended.set(deps, ids);
  }
  return ids;
}

/** Opens the site's pages once a deployment succeeded, on a service that asks for it. */
export function checkAfterDeployment(deps: AppDeps, action: ActionRow): void {
  const { projectName, serviceName } = action;
  if (
    action.type !== deployActionType ||
    action.status !== "succeeded" ||
    projectName === null ||
    serviceName === null
  ) {
    return;
  }
  const target = { projectName, serviceName };
  const record = findService(deps.db, projectName, serviceName);
  if (
    record === undefined ||
    !readSettings(deps.db, target).afterDeploy ||
    pagesUnavailable(deps, target, record) !== null
  ) {
    return;
  }
  const actorEmail = action.actorEmail ?? undefined;
  try {
    const { id } = runAs({ origin: "system", actorEmail, detail: "After a deployment" }, () =>
      enqueuePages(deps, target, { fresh: true }, actorEmail),
    );
    unattendedOf(deps).add(id);
  } catch (error) {
    // The panel is on its way out, or the service is: the next deployment checks again.
    deps.logger.info({ err: error, ...target }, "The pages were not checked after the deployment");
  }
}

/** Says so when a check that nobody started found something wrong. */
export function announceFailure(deps: AppDeps, action: ActionRow): void {
  const ids = unattendedOf(deps);
  if (!ids.delete(action.id) || action.status !== "failed") {
    return;
  }
  const target = { projectName: action.projectName ?? "", serviceName: action.serviceName ?? "" };
  const row = findTestRun(deps.db, target, action.id);
  const failed = pagesOf((row?.findings.tests ?? []).filter(({ status }) => status === "failed"));
  emitEvent(deps, {
    id: `tests-failed:${action.id}`,
    name: "testsFailed",
    title: `The pages of ${nameOf(target)} have a problem`,
    body:
      row === undefined
        ? `They could not be checked after the deployment. ${action.error ?? ""}`.trim()
        : `${failureOf("pages", row) ?? ""} ${failed.slice(0, 5).join(", ")}${
            failed.length > 5 ? "…" : ""
          }`.trim(),
  });
}

/**
 * The same for a node. What its check found stays there, and it has nobody to tell: the panel hears how it ended. One
 * cut short because the node started again says nothing of the pages.
 */
export function announceFailureElsewhere(deps: AppDeps, action: ActionRow): void {
  const { id, node, type, status, origin, projectName, serviceName, error } = action;
  const isTheirs = node !== null && type === PAGES_ACTION_TYPE && origin === "system";
  if (!isTheirs || status !== "failed" || interruptedByRestart(action)) {
    return;
  }
  // The names of a project that this panel doesn't know there never come with it.
  if (projectName !== null && serviceName !== null) {
    emitEvent(deps, {
      id: `tests-failed:${id}`,
      name: "testsFailed",
      title: `The pages of ${nameOf({ projectName, serviceName })} have a problem`,
      body: error ?? "",
    });
  }
}

/** Profile checks reuse the isolated runner and its screenshots, without the box environment. */
export async function checkedSuite(
  deps: AppDeps,
  ctx: ActionContext,
  target: ServiceTarget,
  origin: string,
  config: string,
  specs: string[],
) {
  if (!specs.length) throw Error();
  const record = requireBox(deps, target);
  await requireRunningBox(deps, target, record);
  const run: SuiteRun = {
    folder: ".",
    sent: null,
    playwright: null,
    projects: [],
    grep: null,
    files: specs.map((spec) => `./${spec}`),
    address: "internal",
    trace: false,
    env: { BASE_URL: origin, PLAYWRIGHT_TEST_BASE_URL: origin },
    pinnedConfig: config,
    pinnedFiles: specs,
  };
  await conduct(deps, ctx, target, "suite", async (folder) => {
    const found = await runSuite(deps, ctx, target, record, null, run, folder);
    return { ...found, folder: run.folder, sent: false };
  });
}
