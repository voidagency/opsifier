import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { panelProfile, projectManifest, requestChecks, startScenario } from "@opsifier/contract";
import { expect, it, vi } from "vitest";
import { PROXY_CONTAINER, PROXY_ROLE_LABEL } from "../../bootstrap/proxy-container";
import { siteChecks } from "../../core/db/schema";
import type { FakeTools } from "../../core/tools";
import { call, createTestContext, setupAdmin, TEST_ORIGIN, type TestContext } from "../../testing/harness";
import { findAction } from "../actions/repo";
import { requireBox } from "../box/service";
import { track } from "../dependency-watch/service";
import { deliveries, subscribe } from "../events/outbox";
import { saveExpiry } from "../project-expiry/repo";
import { documentOf, refreshManifest, saveProfile } from "../project-profile/routes";
import * as files from "../publication/files";
import { drive } from "../scenarios/driver";
import { createRun, type Driver, getRun, hash, tick } from "../scenarios/engine";
import { feature as scenarios } from "../scenarios/routes";
import { findTestRun } from "../service-tabs/site-tests/repo";
import * as sites from "../service-tabs/site-tests/site";
import { SHARED_NETWORK } from "../services/compile/names";
import { probe, type Read, verdict } from "./probe";
import { canonical, checkStep, checksDriver, enqueue, history, suiteIssues } from "./service";

const signal = new AbortController().signal,
  origin = "https://example.org";
const page = {
  status: 200,
  ms: 34,
  days: 50,
  headers: { "x-frame-options": "deny" },
  body: "<title>Shop</title><h1>Home</h1>Welcome",
};
const criteria = projectManifest.shape.checks.parse({
  pages: [{ path: "/", redirects: ["/home"], includes: ["Welcome"], excludes: ["error"] }],
  headers: ["X-Frame-Options"],
  forbidden: ["/private"],
  robots: true,
  sitemap: "/sitemap.xml",
  outage: ["Maintenance"],
  cache: "query",
});
it("checks only declared redirects, headers, status, certificate, text, robots, forbidden paths and sitemap entries", async () => {
  const get: Read = async (url, headers) => {
    expect(url.origin).toBe(origin);
    expect(headers.authorization).toBe("private-value");
    expect(url.searchParams.has("_opsifier")).toBe(true);
    switch (url.pathname) {
      case "/":
        return { ...page, status: 302, headers: { location: "/home" } };
      case "/robots.txt":
        return { ...page, body: "User-agent: *" };
      case "/sitemap.xml":
        return {
          ...page,
          body: "<urlset><url><loc>https://example.org/contact</loc><lastmod>2020-01-01</lastmod></url></urlset>",
        };
      case "/private":
        return { ...page, status: 410 };
      default:
        return page;
    }
  };
  const result = await probe(origin, criteria, { authorization: "private-value" }, signal, get, 0);
  expect(result.complete).toBe(true);
  expect(result.issues).toEqual([]);
  expect(result.observations).toHaveLength(6);
  expect(JSON.stringify(result)).not.toContain("private-value");
  expect(JSON.stringify(result)).not.toContain("Welcome");
});
it("does not follow another origin, even when supplied with a credential", async () => {
  const get = vi.fn(async () => ({
    ...page,
    status: 302,
    headers: { location: "https://other.example/home" },
  }));
  const result = await probe(
    origin,
    { ...criteria, robots: false, sitemap: undefined, forbidden: [] },
    { authorization: "private" },
    signal,
    get,
    0,
  );
  expect(get).toHaveBeenCalledTimes(1);
  expect(result.issues).toEqual(["/#0 redirect"]);
  expect(result.complete).toBe(false);
});
it("compares individual Playwright failures and rejects missing or incomplete suites", () => {
  const spec = "tests/home.spec.ts";
  const sample = (title: string) => ({
    status: "failed" as const,
    counts: { passed: 0, failed: 1, flaky: 0, skipped: 0 },
    findings: {
      tests: [
        {
          file: spec,
          title,
          status: "failed" as const,
          project: "chromium",
          line: 10,
          retries: 0,
          durationMs: 10,
          pictures: [],
          errors: [],
          page: null,
          problems: [],
          ready: null,
        },
      ],
      omitted: 0,
      errors: [],
      notes: [],
      links: [],
    },
  });
  const previous = sample("first failing case");
  expect(
    suiteIssues([spec], {
      ...previous,
      status: "passed",
      counts: { passed: 1, failed: 0, skipped: 0, flaky: 0 },
      findings: {
        ...previous.findings,
        tests: previous.findings.tests.map((t) => ({ ...t, status: "passed" })),
      },
    }),
  ).toEqual([]);
  const known = suiteIssues([spec], previous);
  const changed = suiteIssues([spec], sample("second failing case"));
  if (!known || !changed) throw Error();
  expect(known).toHaveLength(1);
  expect(known.join("")).not.toContain("first failing case");
  expect(verdict(known, known).passed).toBe(true);
  expect(verdict(changed, known).passed).toBe(false);
  expect(suiteIssues([spec], undefined)).toBeNull();
  expect(suiteIssues([spec, "missing.spec.ts"], previous)).toBeNull();
  expect(suiteIssues([spec], { ...previous, findings: { ...previous.findings, omitted: 2 } })).toBeNull();
  expect(
    suiteIssues([spec], { ...previous, findings: { ...previous.findings, errors: ["interrupted"] } }),
  ).toBeNull();
  expect(
    suiteIssues([spec], {
      ...previous,
      findings: { ...previous.findings, notes: [{ code: "out-of-time", detail: null }] },
    }),
  ).toBeNull();
});

it("recognises existing defects separately from new and resolved defects", async () => {
  const bad = await probe(
    origin,
    criteria,
    {},
    signal,
    async (u): ReturnType<Read> =>
      u.pathname === "/"
        ? { ...page, status: 301, headers: { location: "/home" } }
        : {
            ...page,
            status: 503,
            days: 1,
            ms: 12000,
            headers: {},
            body: "<script><h1>fake</h1></script>Maintenance error",
          },
    0,
  );
  for (const issue of [
    "title",
    "h1",
    "certificate",
    "time",
    "missing 0",
    "forbidden 0",
    "forbidden 1",
    "header X-Frame-Options",
    "exposed",
    "robots invalid",
    "sitemap date",
    "sitemap invalid",
  ])
    expect(bad.issues.some((s) => s.includes(issue))).toBe(true);
  expect(verdict(bad.issues, bad.issues)).toMatchObject({ passed: true, added: [] });
  expect(verdict(["x", "y"], ["x", "z"])).toEqual({
    passed: false,
    added: ["y"],
    known: ["x"],
    resolved: ["z"],
  });
  expect(canonical({ b: 2, a: [1, 2] })).toBe(canonical({ a: [1, 2], b: 2 }));
});
async function prepare(c: TestContext, advanced = false) {
  const admin = await setupAdmin(c.app);
  await call(c.app, "/api/v1/projects", {
    cookie: admin,
    method: "POST",
    origin: TEST_ORIGIN,
    body: { name: "shop" },
  });
  const roots = [{ directory: ".", manager: "composer" as const }];
  const branch = track(c.deps, "shop", {
    provider: "github",
    repository: "example/shop",
    branch: "main",
    role: "staging",
    roots,
    expiresAt: new Date(c.deps.now() + 86400000).toISOString(),
  });
  saveProfile(
    c.deps,
    "shop",
    panelProfile.parse({
      autonomy: "approval",
      decidedOn: "2024-01-01",
      decisionSource: "Operations",
      approvers: { role: "admin", userIds: [] },
      windows: [],
      blackouts: [],
      targets: [{ role: "staging", origin: "https://example.org", hosting: "other", accessRef: "staging" }],
      branches: [branch.id],
      trackerProjects: [],
      supervisor: "Ops",
      host: "Provider",
      cdn: null,
      hazards: [],
    }),
  );
  await refreshManifest(c.deps, "shop", branch.id, undefined, async (url) =>
    Response.json(
      String(url).includes("branches/")
        ? { commit: { sha: "a".repeat(40) } }
        : {
            version: 1,
            roots,
            tests: ["composer test"],
            ...(advanced
              ? {
                  playwright: { config: "playwright.config.ts", readOnlySpecs: ["checkout.spec.ts"] },
                  critical: { file: "compare.js", command: "node compare.js" },
                }
              : {}),
            checks: { pages: [{ path: "/" }] },
            build: { kind: "docker", dockerfile: "Dockerfile", tag: "release" },
            minimum: [],
          },
    ),
  );

  const input = requestChecks.parse({
    mode: "baseline",
    branchId: branch.id,
    target: origin,
    service: "box",
  });
  const run = async (mode: "baseline" | "diff", get: Read, service = input.service) => {
    const job = enqueue(c.deps, "shop", { ...input, mode, service }, undefined, get);
    await vi.waitFor(() => expect(["succeeded", "failed"]).toContain(findAction(c.deps.db, job.id)?.status));
    const report = history(c.deps, "shop").find((v) => v.id === job.id);
    if (!report) throw Error("Missing check report");
    return { report, action: findAction(c.deps.db, job.id) };
  };
  return { input, run, admin };
}

it("keeps the last usable baseline when a newer read fails and never claims unresolved checks were fixed", async () => {
  const c = await createTestContext();
  try {
    const { run } = await prepare(c);
    const broken: Read = async () => ({ ...page, body: "<title>Shop</title>" });
    const offline: Read = async () => {
      throw Error("offline");
    };
    const before = await run("baseline", broken);
    c.advance(1);
    const aborted = await run("baseline", offline);
    expect(aborted.action?.status).toBe("failed");
    expect(aborted.report).toMatchObject({ complete: false, passed: false });
    const missed = await run("diff", offline);
    expect(missed.report).toMatchObject({
      baseline: before.report.id,
      passed: false,
      complete: false,
      resolved: [],
    });
    expect((await run("diff", broken)).report).toMatchObject({
      complete: true,
      baseline: before.report.id,
      passed: true,
      known: ["/#0 h1"],
    });
  } finally {
    await c.close();
  }
});

it("does not use a rejected authentication challenge as a baseline", async () => {
  const c = await createTestContext();
  try {
    const { run, input } = await prepare(c);
    const denied = await run("baseline", async () => ({ ...page, status: 401 }));
    expect(denied.action?.status).toBe("failed");
    expect(() => enqueue(c.deps, "shop", { ...input, mode: "diff" }, undefined, async () => page)).toThrow();
  } finally {
    await c.close();
  }
});

async function prepareLocal(c: TestContext) {
  const { input, admin } = await prepare(c);
  const created = await call(c.app, "/api/v1/projects/shop/services", {
    method: "POST",
    origin: TEST_ORIGIN,
    cookie: admin,
    body: { name: input.service },
  });
  expect(created.status).toBe(201);
  return input;
}

it("only sends site credentials through the panel proxy and never exports them", async () => {
  const c = await createTestContext();
  try {
    const input = await prepareLocal(c);
    const password = randomBytes(24).toString("hex");
    const expected = "Basic " + Buffer.from("tester:" + password).toString("base64");
    vi.spyOn(sites, "siteOf").mockReturnValue({ origin, hosts: [new URL(origin).hostname] });
    vi.spyOn(sites, "sitePassword").mockReturnValue({ username: "tester", password });
    const inspect = vi.spyOn(c.docker, "inspectPlainContainer").mockResolvedValue(null);
    const seen: { authorized: boolean; address?: string; origin: string }[] = [];
    const get: Read = async (url, headers, _signal, peer) => {
      seen.push({
        authorized: headers.authorization === expected,
        address: peer?.address,
        origin: url.origin,
      });
      return page;
    };
    const local = async () => {
      const job = enqueue(c.deps, "shop", { ...input, target: "service" }, undefined, get);
      await vi.waitFor(() =>
        expect(["failed", "succeeded"]).toContain(findAction(c.deps.db, job.id)?.status),
      );
      return findAction(c.deps.db, job.id)?.status;
    };
    expect(await local()).toBe("failed");
    expect(seen).toHaveLength(0);
    const proxy = {
      id: "proxy",
      name: PROXY_CONTAINER,
      state: "running" as const,
      image: "proxy",
      env: [],
      labels: { [PROXY_ROLE_LABEL]: "proxy" },
      binds: [],
      ports: [443],
      udpPorts: [],
      exitCode: null,
      startedAt: null,
      restartCount: 0,
      logsBounded: true,
      networks: [{ name: SHARED_NETWORK, id: "shared", address: "10.23.0.5" }],
    };
    inspect.mockResolvedValue({ ...proxy, labels: {} });
    expect(await local()).toBe("failed");
    expect(seen).toHaveLength(0);
    inspect.mockResolvedValue(proxy);
    expect(await local()).toBe("succeeded");
    expect(inspect).toHaveBeenCalledWith(PROXY_CONTAINER);
    expect(seen).toEqual([{ authorized: true, address: "10.23.0.5", origin }]);
    const exported = JSON.stringify(history(c.deps, "shop"));
    expect(exported.includes(password) || exported.includes(expected)).toBe(false);
    const external = enqueue(c.deps, "shop", input, undefined, get);
    await vi.waitFor(() => expect(findAction(c.deps.db, external.id)?.status).toBe("succeeded"));
    expect(seen.at(-1)).toEqual({ authorized: false, address: undefined, origin });
  } finally {
    vi.restoreAllMocks();
    await c.close();
  }
});

it("refuses ambiguous production and staging addresses for a service", async () => {
  const c = await createTestContext();
  try {
    const input = await prepareLocal(c);
    const profile = documentOf(c.deps, "shop").profile;
    const first = profile?.targets[0];
    if (!profile || !first) throw Error();
    saveProfile(c.deps, "shop", {
      ...profile,
      autonomy: "no_production",
      targets: [first, { ...first, role: "production" }],
    });
    vi.spyOn(sites, "siteOf").mockReturnValue({ origin, hosts: [new URL(origin).hostname] });
    expect(() =>
      enqueue(c.deps, "shop", { ...input, target: "service" }, undefined, async () => page),
    ).toThrow();
  } finally {
    vi.restoreAllMocks();
    await c.close();
  }
});

it.each([
  { status: 200, custom: false },
  { status: 503, custom: false },
  { status: 200, custom: true },
  { status: 503, custom: true },
])(
  "recovers HTTP checks without replay after restart (status $status, custom $custom)",
  async ({ status, custom }) => {
    const c = await createTestContext();
    try {
      await scenarios.shutdown?.(c.deps);
      const { input, run, admin } = await prepare(c, true);
      subscribe(c.deps, "shop", {
        endpoint: "https://receiver.example.org/events",
        secret: randomBytes(24).toString("hex"),
        types: ["checks.passed", "checks.failed", "scenario.succeeded", "scenario.failed"],
        minimum: "unknown",
      });
      const profile = documentOf(c.deps, "shop").profile;
      if (!profile) throw Error();
      saveProfile(c.deps, "shop", {
        ...profile,
        targets: profile.targets.map((t) => ({ ...t, role: "production" })),
      });
      const base = (await run("baseline", async () => page)).report;
      const execution = createRun(
        c.deps,
        "shop",
        startScenario.parse({
          ...(custom
            ? {
                kind: "custom",
                recipe: { name: "public-site", steps: ["wait", "checks"], target: "production" },
              }
            : { kind: "post-deploy-checks" }),
          key: "after-deployment",
          service: input.service,
          branchId: input.branchId,
          waitSeconds: 5,
        }),
        "tester@example.org",
      );
      const get = vi.fn<Read>(async () => ({ ...page, status }));
      const check = checksDriver(get);
      const driver: Driver = (d, r, s, recovering) =>
        s.type === "checks" ? check(d, r, s, recovering) : drive(d, r, s, recovering);
      await tick(c.deps, driver);
      c.advance(4999);
      await tick(c.deps, driver);
      expect(getRun(c.deps, "shop", execution.id).state).toBe("waiting");
      expect(get).not.toHaveBeenCalled();
      c.advance(1);
      await tick(c.deps, driver);
      await vi.waitFor(() => expect(history(c.deps, "shop")).toHaveLength(2));
      const report = history(c.deps, "shop")[0];
      expect(report).toMatchObject({
        baseline: base.id,
        origin,
        passed: status === 200,
        request: { suite: false, critical: false },
      });
      if (!report) throw Error();
      await vi.waitFor(() =>
        expect(findAction(c.deps.db, report.id)?.status).toBe(status === 200 ? "succeeded" : "failed"),
      );
      const next = await c.restart();
      await scenarios.shutdown?.(next.deps);
      for (let i = 0; i < 4; i++) await tick(next.deps, driver);
      const finished = getRun(next.deps, "shop", execution.id);
      expect(finished.state).toBe(status === 200 ? "succeeded" : "failed");
      expect(finished.steps.find((s) => s.type === "checks")).toMatchObject({
        attempts: 1,
        actionId: report.id,
        evidence: { report: report.id, digest: hash(JSON.stringify(report)) },
      });
      expect(finished.steps.at(-1)).toMatchObject({
        type: "cleanup",
        status: "succeeded",
        evidence: { boxStopped: false },
      });
      expect(get).toHaveBeenCalledTimes(1);
      const events = deliveries(next.deps, "shop").map(({ event }) => event);
      expect(events).toHaveLength(2);
      const comparison = events.find((e) => e.type.startsWith("checks."));
      const outcome = events.find((e) => e.type.startsWith("scenario."));
      expect(comparison).toMatchObject({
        type: status === 200 ? "checks.passed" : "checks.failed",
        service: input.service,
        data: { reference: report.id, mode: "diff" },
      });
      expect(outcome).toMatchObject({
        type: status === 200 ? "scenario.succeeded" : "scenario.failed",
        service: input.service,
        data: { run: execution.id, status: finished.state },
      });
      if (!comparison || !outcome) throw Error("Missing event");
      // The signed URL must still identify the report once it drops off the recent list.
      const recent = next.deps.db
        .select()
        .from(siteChecks)
        .all()
        .find((v) => v.id === report.id);
      if (!recent) throw Error("Missing persisted report");
      for (let i = 0; i < 50; i++) {
        const id = `newer${i}`;
        next.deps.db
          .insert(siteChecks)
          .values({ ...recent, id, report: { ...report, id }, createdAt: new Date(next.deps.now() + i + 1) })
          .run();
      }
      expect(history(next.deps, "shop").some((r) => r.id === report.id)).toBe(false);
      const reports = await call<{ items: { id: string }[] }>(next.app, comparison.evidence, {
        cookie: admin,
      });
      expect(reports.status).toBe(200);
      expect(reports.body.items.map((r) => r.id)).toEqual([report.id]);
      expect(reports.body.items[0]).toEqual(report);
      const missing = await call<{ items: unknown[] }>(
        next.app,
        "/api/v1/projects/shop/checks?reference=missing",
        { cookie: admin },
      );
      expect(missing.body.items).toEqual([]);
      expect(
        (
          await call(next.app, "/api/v1/projects", {
            method: "POST",
            origin: TEST_ORIGIN,
            cookie: admin,
            body: { name: "other" },
          })
        ).status,
      ).toBe(201);
      const other = await call<{ items: unknown[] }>(
        next.app,
        comparison.evidence.replace("/projects/shop/", "/projects/other/"),
        { cookie: admin },
      );
      expect(other.status).toBe(200);
      expect(other.body.items).toEqual([]);
      const archive = await call<{ jsonl: string }>(next.app, outcome.evidence, { cookie: admin });
      expect(archive.status).toBe(200);
      expect(
        archive.body.jsonl
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toContainEqual(
        expect.objectContaining({ run: execution.id, type: "checks", actionId: comparison.data.reference }),
      );
    } finally {
      await c.close();
    }
  },
);

it("recovers only the comparison bound to this service and baseline", async () => {
  const c = await createTestContext();
  try {
    const { run, input } = await prepare(c);
    const read: Read = async () => page;
    const baseline = (await run("baseline", read)).report.id;
    const match = (await run("diff", read)).report;
    const other = (await run("baseline", read, "second")).report.id;
    const wrong = (await run("diff", read, "second")).report;
    const execution = createRun(
      c.deps,
      "shop",
      startScenario.parse({
        key: "case1",
        kind: "security-fix-composer",
        advisory: "SA-1",
        service: input.service,
        branchId: input.branchId,
        update: {
          manager: "composer",
          folder: ".",
          packages: [{ name: "example/example", to: "exact", version: "1.1.0" }],
        },
      }),
      "test@example.org",
    );
    const step = execution.steps.find((s) => s.type === "checks");
    if (!step) throw Error();
    const recover = (actionId: string, reference: string) =>
      checkStep(
        c.deps,
        execution,
        { ...step, actionId, evidence: { binding: "", baseline: reference } },
        true,
      );
    expect((await recover(match.id, baseline)).state).toBe("done");
    expect((await recover(wrong.id, other)).state).toBe("review");
    expect((await recover(match.id, other)).state).toBe("review");
    const newest = (await run("baseline", read)).report.id;
    expect((await run("diff", read)).report.baseline).toBe(newest);
    expect((await recover(match.id, baseline)).state).toBe("review");
  } finally {
    await c.close();
  }
});

it("loads a declared target and persists its baseline and regression independently of actions", async () => {
  const c = await createTestContext();
  try {
    const { input } = await prepare(c);
    expect(() =>
      enqueue(c.deps, "shop", { ...input, target: "https://other.example" }, undefined, async () => page),
    ).toThrow();
    expect(() => enqueue(c.deps, "shop", { ...input, mode: "diff" }, undefined, async () => page)).toThrow();
    subscribe(c.deps, "shop", {
      endpoint: "https://example.org/events",
      secret: "test".repeat(10),
      types: ["checks.passed", "checks.failed"],
      minimum: "unknown",
    });
    const check = async (mode: "baseline" | "diff", status: number) => {
      const job = enqueue(c.deps, "shop", { ...input, mode }, undefined, async () => ({
        ...page,
        status,
        body: "<title>Shop</title>",
      }));
      const find = () => history(c.deps, "shop").find((v) => v.id === job.id);
      await vi.waitFor(() => expect(find()).toBeDefined());
      return find();
    };
    const before = await check("baseline", 200);
    expect(await check("diff", 200)).toMatchObject({ baseline: before?.id, known: ["/#0 h1"], passed: true });
    expect(await check("diff", 500)).toMatchObject({
      baseline: before?.id,
      known: ["/#0 h1"],
      added: ["/#0 status 500"],
      passed: false,
    });
    await vi.waitFor(() =>
      expect(
        deliveries(c.deps, "shop")
          .map((d) => d.event.type)
          .sort(),
      ).toEqual(["checks.failed", "checks.passed"]),
    );
    expect(deliveries(c.deps, "shop").map((d) => d.event.data.reference)).not.toContain(before?.id);
  } finally {
    await c.close();
  }
});

it("compares declared Playwright and critical checks in an expiring box and binds the evidence to the reviewed files", async () => {
  const c = await createTestContext();
  try {
    const { input, admin } = await prepare(c, true);
    const ref = { projectName: "shop", serviceName: "box" };
    const api = (path: string, body: unknown, method = "POST") =>
      call<{ id: string }>(c.app, "/api/v1/projects/shop/" + path, {
        method,
        body,
        cookie: admin,
        origin: TEST_ORIGIN,
      });
    await api("box", { name: "box", preset: null });
    expect((await api("services/box/box/modules", { node: { version: "24" } }, "PUT")).status).toBe(200);
    const job = await api("services/box/deploy", {});
    await vi.waitFor(() => expect(findAction(c.deps.db, job.body.id)?.status).toBe("succeeded"));
    const get: Read = async () => page;
    const request = { ...input, suite: true, critical: true };
    const baseline = () => enqueue(c.deps, "shop", request, undefined, get);
    expect(baseline).toThrow();
    saveExpiry(
      c.deps.db,
      "shop",
      { expiresAt: new Date(c.deps.now() + 3600000), deleteVolumes: true },
      new Date(c.deps.now()),
    );
    const previous = c.docker.execHandler;
    let result = '{"passed":true,"count":1}';
    const commands: string[] = [];
    c.docker.execHandler = (o) => {
      const [cmd, verb] = o.command.slice(5);
      if (cmd === "git")
        return {
          exitCode: 0,
          output:
            verb === "rev-parse"
              ? "a".repeat(40) + "\n"
              : verb === "ls-tree"
                ? "100644 blob " + "b".repeat(40) + "\t" + o.command.at(-1) + "\n"
                : "",
        };
      if (cmd === "node" && verb === "compare.js") {
        commands.push(verb);
        return { exitCode: 0, output: result };
      }
      return previous?.(o);
    };
    const waitFor = async (id: string) => {
      await vi.waitFor(() => expect(["succeeded", "failed"]).toContain(findAction(c.deps.db, id)?.status), {
        timeout: 5000,
      });
      const report = history(c.deps, "shop").find((v) => v.id === id);
      if (!report) throw Error("Missing check report");
      return report;
    };
    const tools = c.deps.tools as FakeTools;
    let given: unknown;
    tools.handler = ({ args }) => {
      const folder = args.map((arg) => /"source=([^"]*)","target=\/input"/.exec(arg)?.[1]).find(Boolean);
      if (args.includes("/input/suite.mjs") && folder)
        given = JSON.parse(readFileSync(join(folder, "input.json"), "utf8"));
      return undefined;
    };
    const base = await waitFor(baseline().id);
    tools.handler = undefined;
    expect(given).toMatchObject({ files: ["./checkout.spec.ts"], only: ["checkout.spec.ts"] });
    expect(base.complete).toBe(true);
    expect(base.suiteId).toBe(base.id);
    expect(base.criticalDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(findTestRun(c.deps.db, ref, base.id)?.findings.tests.some((t) => t.pictures.length > 0)).toBe(
      true,
    );
    const run = createRun(
      c.deps,
      "shop",
      startScenario.parse({
        key: "sandbox",
        kind: "security-fix-composer",
        advisory: "SA-1",
        service: input.service,
        branchId: input.branchId,
        update: {
          manager: "composer",
          folder: ".",
          packages: [{ name: "example/example", to: "exact", version: "1.1.0" }],
        },
      }),
      "test@example.org",
    );
    const step = run.steps.find((s) => s.type === "checks");
    const update = run.steps.find((s) => s.type === "update");
    const approval = run.steps.find((s) => s.type === "approval");
    if (!step || !update || !approval) throw Error();
    const box = requireBox(c.deps, ref);
    const digest = hash("bound");
    const capture = vi.spyOn(files, "capture").mockResolvedValue({ digest, files: new Map() });
    update.status = "succeeded";
    update.evidence = { box: hash(JSON.stringify([box.createdAt, box.spec])), files: digest };
    result = '{"count":1,"passed":true}';
    const drive = checksDriver(get);
    expect((await drive(c.deps, run, step, false)).state).toBe("review");
    approval.status = "succeeded";
    approval.evidence = { approve: true };
    const started = await drive(c.deps, run, step, false);
    if (!started.actionId || !started.evidence) throw Error("Missing comparison action");
    const comparison = await waitFor(started.actionId);
    expect(comparison.passed).toBe(true);
    expect(comparison.execution).toEqual({ id: run.id, files: digest });
    const pending = { ...step, actionId: started.actionId, evidence: started.evidence };
    expect((await drive(c.deps, { ...run, id: "another" }, pending, true)).state).toBe("review");
    const answer = await drive(c.deps, run, pending, true);
    expect(answer).toMatchObject({
      state: "done",
      evidence: { critical: true, playwright: false, suiteId: comparison.id, candidate: "" },
    });
    expect(capture).toHaveBeenCalled();
    capture.mockResolvedValueOnce({ digest: hash("different"), files: new Map() });
    await expect(drive(c.deps, run, pending, true)).rejects.toThrow();
    result = '{"passed":false,"count":1}';
    const regression = await waitFor(
      enqueue(c.deps, "shop", { ...request, mode: "diff" }, undefined, get).id,
    );
    expect(regression.added).toEqual(["critical changed"]);
    expect(regression.passed).toBe(false);
    expect(commands).toHaveLength(3);

    // One that would run more than was promised never starts, and its log is where anybody looks for why.
    tools.handler = ({ args }) => {
      const folder = args.map((arg) => /"source=([^"]*)","target=\/output"/.exec(arg)?.[1]).find(Boolean);
      if (args.includes("/input/suite.mjs") && folder) {
        const problem = { code: "other-files", detail: "pay.spec.ts" };
        writeFileSync(join(folder, "suite.json"), JSON.stringify({ playwright: null, skipped: [], problem }));
        return { exitCode: 1, tail: [] };
      }
      return undefined;
    };
    const refused = await waitFor(enqueue(c.deps, "shop", { ...request, mode: "diff" }, undefined, get).id);
    expect(refused).toMatchObject({ complete: false, passed: false });
    const row = findAction(c.deps.db, refused.id);
    expect(row === undefined ? "" : (await c.deps.actions.readLog(row)).log).toContain(
      "The suite would also run pay.spec.ts, which this check was not promised. None of it was run.",
    );
  } finally {
    vi.restoreAllMocks();
    await c.close();
  }
}, 20000);
