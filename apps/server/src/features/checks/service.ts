import { isIP } from "node:net";
import { type CheckReport, type CheckRequest, requestChecks } from "@opsifier/contract";
import { and, desc, eq, sql } from "drizzle-orm";
import { PROXY_CONTAINER, PROXY_ROLE_LABEL } from "../../bootstrap/proxy-container";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { siteChecks } from "../../core/db/schema";
import { badRequest } from "../../core/errors";
import { Lane } from "../../core/lane";
import { findAction } from "../actions/repo";
import { requireBox } from "../box/service";
import { runInWorkspace } from "../box/workspace-run";
import type { ResolvedDestination } from "../notifications/destinations";
import { capacityRefusal } from "../project-expiry/capacity";
import { documentOf } from "../project-profile/routes";
import { capture } from "../publication/files";
import { type Driver, hash, policy, type Result } from "../scenarios/engine";
import { findTestRun, type TestRunRow } from "../service-tabs/site-tests/repo";
import { checkedSuite } from "../service-tabs/site-tests/service";
import { gateCookies, siteOf, sitePassword } from "../service-tabs/site-tests/site";
import { SHARED_NETWORK } from "../services/compile/names";
import { reachesServer } from "../services/reach";
import { requireProject, requireService } from "../services/service";
import { probe, type Read, read, verdict } from "./probe";

const lanes = new WeakMap<AppDeps, Lane>();
const refuse = (): never => {
  throw badRequest("check_refused", "Check the declared origin, branch, test workspace and baseline.");
};
/** A service's public name may still point elsewhere. Only the panel proxy may receive its credentials. */
async function serviceProxy(d: AppDeps): Promise<ResolvedDestination> {
  const proxy = await d.docker.inspectPlainContainer(PROXY_CONTAINER);
  if (proxy?.state !== "running" || proxy.labels[PROXY_ROLE_LABEL] !== "proxy") return refuse();
  const address = proxy.networks.find((network) => network.name === SHARED_NETWORK)?.address;
  if (!address) return refuse();
  const family = isIP(address);
  if (family !== 4 && family !== 6) return refuse();
  return { address, family };
}
const newestFirst = [desc(siteChecks.createdAt), sql`rowid desc`];
export function history(d: AppDeps, project: string, reference?: string) {
  requireProject(d, project);
  return d.db
    .select()
    .from(siteChecks)
    .where(
      and(
        eq(siteChecks.projectName, project),
        reference === undefined ? undefined : eq(siteChecks.id, reference),
      ),
    )
    .orderBy(...newestFirst)
    .limit(50)
    .all()
    .map(({ report }) =>
      report.complete === undefined ? { ...report, complete: false, passed: false, resolved: [] } : report,
    );
}
function selectTarget(d: AppDeps, project: string, input: CheckRequest) {
  const doc = documentOf(d, project),
    p = doc.profile;
  const spec = doc.manifests.find((v) => v.id === input.branchId);
  if (!p || !spec || !p.branches.includes(input.branchId) || doc.missing.length || p.autonomy === "paused")
    return refuse();
  const t = { projectName: project, serviceName: input.service };
  const local = input.target === "service";
  const site = local ? siteOf(d, t) : null;
  const origin = site?.origin ?? input.target;
  const declared = p.targets.filter((v) => v.origin === origin);
  if (
    !origin.startsWith("https://") ||
    declared.length > 1 ||
    (!local && !declared.length) ||
    (local && !site) ||
    (["on_site", "no_production"].includes(p.autonomy) && !declared.some((v) => v.role === "staging"))
  )
    return refuse();
  if ((input.suite && !spec.manifest.playwright) || (input.critical && !spec.manifest.critical))
    return refuse();
  let workspace: string | undefined;
  if (input.critical || input.suite) {
    const box = requireBox(d, t);
    if (reachesServer(box) || box.spec.stopped) return refuse();
    workspace = hash(JSON.stringify([box.createdAt, box.spec]));
    const expires = requireProject(d, project).expiresAt;
    if (
      input.critical &&
      (!declared.some((v) => v.role === "staging") ||
        !expires ||
        expires.getTime() <= d.now() ||
        expires.getTime() > d.now() + 86400000)
    )
      return refuse();
  }
  const identity = hash(
    JSON.stringify([
      input.branchId,
      input.service,
      origin,
      local,
      ...(site ? [requireService(d, t).id] : []),
      spec.manifest.checks,
      input.critical && spec.manifest.critical,
      input.suite && spec.manifest.playwright,
      ...(workspace ? [workspace] : []),
    ]),
  );
  const reference =
    input.mode === "diff"
      ? d.db
          .select()
          .from(siteChecks)
          .where(
            and(
              eq(siteChecks.projectName, project),
              eq(siteChecks.identity, identity),
              eq(siteChecks.baseline, true),
              sql`json_extract(${siteChecks.report}, '$.complete') = 1`,
            ),
          )
          .orderBy(...newestFirst)
          .get()?.report
      : null;
  if (input.mode === "diff" && !reference) return refuse();
  return {
    spec,
    t,
    identity,
    reference,
    origin,
    site,
    stamp: hash(JSON.stringify([p, doc.updatedAt, spec, identity, reference?.id])),
  };
}
export const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object")
    return (
      "{" +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v))
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
};
/** Only a finished test can establish a known defect. Keep titles and paths out of the check report. */
export function suiteIssues(
  specs: string[],
  run: Pick<TestRunRow, "status" | "counts" | "findings"> | undefined,
) {
  if (!run || !specs.length) return null;
  const { tests, errors, omitted, notes } = run.findings;
  if (
    errors.length ||
    omitted ||
    notes.some((n) => n.code === "out-of-time" || n.code === "browser-missing") ||
    run.counts.skipped ||
    !specs.every((file) => tests.some((t) => t.file === file)) ||
    tests.some((t) => !t.file || !specs.includes(t.file) || t.status === "skipped") ||
    tests.length !== run.counts.passed + run.counts.failed + run.counts.flaky ||
    tests.filter((t) => t.status === "failed").length !== run.counts.failed ||
    tests.filter((t) => t.status === "flaky").length !== run.counts.flaky ||
    run.status !== (run.counts.failed ? "failed" : "passed")
  )
    return null;
  const names = tests.map((t) => hash(JSON.stringify([t.file, t.project, t.title])).slice(0, 24));
  if (new Set(names).size !== names.length) return null;
  return tests.flatMap((t, i) => (t.status === "passed" ? [] : ["playwright " + names[i] + " " + t.status]));
}

interface Binding {
  execution: NonNullable<CheckReport["execution"]>;
  verify: () => Promise<string>;
}
async function work(
  d: AppDeps,
  project: string,
  request: CheckRequest,
  ctx: ActionContext,
  stamp: string,
  get: Read,
  binding?: Binding,
) {
  const check = () => {
    const data = selectTarget(d, project, request);
    if (data.stamp !== stamp) throw Error();
    return data;
  };
  const { spec, t, identity, origin, site, reference } = check();
  async function verify() {
    if (binding && (await binding.verify()) !== binding.execution.files) return refuse();
    check();
  }
  await verify();
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(45 * 60000)]);
  const result = await probe(
    origin,
    spec.manifest.checks,
    {},
    signal,
    async (url, headers, requestSignal) => {
      const proxy = site ? await serviceProxy(d) : undefined;
      check();
      requestSignal.throwIfAborted();
      if (!proxy) return get(url, headers, requestSignal);
      const current = { ...headers };
      const auth = sitePassword(d, requireService(d, t));
      if (auth === "unknown") return refuse();
      if (auth)
        current.authorization =
          "Basic " + Buffer.from(auth.username + ":" + auth.password).toString("base64");
      const cookies = gateCookies(d, { origin, hosts: [url.hostname] });
      if (cookies.length) current.cookie = cookies.map((v) => v.name + "=" + v.value).join("; ");
      return get(url, current, requestSignal, proxy);
    },
    get === read ? 500 : 0,
  );
  const { issues, observations } = result;
  let complete = result.complete;
  let criticalDigest: string | null = null,
    suiteId: string | null = null;
  const command = async (argv: string[]) => {
    const res = await runInWorkspace(
      d,
      t,
      { command: argv, env: ["BASE_URL=" + origin] },
      { signal, timeoutMs: 120000, maxOutputBytes: 1024 * 1024 },
    );
    if (res.exitCode !== 0 || res.truncated) throw Error();
    return res.stdout.toString("utf8").trim();
  };
  if (request.critical || request.suite) {
    // Manual comparisons require a clean checkout. A scenario can differ only by its captured files.
    const inspect = async () => {
      await verify();
      if (
        capacityRefusal(d) ||
        (await command(["git", "rev-parse", "HEAD"])) !== spec.commit ||
        (await command(
          binding
            ? ["git", "ls-files", "--others", "--exclude-standard"]
            : ["git", "--no-optional-locks", "status", "--porcelain"],
        ))
      )
        return refuse();
    };
    const trackedFile = async (path: string) => {
      const entry = await command(["git", "ls-tree", "HEAD", "--", path]);
      if (
        !/^100(?:644|755) blob [a-f0-9]{40}(?:[a-f0-9]{24})?\t/.test(entry) ||
        entry.split("\t")[1] !== path
      )
        return refuse();
    };
    if (request.critical && spec.manifest.critical) {
      const c = spec.manifest.critical;
      await trackedFile(c.file);
      await inspect();
      criticalDigest = hash(canonical(JSON.parse(await command(c.command.split(/ +/)))));
      if (reference && criticalDigest !== reference.criticalDigest) issues.push("critical changed");
    }
    if (request.suite && spec.manifest.playwright) {
      const suite = spec.manifest.playwright;
      if (!suite.readOnlySpecs.length) return refuse();
      for (const f of [suite.config, ...suite.readOnlySpecs]) await trackedFile(f);
      await inspect();
      let threw = false;
      try {
        await checkedSuite(d, { ...ctx, signal }, t, origin, suite.config, suite.readOnlySpecs);
      } catch (error) {
        // A completed suite with assertion failures is recorded before the runner throws.
        signal.throwIfAborted();
        threw = true;
        // One that never ran has no run to read, and its own words are only in what it threw.
        if (error instanceof Error && error.message !== "" && findTestRun(d.db, t, ctx.id) === undefined) {
          ctx.log(error.message);
        }
      }
      const run = findTestRun(d.db, t, ctx.id);
      if (run) suiteId = run.id;
      const failures = suiteIssues(suite.readOnlySpecs, run);
      if (!failures || threw !== (run?.status === "failed")) {
        complete = false;
        issues.push("playwright incomplete");
      } else issues.push(...failures);
    }
    await inspect();
  }
  await verify();
  signal.throwIfAborted();
  const report: CheckReport = {
    id: ctx.id,
    project,
    request,
    origin,
    commit: spec.commit,
    at: new Date(d.now()).toISOString(),
    baseline: reference?.id ?? null,
    observations,
    complete,
    ...verdict(issues, reference?.added, complete),
    criticalDigest,
    suiteId,
    ...(binding ? { execution: binding.execution } : {}),
  };
  d.db
    .insert(siteChecks)
    .values({
      projectName: project,
      id: ctx.id,
      identity,
      baseline: request.mode === "baseline" && complete,
      report,
      createdAt: new Date(report.at),
    })
    .run();
  return report;
}
export function enqueue(
  d: AppDeps,
  project: string,
  input: CheckRequest,
  actorEmail?: string,
  get: Read = read,
  binding?: Binding,
) {
  const { stamp } = selectTarget(d, project, input);
  if (d.tools.kind === "fake" && get === read) return refuse();
  const lane = lanes.get(d) ?? new Lane();
  lanes.set(d, lane);
  return d.actions.enqueue({
    type: "checks.run",
    projectName: project,
    title: "Site checks " + input.mode + " for " + project,
    actorEmail,
    run: async (ctx) => {
      const report = await lane
        .run(
          ctx.signal,
          () => ctx.log("Waiting for another site check."),
          () => work(d, project, input, ctx, stamp, get, binding),
        )
        .catch(() => {
          throw Error("Site checks could not finish.");
        });
      if (!report.complete) throw Error("Incomplete site checks. See the check report.");
      if (!report.passed && input.mode !== "baseline") throw Error("New site issues. See the check report.");
    },
  });
}
export function checksDriver(get: Read): Driver {
  return async (d, r, s, recovering): Promise<Result> => {
    const doc = documentOf(d, r.project);
    const p = doc.profile;
    const manifest = doc.manifests.find((m) => m.id === r.input.branchId)?.manifest;
    const fix = r.input.kind === "security-fix-composer" || r.input.kind === "security-fix-node";
    const suite = fix && !!manifest?.playwright;
    const critical = fix && !!manifest?.critical;
    const role = r.input.kind === "custom" ? r.input.recipe?.target : fix ? "staging" : "production";
    if (!role) return { state: "review" };
    const targets = p?.targets.filter((v) => v.role === role);
    if (targets?.length !== 1 || !targets[0]) return { state: "review" };
    const target = { projectName: r.project, serviceName: r.input.service };
    const local = siteOf(d, target)?.origin === targets[0].origin;
    const update = r.steps.find((step) => step.type === "update" && step.status === "succeeded");
    const advanced = suite || critical;
    const bound = advanced || (local && r.input.publish);
    if (
      bound &&
      (!update?.evidence.files ||
        !r.steps.some(
          (s) => s.type === "approval" && s.status === "succeeded" && s.evidence.approve === true,
        ))
    )
      return { state: "review" };
    // An external site can be checked independently, but cannot attest to files in a box.
    const bind = async () => {
      if (!bound || !update?.evidence.files) return "";
      if (policy(d, r.project, r.input).hash !== r.policyHash) throw Error();
      const box = requireBox(d, target);
      if (
        reachesServer(box) ||
        box.spec.stopped ||
        hash(JSON.stringify([box.createdAt, box.spec])) !== update.evidence.box
      )
        throw Error();
      const { digest } = await capture(d, r);
      if (digest !== update.evidence.files || policy(d, r.project, r.input).hash !== r.policyHash)
        throw Error();
      return digest;
    };
    const input = requestChecks.parse({
      branchId: r.input.branchId,
      service: r.input.service,
      target: local ? "service" : targets[0].origin,
      mode: "diff",
      suite,
      critical,
    });
    const { reference } = selectTarget(d, r.project, input);
    if (
      !reference ||
      (advanced && reference.commit !== r.commit) ||
      (suite && !reference.suiteId) ||
      (critical && !reference.criticalDigest)
    )
      return { state: "review" };
    if (recovering) {
      if (!s.actionId || s.evidence.baseline !== reference.id) return { state: "review" };
      const action = findAction(d.db, s.actionId);
      if (action && ["queued", "running"].includes(action.status)) return { state: "running" };
      const report = d.db
        .select()
        .from(siteChecks)
        .where(and(eq(siteChecks.id, s.actionId), eq(siteChecks.projectName, r.project)))
        .get()?.report;
      if (report) {
        if (
          report.id !== s.actionId ||
          report.project !== r.project ||
          report.commit !== r.commit ||
          report.origin !== targets[0].origin ||
          report.baseline !== reference.id ||
          canonical(report.request) !== canonical(input) ||
          !report.complete ||
          (bound && (report.execution?.id !== r.id || report.execution.files !== s.evidence.binding)) ||
          (suite && report.suiteId !== report.id) ||
          (critical && report.passed && report.criticalDigest !== reference.criticalDigest) ||
          (report.passed && action && action.status !== "succeeded")
        )
          return { state: "review" };
        const candidate = await bind();
        if (candidate !== s.evidence.binding) return { state: "review" };
        return {
          state: report.passed ? "done" : "failed",
          evidence: {
            report: report.id,
            digest: hash(JSON.stringify(report)),
            known: report.known.length,
            candidate: local ? candidate : "",
            ...(suite && report.suiteId
              ? {
                  suiteId: report.suiteId,
                  playwright: ![...report.known, ...report.added].some((issue) =>
                    issue.startsWith("playwright "),
                  ),
                }
              : {}),
            ...(critical ? { critical: report.criticalDigest === reference.criticalDigest } : {}),
          },
        };
      }
      return { state: "review" };
    }
    const binding = await bind();
    if (selectTarget(d, r.project, input).reference?.id !== reference.id) return { state: "review" };
    return {
      state: "running",
      actionId: enqueue(
        d,
        r.project,
        input,
        undefined,
        get,
        binding ? { execution: { id: r.id, files: binding }, verify: bind } : undefined,
      ).id,
      evidence: { binding, baseline: reference.id },
    };
  };
}
export const checkStep = checksDriver(read);
