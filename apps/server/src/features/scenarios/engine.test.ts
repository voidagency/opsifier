import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { grantRequest, panelProfile, type ScenarioRun, startScenario } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RETAINED_ACTIONS } from "../../core/actions";
import { actions } from "../../core/db/schema";
import {
  call,
  createTestContext,
  setupAdmin,
  signInMember,
  TEST_ORIGIN,
  type TestContext,
} from "../../testing/harness";
import { findAction } from "../actions/repo";
import * as auditor from "../dependency-watch/runner";
import { track, untrack } from "../dependency-watch/service";
import * as branchSource from "../dependency-watch/source";
import { deliveries, subscribe } from "../events/outbox";
import { evidence } from "../maintenance/decisions";
import { saveExpiry } from "../project-expiry/repo";
import { sweepExpiries } from "../project-expiry/service";
import { documentOf, refreshManifest, saveProfile } from "../project-profile/routes";
import { findProject } from "../projects/repo";
import { grant } from "../publication/routes";
import { npmVersion, readNpmLock } from "../service-tabs/box-dependencies/npm";
import { findDependencyRecords, saveDependencyRecords } from "../service-tabs/box-dependencies/repo";
import { coversUpdates } from "../service-tabs/box-dependencies/service";
import { listSchedulesOf } from "../service-tabs/scripts/repo";
import { storedScript } from "../service-tabs/scripts/stored";
import { readSettings, writeSettings } from "../service-tabs/site-tests/repo";
import { findService, saveServiceSpec } from "../services/repo";
import { requireProject } from "../services/service";
import { drive } from "./driver";
import { archive, createRun, type Driver, getRun, tick } from "./engine";
import { feature } from "./routes";

let c: TestContext, admin: string, run: ScenarioRun;
const path = "/api/v1/projects/shop/executions";
const read = () => getRun(c.deps, "shop", run.id);
const done: Driver = async () => ({ state: "done" });
async function advance(n: number, using: Driver = done) {
  for (let i = 0; i < n; i++) await tick(c.deps, using);
}
const decision = (cookie: string, approve = true) =>
  call(c.app, `${path}/${run.id}/decision`, {
    cookie,
    method: "POST",
    origin: TEST_ORIGIN,
    body: { approve, comment: "Reviewed the package changes" },
  });
async function setupProfile(
  manager: "composer" | "npm",
  requiredEvidence?: { rule: string; ruleVersion: string }[],
) {
  const node = manager === "npm";
  c = await createTestContext();
  await feature.shutdown?.(c.deps);
  admin = await setupAdmin(c.app);
  await call(c.app, "/api/v1/projects", {
    cookie: admin,
    method: "POST",
    origin: TEST_ORIGIN,
    body: { name: "shop" },
  });
  const roots = [{ directory: ".", manager }];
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
      targets: [
        {
          role: "staging",
          origin: "https://example.org",
          hosting: "other",
          accessRef: "staging",
          requiredEvidence,
        },
      ],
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
            tests: [node ? "npm test" : "composer test"],
            checks: { pages: [{ path: "/" }] },
            build: { kind: "docker", dockerfile: "Dockerfile", tag: "release" },
            minimum: [],
          },
    ),
  );
  return branch;
}
async function setupScenario(manager: "composer" | "npm", version = "5.2.1", copyService?: string) {
  const branch = await setupProfile(manager);
  const node = manager === "npm";
  const input = startScenario.parse({
    key: "release-1",
    service: "box",
    kind: node ? "security-fix-node" : "security-fix-composer",
    ...(node ? { script: "verify" } : {}),
    branchId: branch.id,
    advisory: node ? "DEMO-2026-0104" : "DEMO-2026-0101",
    copyService,
    approvalHours: 1,
    update: {
      folder: ".",
      manager,
      packages: node
        ? [{ name: "example-bundler", to: "exact", version }]
        : [{ name: "example/image-tools", to: "exact", version: "1.4.3" }],
    },
  });
  const result = await call<ScenarioRun>(c.app, path, {
    cookie: admin,
    method: "POST",
    origin: TEST_ORIGIN,
    body: input,
  });
  expect(result.status).toBe(202);
  run = result.body;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await c.close();
});
async function prepareBox() {
  const node = run.input.kind === "security-fix-node";
  const api = (path: string, body: unknown, method = "POST") =>
    call<{ id: string }>(c.app, "/api/v1/projects/shop/" + path, {
      method,
      body,
      origin: TEST_ORIGIN,
      cookie: admin,
    });
  await api("box", { name: "box", preset: null });
  expect(
    (
      await api(
        "services/box/box/modules",
        { php: node ? null : { version: "8.4", extensions: ["composer"] }, node: { version: "24" } },
        "PUT",
      )
    ).status,
  ).toBe(200);
  if (node) {
    const box = findService(c.deps.db, "shop", "box");
    if (!box) throw Error("Missing box");
    const script = storedScript.parse({ name: "verify", script: "npm test" });
    saveServiceSpec(c.deps.db, "shop", "box", { ...box.spec, scripts: [script] }, new Date(c.deps.now()));
  }
  const job = await api("services/box/deploy", {});
  await vi.waitFor(() => expect(findAction(c.deps.db, job.body.id)?.status).toBe("succeeded"));
  vi.spyOn(branchSource, "readBranch").mockResolvedValue({
    commit: run.commit,
    pairs: [{ root: { directory: ".", manager: node ? "npm" : "composer" }, manifest: "{}", lock: "{}" }],
  });
  vi.spyOn(auditor, "auditPair").mockResolvedValue({
    packages: [],
    findings: [],
    databaseAt: new Date(c.deps.now()).toISOString(),
  });
  const previous = c.docker.execHandler;
  c.docker.execHandler = (o) =>
    o.command[5] === "git"
      ? { exitCode: 0, output: o.command[6] === "rev-parse" ? run.commit + "\n" : "" }
      : previous?.(o);
}
async function reachApproval() {
  await prepareBox();
  await waitForApproval();
}
async function waitForApproval() {
  await vi.waitFor(
    async () => {
      await tick(c.deps, drive);
      expect(read().state, read().reason ?? "running").toBe("waiting");
    },
    { timeout: 5000, interval: 20 },
  );
  expect(
    read()
      .steps.slice(0, 2)
      .map((s) => s.status),
  ).toEqual(["succeeded", "succeeded"]);
}

it("persists a custom plan once and enforces approval without a workspace", async () => {
  const branch = await setupProfile("npm");
  const input = {
    kind: "custom",
    key: "preview-1",
    branchId: branch.id,
    service: "web",
    recipe: { name: "preview", steps: ["approval", "survey"] },
  };
  const start = (body: unknown) =>
    call<ScenarioRun>(c.app, path, { cookie: admin, method: "POST", origin: TEST_ORIGIN, body });
  const created = await start(input);
  expect(created.status).toBe(202);
  run = created.body;
  expect(read().steps.map((s) => s.type)).toEqual(["approval", "survey", "notify", "cleanup"]);
  await tick(c.deps, drive);
  expect(read().state).toBe("waiting");
  expect((await start(input)).body.id).toBe(run.id);
  expect((await start({ ...input, recipe: { ...input.recipe, steps: ["survey"] } })).status).toBe(409);
  expect((await decision(admin)).status).toBe(200);
  await advance(4);
  expect(read().state).toBe("succeeded");
  expect(
    (
      await start({
        ...input,
        key: "public",
        recipe: { ...input.recipe, steps: ["checks"], target: "production" },
      })
    ).status,
  ).toBe(409);
});
describe("durable maintenance", () => {
  beforeEach(() => setupScenario("composer"));
  it.each(["survey", "dependencies"] as const)(
    "retries the %s step after action recovery at boot",
    async (type) => {
      if (type === "dependencies") await advance(1);
      c.deps.db
        .insert(actions)
        .values({
          id: "interrupted",
          type,
          title: "Interrupted read",
          projectName: "shop",
          status: "running",
          createdAt: new Date(c.deps.now()),
        })
        .run();
      await advance(1, async () => ({ state: "running", actionId: "interrupted" }));
      const next = await c.restart();
      await feature.shutdown?.(next.deps);
      expect(findAction(next.deps.db, "interrupted")?.status).toBe("failed");
      await tick(next.deps, drive);
      const step = () => getRun(next.deps, "shop", run.id).steps.find((s) => s.type === type);
      expect(step()).toMatchObject({ status: "pending", attempts: 1, actionId: null });
      await tick(next.deps, done);
      expect(step()).toMatchObject({ status: "succeeded", attempts: 2 });
    },
  );

  it.each(["failed", "review"] as const)(
    "looks again at a step that ends as %s while the panel is stopping",
    async (state) => {
      await advance(1, async () => {
        await c.deps.actions.stop();
        if (state === "review") throw new Error("The panel is shutting down.");
        return { state };
      });
      expect(read().state).toBe("running");
      expect(read().steps[0]).toMatchObject({ status: "running", attempts: 1 });
      const next = await c.restart();
      await feature.shutdown?.(next.deps);
      const recovered: boolean[] = [];
      await tick(next.deps, async (_d, _r, _s, recovering) => {
        recovered.push(recovering);
        return { state: "done" };
      });
      expect(recovered).toEqual([true]);
      expect(getRun(next.deps, "shop", run.id).steps[0]).toMatchObject({ status: "succeeded", attempts: 1 });
    },
  );

  it("tries one again that only asks for that while the panel is stopping", async () => {
    await advance(1, async () => {
      await c.deps.actions.stop();
      return { state: "retry" };
    });
    expect(read().steps[0]).toMatchObject({ status: "pending", attempts: 1 });
  });

  it("keeps what a step did in time while the panel is stopping", async () => {
    await advance(1, async () => {
      await c.deps.actions.stop();
      return { state: "done" };
    });
    expect(read().steps[0]).toMatchObject({ status: "succeeded" });
  });

  it("never retries an ordinary survey failure", async () => {
    const failed = c.deps.actions.record({
      type: "survey",
      title: "Failed survey",
      status: "failed",
      error: "Source unavailable",
    });
    await advance(1, async () => ({ state: "running", actionId: failed.id }));
    await tick(c.deps, drive);
    expect(read()).toMatchObject({ reason: "survey_failed", state: "cleaning" });
  });

  it.each(["box", "grant"] as const)(
    "does not enqueue an update if the %s changes during workspace verification",
    async (change) => {
      await reachApproval();
      expect((await decision(admin)).status).toBe(200);
      const previous = c.docker.execHandler;
      let changed = false;
      c.docker.execHandler = (request) => {
        if (!changed && request.command[6] === "rev-parse") {
          changed = true;
          if (change === "grant") untrack(c.deps, "shop", run.input.branchId);
          else {
            const box = findService(c.deps.db, "shop", "box");
            if (!box) throw Error("Missing box");
            const script = storedScript.parse({ name: "verify", script: "npm test" });
            saveServiceSpec(
              c.deps.db,
              "shop",
              "box",
              { ...box.spec, scripts: [script] },
              new Date(c.deps.now()),
            );
          }
        }
        return previous?.(request);
      };
      await tick(c.deps, drive);
      expect(changed).toBe(true);
      expect(read().steps.find((s) => s.type === "update")?.actionId).toBeNull();
      expect(read()).toMatchObject({ state: "cleaning", reason: "update_review" });
    },
  );

  it("does not attest cleanup while the box is still running in Docker", async () => {
    await reachApproval();
    expect((await decision(admin, false)).status).toBe(200);
    const box = findService(c.deps.db, "shop", "box");
    if (!box) throw Error("Missing box");
    saveServiceSpec(c.deps.db, "shop", "box", { ...box.spec, stopped: true }, new Date(c.deps.now()));
    await tick(c.deps, drive);
    expect(read().state).toBe("review");
    expect(read().steps.at(-1)?.evidence.boxStopped).toBeUndefined();
  });

  it("rejects a package unrelated to the advisory before asking for approval", async () => {
    await reachApproval();
    const mixed = read();
    if (!mixed.input.update) throw Error("No update");
    mixed.input.update.packages.push({ name: "example/http-client", to: "exact", version: "3.2.0" });
    const dependencies = mixed.steps.find((s) => s.type === "dependencies");
    if (!dependencies) throw Error("Missing dependency check");
    expect((await drive(c.deps, mixed, dependencies, true)).state).toBe("review");
  });

  it("allows the Drupal core group together only for a core advisory", () => {
    const request = run.input.update;
    if (!request) throw Error();
    const group = {
      ...request,
      packages: ["drupal/core-recommended", "drupal/core-composer-scaffold"].map((name) => ({
        name,
        version: "10.6.24",
        to: "exact" as const,
      })),
    };
    const project = {
      advisories: [
        {
          id: "SA-1",
          packageName: "drupal/core",
          url: null,
          affected: null,
          title: null,
          severity: "high" as const,
        },
      ],
    };
    expect(coversUpdates(project, group, "SA-1")).toBe(true);
    expect(coversUpdates(project, group, "SA-2")).toBe(false);
    expect(coversUpdates(project, { ...group, manager: "npm" }, "SA-1")).toBe(false);
    expect(coversUpdates(project, request, "SA-1")).toBe(false);
  });

  it.each(["intact", "replaced", "warnings"] as const)(
    "uses only the complete follow-up of this update (%s)",
    async (mode) => {
      await reachApproval();
      expect((await decision(admin)).status).toBe(200);
      await tick(c.deps, drive);
      const update = () => read().steps.find((s) => s.type === "update");
      const actionId = update()?.actionId;
      if (!actionId) throw Error("No update action");
      await vi.waitFor(() => expect(findAction(c.deps.db, actionId)?.status).toBe("succeeded"), {
        timeout: 3000,
      });
      const ref = { projectName: "shop", serviceName: "box" };
      const { report, lastUpdate } = findDependencyRecords(c.deps.db, ref);
      if (!report || !lastUpdate) throw Error("No follow-up");
      if (mode === "replaced")
        saveDependencyRecords(c.deps.db, ref, { report: { ...report, actionId: "another" } });
      if (mode === "warnings")
        saveDependencyRecords(c.deps.db, ref, {
          lastUpdate: {
            ...lastUpdate,
            results: lastUpdate.results.map((r) => ({ ...r, review: ["Review this change"] })),
          },
        });
      await tick(c.deps, drive);
      if (mode === "intact") {
        expect(update()?.status).toBe("succeeded");
        expect(update()?.evidence.digest).toMatch(/^[a-f0-9]{64}$/);
      } else {
        expect(read()).toMatchObject({ state: "cleaning", reason: "update_review" });
        expect(update()?.status).toBe("failed");
      }
    },
  );

  it("stops before writing if the approved dependency report changed", async () => {
    await reachApproval();
    expect((await decision(admin)).status).toBe(200);
    const ref = { projectName: "shop", serviceName: "box" };
    const { report } = findDependencyRecords(c.deps.db, ref);
    if (!report) throw Error("Missing report");
    saveDependencyRecords(c.deps.db, ref, {
      report: { ...report, checkedAt: new Date(c.deps.now() + 10000).toISOString() },
    });
    await tick(c.deps, drive);
    expect(read().reason).toBe("update_review");
    expect(read().steps.find((s) => s.type === "update")?.actionId).toBeNull();
  });

  it("runs the Composer survey and box check through the action queue, restarts at approval and stops the verified box after refusal", async () => {
    subscribe(c.deps, "shop", {
      endpoint: "https://example.org/events",
      secret: "test".repeat(10),
      types: ["scenario.waiting_approval", "scenario.failed"],
      minimum: "unknown",
    });
    await reachApproval();
    expect(deliveries(c.deps, "shop").map((e) => e.event.type)).toEqual(["scenario.waiting_approval"]);
    const next = await c.restart();
    await feature.shutdown?.(next.deps);
    await tick(next.deps, drive);
    expect(getRun(next.deps, "shop", run.id).state).toBe("waiting");
    expect(deliveries(next.deps, "shop")).toHaveLength(1);
    expect(getRun(next.deps, "shop", run.id).steps.filter((s) => s.type === "approval")).toHaveLength(1);
    const response = await call(next.app, path + "/" + run.id + "/decision", {
      cookie: admin,
      origin: TEST_ORIGIN,
      method: "POST",
      body: { approve: false, comment: "Stop at review" },
    });
    expect(response.status).toBe(200);
    await vi.waitFor(
      async () => {
        await tick(next.deps, drive);
        expect(getRun(next.deps, "shop", run.id).state).toBe("failed");
      },
      { timeout: 3000, interval: 20 },
    );
    expect(
      deliveries(next.deps, "shop")
        .map((e) => e.event.type)
        .sort(),
    ).toEqual(["scenario.failed", "scenario.waiting_approval"]);
    expect(findService(next.deps.db, "shop", "box")?.spec.stopped).toBe(true);
  });
  it("requires a live grant for publication and binds approval to that exact grant", async () => {
    await advance(3);
    expect((await decision(admin, false)).status).toBe(200);
    await advance(2);
    const input = { ...run.input, publish: true, key: "release-2" };
    const start = () => createRun(c.deps, "shop", input, "ops@example.org");
    expect(start).toThrow(/publication/i);
    const rights = grantRequest.parse({
      sourceId: input.branchId,
      kind: "github-installation",
      account: "demo",
      credential: "example",
      expiresAt: new Date(c.deps.now() + 3600000).toISOString(),
    });
    grant(c.deps, "shop", rights);
    run = start();
    await advance(3);
    expect(read().state).toBe("waiting");
    grant(c.deps, "shop", { ...rights, credential: "rotated" });
    expect((await decision(admin)).status).toBe(409);
    const calls: string[] = [];
    await advance(5, async (_d, _r, s) => {
      calls.push(s.type);
      return { state: "done" };
    });
    expect(calls).toEqual(["cleanup"]);
    expect(read()).toMatchObject({ state: "failed", reason: "profile_changed" });
  });
  it("stops before a write when an approved publication grant expires", async () => {
    await advance(3);
    await decision(admin, false);
    await advance(2);
    grant(
      c.deps,
      "shop",
      grantRequest.parse({
        sourceId: run.input.branchId,
        kind: "github-installation",
        account: "demo",
        credential: "example",
        expiresAt: new Date(c.deps.now() + 60000).toISOString(),
      }),
    );
    run = createRun(c.deps, "shop", { ...run.input, publish: true, key: "release-2" }, "ops@example.org");
    await advance(3);
    expect((await decision(admin)).status).toBe(200);
    c.advance(60001);
    const calls: string[] = [];
    await advance(10, async (_d, _r, s) => {
      calls.push(s.type);
      return { state: "done" };
    });
    expect(calls).toEqual(["cleanup"]);
    expect(read().state).toBe("failed");
  });
  it("persists one execution per request and resumes from approval after a restart", async () => {
    expect(createRun(c.deps, "shop", run.input, "ops@example.org").id).toBe(run.id);
    await advance(3);
    expect(read().state).toBe("waiting");
    const member = await signInMember(c.app, admin, "op@example.org", [
      { project: "shop", role: "operator" },
    ]);
    expect((await decision(member)).status).toBe(403);
    const next = await c.restart();
    await feature.shutdown?.(next.deps);
    expect(getRun(next.deps, "shop", run.id).state).toBe("waiting");
    const result = await call(next.app, `${path}/${run.id}/decision`, {
      cookie: admin,
      method: "POST",
      origin: TEST_ORIGIN,
      body: { approve: true, comment: "Verified" },
    });
    expect(result.status).toBe(200);
    const calls: string[] = [];
    for (let i = 0; i < 8; i++)
      await tick(next.deps, async (_d, _r, s) => {
        calls.push(s.type);
        return { state: "done" };
      });
    expect(calls).toEqual(["update", "checks", "notify", "cleanup"]);
    expect(getRun(next.deps, "shop", run.id).state).toBe("succeeded");
  });
  it("verifies an interrupted mutation instead of issuing it twice", async () => {
    await advance(3);
    expect((await decision(admin)).status).toBe(200);
    let writes = 0,
      verified = 0;
    const driver: Driver = async (_d, _r, s, recover) => {
      if (s.type !== "update") return { state: "done" };
      if (!recover) {
        writes++;
        return { state: "running", actionId: "persisted-action" };
      }
      expect(s.actionId).toBe("persisted-action");
      verified++;
      return { state: "done", evidence: { verified: true } };
    };
    await advance(1, driver);
    const next = await c.restart();
    await feature.shutdown?.(next.deps);
    for (let i = 0; i < 6; i++) await tick(next.deps, driver);
    expect([writes, verified]).toEqual([1, 1]);
    expect(getRun(next.deps, "shop", run.id).state).toBe("succeeded");
  });
  it("expires approvals and cleans up even after the deadline", async () => {
    await advance(3);
    c.advance(3600001);
    await advance(2);
    expect(read()).toMatchObject({ state: "failed", reason: "expired" });
    expect(read().steps.at(-1)?.status).toBe("succeeded");
  });
  it("refuses, cleans up and never touches the update", async () => {
    await advance(3);
    expect((await decision(admin, false)).status).toBe(200);
    await advance(2);
    expect(read().reason).toBe("refused");
    expect(read().steps.find((s) => s.type === "update")?.attempts).toBe(0);
  });
  it("keeps the archive past action pruning and cleans up on failure", async () => {
    const action = c.deps.actions.record({ type: "test", title: "Interrupted survey", status: "failed" });
    await advance(1, async () => ({ state: "failed", actionId: action.id, evidence: { status: "failed" } }));
    await advance(1);
    expect(read().state).toBe("failed");
    expect(read().steps.at(-1)?.status).toBe("succeeded");
    const original = archive(read());
    for (let i = 0; i < RETAINED_ACTIONS; i++) c.deps.actions.record({ type: "test", title: "fixture" });
    expect(findAction(c.deps.db, action.id)).toBeDefined();
    expect(await c.deps.actions.prune()).toBeGreaterThan(0);
    expect(findAction(c.deps.db, action.id)).toBeUndefined();
    const next = await c.restart();
    await feature.shutdown?.(next.deps);
    const response = await call<ReturnType<typeof archive>>(next.app, path + "/" + run.id + "/evidence", {
      cookie: admin,
    });
    expect(response.status).toBe(200);
    const file = response.body;
    expect(file).toEqual(original);
    expect(JSON.parse(file.jsonl.split("\n")[0] ?? "")).toMatchObject({
      actionId: action.id,
      status: "failed",
      evidence: { status: "failed" },
    });
    expect(JSON.parse(gunzipSync(Buffer.from(file.gzipBase64, "base64")).toString())).toEqual(read());
    expect(file.jsonl.trim().split("\n").length).toBe(read().steps.length);
  }, 20000);
});

describe("Node maintenance", () => {
  async function nodeBox(exitCode: number, version = "5.2.1") {
    await setupScenario("npm", version);
    await prepareBox();
    const previous = c.docker.execHandler;
    let scripts = 0;
    c.docker.execHandler = (o) => {
      if (o.command[2] === "npm test") {
        scripts++;
        return { exitCode, output: "Test suite finished\n" };
      }
      const reply = previous?.(o);
      if (o.command[5] !== "npm" || o.command[6] !== "audit" || !reply || typeof reply === "function")
        return reply;
      // Add a direct dependency advisory to the simulated workspace's indirect finding.
      const lock = previous?.({ ...o, command: [...o.command.slice(0, 5), "cat", "package-lock.json"] });
      if (!lock || typeof lock === "function") throw Error("Missing lock");
      const current = JSON.parse(String(lock.output)).packages["node_modules/example-bundler"].version;
      if (current !== "5.0.0") return reply;
      const audit = JSON.parse(String(reply.output));
      audit.vulnerabilities["example-bundler"] = {
        name: "example-bundler",
        severity: "high",
        isDirect: true,
        via: [
          {
            source: "DEMO-2026-0104",
            name: "example-bundler",
            severity: "high",
            range: "<5.2.1",
            title: "Example advisory",
          },
        ],
      };
      return { exitCode: 1, output: JSON.stringify(audit) };
    };
    return () => scripts;
  }
  it("does not request approval for an exact version outside the declared range", async () => {
    await nodeBox(0, "6.0.0");
    await vi.waitFor(
      async () => {
        await tick(c.deps, drive);
        expect(["waiting", "cleaning"]).toContain(read().state);
      },
      { interval: 20, timeout: 3000 },
    );
    expect(read()).toMatchObject({ state: "cleaning", reason: "dependencies_review" });
    expect(read().steps.find((s) => s.type === "update")?.actionId).toBeNull();
  });
  it("recovers a pruned script action only from its own step without replaying the script", async () => {
    const scripts = await nodeBox(0);
    await waitForApproval();
    expect((await decision(admin)).status).toBe(200);
    await vi.waitFor(
      async () => {
        await tick(c.deps, drive);
        expect(read().steps.find((s) => s.type === "script")?.actionId).toBeTruthy();
      },
      { timeout: 3000, interval: 20 },
    );
    const step = read().steps.find((s) => s.type === "script");
    const id = step?.actionId;
    if (!step || !id) throw Error("Missing script action");
    await vi.waitFor(() => expect(findAction(c.deps.db, id)?.status).toBe("succeeded"));
    c.deps.db.delete(actions).where(eq(actions.id, id)).run();
    const next = await c.restart();
    await feature.shutdown?.(next.deps);
    const persisted = () => getRun(next.deps, "shop", run.id);
    expect((await drive(next.deps, persisted(), { ...step, key: "another.4" }, true)).state).toBe("review");
    await tick(next.deps, drive);
    expect(persisted().steps.find((s) => s.type === "script")).toMatchObject({
      status: "succeeded",
      attempts: 1,
      actionId: id,
      evidence: { verified: "script_run" },
    });
    expect(scripts()).toBe(1);
  });
  it.each([0, 1])(
    "updates the npm lock, runs the saved script once (exit %i) and stops the box",
    async (code) => {
      const scripts = await nodeBox(code);
      await waitForApproval();
      expect((await decision(admin)).status).toBe(200);
      const checks = vi.fn();
      const driver: Driver = async (d, r, s, recovering) => {
        if (s.type !== "checks") return drive(d, r, s, recovering);
        checks();
        return { state: "done" };
      };
      await vi.waitFor(
        async () => {
          await tick(c.deps, driver);
          expect(read().finishedAt, read().reason ?? "running").not.toBeNull();
        },
        { timeout: 5000, interval: 20 },
      );
      await tick(c.deps, driver);
      const finished = read();
      expect(finished.state, finished.reason ?? "finished").toBe(code ? "failed" : "succeeded");
      const update = finished.steps.find((s) => s.type === "update");
      expect(update).toMatchObject({
        status: "succeeded",
        attempts: 1,
        evidence: { verified: "locked_report" },
      });
      const { report, lastUpdate } = findDependencyRecords(c.deps.db, {
        projectName: "shop",
        serviceName: "box",
      });
      expect(lastUpdate?.results).toMatchObject([
        { name: "example-bundler", from: "5.0.0", to: "5.2.1", outcome: "updated", brokenPatches: [] },
      ]);
      expect(report?.actionId).toBe(update?.actionId);
      expect(report?.projects.find((p) => p.manager === "npm")?.advisories.map((a) => a.packageName)).toEqual(
        ["example-parser"],
      );
      expect(scripts()).toBe(1);
      expect(checks).toHaveBeenCalledTimes(code ? 0 : 1);
      expect(finished.steps.at(-1)?.evidence.boxStopped).toBe(true);
      expect(findService(c.deps.db, "shop", "box")?.spec.stopped).toBe(true);
    },
  );
});

describe("temporary scenario copies", () => {
  const source = "shop";
  const post = (path: string, body: unknown, method = "POST") =>
    call(c.app, `/api/v1/projects/shop/services${path}`, {
      method,
      body,
      cookie: admin,
      origin: TEST_ORIGIN,
    });
  beforeEach(async () => {
    await setupScenario("composer", undefined, "web");
    expect((await post("", { name: "web" })).status).toBe(201);
    expect((await post("/web/source", { image: "nginx:alpine" }, "PUT")).status).toBe(200);
    expect(
      (
        await post("/web/scripts", {
          name: "scheduled",
          script: "echo scheduled",
          schedule: { cron: "* * * * *", timeZone: "UTC" },
          runAfterDeploy: true,
        })
      ).status,
    ).toBe(201);
    const web = { projectName: source, serviceName: "web" };
    writeSettings(c.deps.db, web, { ...readSettings(c.deps.db, web), afterDeploy: true });
    await reachApproval();
    expect((await decision(admin)).status).toBe(200);
    await vi.waitFor(
      async () => {
        await tick(c.deps, drive);
        expect(read().steps.find((s) => s.type === "copy")?.status, read().reason ?? "copy").toBe(
          "succeeded",
        );
      },
      { timeout: 5000, interval: 20 },
    );
  });
  it("starts only the requested service without scheduled jobs or deployment hooks, then removes the copy after failed checks", async () => {
    const copy = run.copy;
    const { db } = c.deps;
    const web = () => findService(db, copy, "web");
    expect(findProject(db, copy)?.expiresAt?.getTime()).toBe(c.deps.now() + 6 * 3600000);
    expect(web()?.deployed).toBeNull();
    expect(web()?.spec.stopped).toBe(true);
    expect(readSettings(db, { projectName: copy, serviceName: "web" }).afterDeploy).toBe(false);
    expect(readSettings(db, { projectName: source, serviceName: "web" }).afterDeploy).toBe(true);
    expect(web()?.spec.scripts.some((s) => s.runAfterDeploy || s.schedule)).toBe(false);
    expect(listSchedulesOf(db, { projectName: copy, serviceName: "web" })).toHaveLength(0);
    expect(listSchedulesOf(db, { projectName: source, serviceName: "web" })).toHaveLength(1);
    expect(findService(db, source, "web")?.spec.scripts[0]?.runAfterDeploy).toBe(true);
    await vi.waitFor(
      async () => {
        c.docker.advance(1);
        await tick(c.deps, drive);
        expect(read().steps.find((s) => s.type === "start")?.status, read().reason ?? "start").toBe(
          "succeeded",
        );
      },
      { timeout: 5000, interval: 20 },
    );
    expect(web()?.deployed).toBeTruthy();
    expect(web()?.spec.stopped).toBe(false);
    expect(findService(db, copy, "box")?.deployed).toBeNull();
    expect(findService(db, source, "web")?.deployed).toBeNull();
    await tick(c.deps, async () => ({ state: "failed" }));
    expect(read().reason).toBe("checks_failed");
    await vi.waitFor(
      async () => {
        await tick(c.deps, drive);
        await sweepExpiries(c.deps);
        expect(read().state).toBe("failed");
      },
      { timeout: 5000, interval: 30 },
    );
    expect(findProject(db, copy)).toBeUndefined();
    expect(findService(db, source, "box")?.spec.stopped).toBe(true);
    expect(read().steps.at(-1)?.evidence).toMatchObject({ copyAbsent: true, boxStopped: true });
  });
  it("does not start what would work in the data of the project it was copied from", async () => {
    const { copy } = run;
    const variables = { env: "DB_HOST=192.0.2.10" };
    const options = { method: "PUT", body: variables, cookie: admin, origin: TEST_ORIGIN };
    const saved = await call(c.app, `/api/v1/projects/${copy}/services/web/environment`, options);
    expect(saved.status).toBeLessThan(300);

    await vi.waitFor(
      async () => {
        await tick(c.deps, drive);
        expect(read().steps.find((s) => s.type === "start")?.status).toBe("failed");
      },
      { timeout: 5000, interval: 20 },
    );

    expect(read().reason).toBe("start_review");
    expect(read().steps.find((s) => s.type === "start")).toMatchObject({
      actionId: null,
      evidence: { sharesSourceData: true },
    });
    expect(findService(c.deps.db, copy, "web")?.deployed).toBeNull();
  });
  it.each(["expiry", "volume policy"])("does not start or delete a copy whose %s changed", async (change) => {
    const expiresAt = new Date(c.deps.now() + (change === "expiry" ? 24 : 6) * 3600000);
    saveExpiry(
      c.deps.db,
      run.copy,
      { expiresAt, deleteVolumes: change === "expiry" },
      new Date(c.deps.now()),
    );
    await vi.waitFor(
      async () => {
        await tick(c.deps, drive);
        expect(read().state).toBe("review");
      },
      { timeout: 3000, interval: 20 },
    );
    expect(findService(c.deps.db, source, "box")?.spec.stopped).toBe(true);
    expect(read().steps.find((s) => s.type === "start")?.actionId).toBeNull();
    expect(findProject(c.deps.db, run.copy)?.expiresAt).toEqual(expiresAt);
  });
});

it("rechecks bound evidence after a wait and before continuing a custom scenario", async () => {
  const branch = await setupProfile("npm", [{ rule: "db", ruleVersion: "v1" }]);
  const dir = join(c.dataDir, "maintenance");
  mkdirSync(dir);
  const binding = {
    source: "primary",
    target: "staging",
    environment: "staging",
    revision: "a".repeat(40),
    family: "mysql",
  };
  writeFileSync(
    join(dir, "shop.rules.json"),
    JSON.stringify({
      projectCreatedAt: requireProject(c.deps, "shop").createdAt.toISOString(),
      rules: [
        { ...binding, kind: "engine", id: "db", ruleVersion: "v1", minimum: "8.0.0", maxAgeSeconds: 1 },
      ],
    }),
  );
  writeFileSync(
    join(dir, "shop.db.json"),
    JSON.stringify({ ...binding, version: "8.0.35", observedAt: new Date(c.deps.now()).toISOString() }),
  );
  const id = evidence(c.deps, "shop", "admin", { op: "evaluate", rule: "db" })[0]?.id;
  const input = startScenario.parse({
    kind: "custom",
    recipe: { name: "test", steps: ["wait", "survey"] },
    key: "review",
    service: "web",
    branchId: branch.id,
    waitSeconds: 2,
    evidenceIds: [id],
  });
  expect(() =>
    createRun(c.deps, "shop", { ...input, evidenceIds: undefined }, "reviewer@example.org"),
  ).toThrow(/evidence/);
  run = createRun(c.deps, "shop", input, "reviewer@example.org");
  await advance(1);
  c.advance(2100);
  await advance(4);
  expect(read().steps.find((s) => s.type === "survey")?.status).toBe("skipped");
  expect(read().state).not.toBe("succeeded");
});

it("blocks a migration on an old active engine even with matching revision and packages, then checks evidence again at approval", async () => {
  const branch = await setupProfile("npm", [{ rule: "db", ruleVersion: "v1" }]);
  const dir = join(c.dataDir, "maintenance");
  mkdirSync(dir);
  const revision = "a".repeat(40);
  const installed = { revision, packages: { "example-app": "2.0.0" } };
  const lock = readNpmLock(
    JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/example-app": { version: "2.0.0" } } }),
  );
  const manifest = documentOf(c.deps, "shop").manifests.find((item) => item.id === branch.id);
  expect(manifest?.commit).toBe(installed.revision);
  expect(npmVersion(lock, "example-app", true)).toBe(installed.packages["example-app"]);
  const measure = (version: string, target = "staging", commit = installed.revision) => {
    const binding = { target, revision: commit, environment: "staging", source: "primary", family: "mysql" };
    writeFileSync(
      join(dir, "shop.rules.json"),
      JSON.stringify({
        projectCreatedAt: requireProject(c.deps, "shop").createdAt.toISOString(),
        rules: [
          { ...binding, kind: "engine", id: "db", ruleVersion: "v1", minimum: "8.0.0", maxAgeSeconds: 60 },
        ],
      }),
    );
    writeFileSync(
      join(dir, "shop.db.json"),
      JSON.stringify({
        ...binding,
        activeConnections: 1,
        observedAt: new Date(c.deps.now()).toISOString(),
        version,
      }),
    );
    return evidence(c.deps, "shop", "admin", { op: "evaluate", rule: "db" })[0];
  };
  const start = (id: string | undefined) =>
    call<ScenarioRun>(c.app, path, {
      cookie: admin,
      method: "POST",
      origin: TEST_ORIGIN,
      body: {
        kind: "custom",
        key: "migration-precheck",
        service: "web",
        branchId: branch.id,
        recipe: { name: "precheck", steps: ["approval", "survey"] },
        evidenceIds: [id],
      },
    });
  const old = measure("5.7.39");
  expect(old?.reason).toBe("below_minimum");
  expect((await start(old?.id)).status).toBe(409);
  const other = measure("8.0.35", "another");
  expect(other?.verdict).toBe("pass");
  expect((await start(other?.id)).status).toBe(409);
  expect((await start(measure("8.0.35", "staging", "b".repeat(40))?.id)).status).toBe(409);
  const compatible = measure("8.0.35");
  const accepted = await start(compatible?.id);
  expect(accepted.status).toBe(202);
  run = accepted.body;
  expect(run.input.evidenceIds).toEqual([compatible?.id]);
  await advance(1);
  expect(read().state).toBe("waiting");
  c.advance(60001);
  expect((await decision(admin)).status).toBe(409);
  expect(read().steps.find((step) => step.type === "survey")?.actionId).toBeNull();
});
