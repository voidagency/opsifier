import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { evidenceCategory, subscriptionInput } from "@opsifier/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eventSubscriptions } from "../../core/db/schema";
import {
  call,
  createTestContext,
  setupAdmin,
  signInMember,
  TEST_ORIGIN,
  type TestContext,
} from "../../testing/harness";
import { findDependencyRecords, saveDependencyRecords } from "../service-tabs/box-dependencies/repo";
import { deliveries, drain, emit, type Receiver, resend, subscribe, unsubscribe } from "./outbox";
import { configure, evidence, prune, retention } from "./retention";
import { feature } from "./routes";

let c: TestContext, admin: string;
const secret = randomBytes(32).toString("hex"),
  endpoint = "https://listener.example.org/receive";
const input = subscriptionInput.parse({
  endpoint,
  secret,
  types: ["vulnerability.new", "checks.failed", "deploy.finished"],
  minimum: "high",
});
const path = "/api/v1/projects/shop/events";
beforeEach(async () => {
  c = await createTestContext();
  admin = await setupAdmin(c.app);
  await call(c.app, "/api/v1/projects", {
    method: "POST",
    cookie: admin,
    origin: TEST_ORIGIN,
    body: { name: "shop" },
  });
});
afterEach(async () => {
  await c.close();
});
const announce = (reference = "one") =>
  emit(c.deps, "vulnerability.new", "shop", "web", { reference, advisory: "CVE-2025-1234" }, "high");
const list = () => deliveries(c.deps, "shop");

it("filters events, deduplicates, signs the exact bytes and retries with stable IDs at a local receiver", async () => {
  const d = c.deps;
  subscribe(d, "shop", input);
  emit(d, "vulnerability.new", "shop", "web", { reference: "low" }, "low");
  emit(d, "vulnerability.fixed", "shop", "web", { reference: "wrong" }, "critical");
  emit(d, "checks.failed", "other", "box", { reference: "not-ours" });
  expect(list()).toHaveLength(0);
  announce();
  announce();
  expect(list()).toHaveLength(1);
  const received: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const mac = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
    if (
      req.headers["x-opsifier-signature"] !== mac ||
      req.headers["x-opsifier-event"] !== JSON.parse(body.toString()).id
    ) {
      res.writeHead(403).end();
      return;
    }
    received.push(body.toString());
    res.writeHead(received.length < 3 ? 503 : 204).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error();
    const receive: Receiver = async (_url, body, headers, signal) =>
      (await fetch("http://127.0.0.1:" + addr.port, { method: "POST", headers, body, signal })).status;
    await Promise.all([drain(d, receive), drain(d, receive)]);
    expect(received).toHaveLength(1);
    expect(list()[0]).toMatchObject({ state: "pending", attempts: 1 });
    c.advance(59999);
    await drain(d, receive);
    expect(received).toHaveLength(1);
    c.advance(1);
    await drain(d, receive);
    expect(received).toHaveLength(2);
    c.advance(299999);
    await drain(d, receive);
    expect(received).toHaveLength(2);
    c.advance(1);
    await drain(d, receive);
    expect(received).toHaveLength(3);
    expect(list()[0]).toMatchObject({ state: "sent", attempts: 3 });
    resend(d, "shop", list()[0]?.id ?? "");
    await drain(d, receive);
    expect(received).toHaveLength(4);
    expect(new Set(received).size).toBe(1);
    expect(received.join("")).not.toContain(secret);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
it("links missed scripts to their service and missed surveys to their project", () => {
  subscribe(c.deps, "shop", { ...input, types: ["schedule.missed"] });
  emit(c.deps, "schedule.missed", "shop", "web", { reference: "2026-12-18T01:00:00.000Z", source: "sync" });
  emit(c.deps, "schedule.missed", "shop", null, { reference: "2026-12-18" });
  expect(
    list()
      .map((d) => d.event.evidence)
      .sort(),
  ).toEqual(["/api/v1/projects/shop/security/surveys", "/api/v1/projects/shop/services/web/scripts"]);
});

it("resumes pending deliveries, exhausts retries and resends the same signed bytes after restart", async () => {
  subscribe(c.deps, "shop", input);
  announce();
  const messages = new Set<string>();
  let attempts = 0;
  const receive: Receiver = async (_url, body, headers) => {
    messages.add(JSON.stringify([body, headers]));
    attempts++;
    return attempts === 7 ? 204 : 503;
  };
  await drain(c.deps, receive);
  const { deps } = await c.restart();
  const current = () => deliveries(deps, "shop")[0];
  for (const seconds of [60, 300, 1800, 7200, 43200]) {
    const previous = attempts;
    c.advance(seconds * 1000 - 1);
    await drain(deps, receive);
    expect(attempts).toBe(previous);
    c.advance(1);
    await drain(deps, receive);
    expect(attempts).toBe(previous + 1);
  }
  expect(current()).toMatchObject({ state: "failed", attempts: 6, next: null });
  c.advance(86400000);
  await drain(deps, receive);
  expect(attempts).toBe(6);
  resend(deps, "shop", current()?.id ?? "");
  await drain(deps, receive);
  expect(current()).toMatchObject({ state: "sent", attempts: 1 });
  expect(attempts).toBe(7);
  expect(messages.size).toBe(1);
});

it("does not let a member subscribe and keeps secrets and endpoint paths out of responses and storage", async () => {
  const member = await signInMember(c.app, admin, "operator@example.org", [
    { project: "shop", role: "maintainer" },
  ]);
  const add = (cookie: string) =>
    call(c.app, path, { cookie, origin: TEST_ORIGIN, method: "POST", body: input });
  expect((await add(member)).status).toBe(403);
  const response = await add(admin);
  expect(response.status).toBe(200);
  for (const value of [response.body, c.deps.db.select().from(eventSubscriptions).all()]) {
    expect(JSON.stringify(value)).not.toContain(secret);
    expect(JSON.stringify(value)).not.toContain("/receive");
  }
});
it("cancels in-flight and pending deliveries and rejects cross-project resends", async () => {
  const d = c.deps,
    sub = subscribe(d, "shop", input);
  announce();
  announce("two");
  expect(() => resend(d, "other", list()[0]?.id ?? "")).toThrow();
  await drain(d, async (_url, _body, _headers, signal) => {
    unsubscribe(d, "shop", sub.id);
    expect(signal.aborted).toBe(true);
    return 500;
  });
  const receive = vi.fn(async () => 200);
  await drain(d, receive);
  expect(receive).not.toHaveBeenCalled();
  expect(list()).toEqual([]);
});
it("exports evidence by project with a stable page cursor and independent retention", async () => {
  const d = c.deps;
  subscribe(d, "shop", input);
  for (let i = 0; i < 12; i++) {
    announce(String(i));
    await drain(d, async () => 204);
  }
  const page = evidence(d, "shop", "deliveries");
  expect(page.jsonl.trim().split("\n")).toHaveLength(10);
  expect(
    evidence(d, "shop", "deliveries", page.next ?? 0)
      .jsonl.trim()
      .split("\n"),
  ).toHaveLength(2);
  for (const k of evidenceCategory.options) expect(evidence(d, "shop", k).jsonl).not.toContain(secret);
  expect(retention(d)).toEqual({
    checks: 400,
    surveys: 400,
    dependencies: 400,
    executions: 400,
    deliveries: 400,
  });
  configure(d, { ...retention(d), deliveries: 30 });
  c.advance(31 * 86400000);
  prune(d);
  expect(list()).toHaveLength(0);
  expect(retention(d).dependencies).toBe(400);
});
it("distinguishes simulated and partial dependency reports without exporting raw errors", async () => {
  const d = c.deps;
  const target = { projectName: "shop", serviceName: "web" };
  expect(
    (
      await call(c.app, "/api/v1/projects/shop/services", {
        method: "POST",
        cookie: admin,
        origin: TEST_ORIGIN,
        body: { name: target.serviceName },
      })
    ).status,
  ).toBe(201);
  const project = {
    folder: ".",
    manager: "npm" as const,
    problem: null,
    nodeMismatch: null,
    directCount: 0,
    packages: [],
    advisories: [],
    advisoriesProblem: null,
    omitted: 0,
  };
  const report = {
    actionId: "first",
    checkedAt: new Date(d.now()).toISOString(),
    projects: [project],
    projectsOmitted: 2,
    simulated: true,
  };
  saveDependencyRecords(d.db, target, { report });
  saveDependencyRecords(d.db, target, {
    report: {
      ...report,
      actionId: "second",
      simulated: false,
      projectsOmitted: 0,
      projects: [{ ...project, advisoriesProblem: "private diagnostics" }],
    },
  });
  saveDependencyRecords(d.db, target, {
    report: { ...report, actionId: "third", simulated: false, projectsOmitted: 0 },
  });
  // A legacy row with an unknown shape cannot prevent the other reports from being exported.
  d.db.$client
    .prepare(
      "INSERT INTO dependency_evidence (id,project_name,service_name,report,created_at) VALUES ('legacy','shop','web',?,?)",
    )
    .run(JSON.stringify({ projects: [{ message: "private diagnostics" }] }), d.now());
  const exported = () => evidence(d, "shop", "dependencies").jsonl;
  expect(exported()).not.toContain("private diagnostics");
  expect(
    exported()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toMatchObject([
    { id: "first", simulated: true, projectsOmitted: 2, incomplete: true },
    { id: "second", simulated: false, incomplete: true, projects: [{ incomplete: true }] },
    { id: "third", simulated: false, incomplete: false },
    { id: "legacy", unreadable: true, incomplete: true, projects: [] },
  ]);
  configure(d, { ...retention(d), dependencies: 30 });
  c.advance(30 * 86400000);
  prune(d);
  expect(exported().trim().split("\n")).toHaveLength(4);
  c.advance(1);
  prune(d);
  expect(exported()).toBe("");
  expect(findDependencyRecords(d.db, target).report?.actionId).toBe("third");
});

it("subscribes to service actions without forwarding logs", async () => {
  const d = c.deps;
  subscribe(d, "shop", input);
  d.actions.enqueue({
    type: "service.deploy",
    projectName: "shop",
    serviceName: "web",
    title: "Deploy",
    run: (ctx) => ctx.log("sensitive text"),
  });
  await vi.waitFor(() => expect(list()[0]?.event.type).toBe("deploy.finished"));
  expect(JSON.stringify(list())).not.toContain("sensitive text");
  await feature.shutdown?.(d);
});
