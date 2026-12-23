import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ActionEntry, TrackedBranch } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { branchAudits, branchInventories } from "../../core/db/schema";
import {
  call,
  createTestContext,
  setupAdmin,
  signInMember,
  TEST_ORIGIN,
  type TestContext,
} from "../../testing/harness";
import { deliveries, subscribe } from "../events/outbox";
import { evidence, prune } from "../events/retention";
import { emitEvent, emitSummary } from "../notifications/service";
import { SETTLE_MS, tellNews } from "../security-watch/news";
import { findSurveyById } from "../security-watch/repo";
import { enqueueSurvey } from "../security-watch/survey";
import { auditPair } from "./runner";
import { branchManifest, history, inventory, maintainTracked, sources, untrack } from "./service";
import { readBranch } from "./source";

vi.mock("./source", async (original) => ({
  ...(await original<typeof import("./source")>()),
  readBranch: vi.fn(),
}));
vi.mock("./runner", () => ({ auditPair: vi.fn() }));
vi.mock("../notifications/service", async (original) => ({
  ...(await original<typeof import("../notifications/service")>()),
  emitEvent: vi.fn(),
  emitSummary: vi.fn(),
}));

let c: TestContext;
let admin: string;
let branch: TrackedBranch;
const path = "/projects/shop/tracked-branches";
const api = <T = unknown>(url: string, method = "GET", body?: unknown, cookie = admin) =>
  call<T>(c.app, `/api/v1${url}`, { method, body, cookie, origin: TEST_ORIGIN });
const root = { directory: ".", manager: "composer" as const };
const pkg = { ...root, name: "drupal/core", version: "10.6.23", kind: "direct" as const };
const finding = {
  ...pkg,
  advisory: "SA-CORE-1",
  severity: "high" as const,
  fix: "10.6.24",
  decision: "compatible" as const,
};
const sha = "b".repeat(40);
const input = () => ({
  provider: "github",
  repository: "org/app",
  branch: "main",
  role: "production",
  roots: [root],
  token: "opaque-example",
  expiresAt: new Date(c.deps.now() + 86400000).toISOString(),
});

async function done(id: string) {
  for (let n = 0; n < 300; n++) {
    const action = (await api<ActionEntry>(`/actions/${id}`)).body;
    if (action.status !== "queued" && action.status !== "running") return action;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out");
}
const check = async () => done((await api<ActionEntry>(`${path}/${branch.id}/audit`, "POST")).body.id);

beforeEach(async () => {
  vi.clearAllMocks();
  c = await createTestContext();
  admin = await setupAdmin(c.app);
  await api("/projects", "POST", { name: "shop" });
  const saved = await api<TrackedBranch>(path, "POST", input());
  expect(saved.status).toBe(201);
  branch = saved.body;
  vi.mocked(readBranch).mockResolvedValue({ commit: sha, pairs: [{ root, lock: "{}", manifest: "{}" }] });
  vi.mocked(auditPair).mockResolvedValue({
    packages: [pkg],
    findings: [finding],
    databaseAt: new Date(c.deps.now()).toISOString(),
  });
});
afterEach(async () => c.close());

describe("tracked dependencies", () => {
  it("supplements scheduled and manual audits and preserves evidence if a catalog fails", async () => {
    c.deps.config.advisorySources = ["team", "public"];
    const directory = join(c.dataDir, "advisories");
    await mkdir(directory);
    const file = join(directory, "team.json");
    const catalog = JSON.stringify({
      version: 1,
      advisories: [
        {
          id: "SA-CORE-1",
          package: pkg.name,
          ecosystem: "composer",
          affected: "<10.6.24",
          severity: "critical",
        },
      ],
    });
    await writeFile(file, catalog);
    expect((await check()).status).toBe("failed");
    expect(history(c.deps, branch.id)).toHaveLength(0);
    await writeFile(join(directory, "public.json"), catalog);
    const survey = enqueueSurvey(c.deps, "shop", "schedule");
    expect((await done(survey.action.id)).status).toBe("succeeded");
    expect(findSurveyById(c.deps.db, survey.survey.id)).toMatchObject({ counts: { critical: 2, high: 1 } });
    expect(sources(c.deps)[0]?.findings).toMatchObject([
      finding,
      { advisory: "local/team/SA-CORE-1", fix: null, decision: "review" },
      { advisory: "local/public/SA-CORE-1", fix: null, decision: "review" },
    ]);
    await writeFile(file, "invalid fixture");
    expect((await check()).status).toBe("failed");
    expect(sources(c.deps)[0]?.findings).toHaveLength(3);
    expect(sources(c.deps)[0]?.error).not.toContain("invalid fixture");
    expect(inventory(c.deps, pkg.name)[0]?.stale).toBe(true);
    expect(history(c.deps, branch.id)).toHaveLength(1);
    await writeFile(file, catalog);
    c.deps.config.advisorySources = ["team"];
    expect((await check()).status).toBe("succeeded");
    expect(history(c.deps, branch.id).some((r) => r.unchanged === 2 && r.fixed.length === 0)).toBe(true);
  });
  it("binds the encrypted grant to one branch and limits cross-project access", async () => {
    expect(JSON.stringify(branch)).not.toContain(input().token);
    expect(sources(c.deps)[0]?.sealedToken).not.toContain(input().token);
    const viewer = await signInMember(c.app, admin, "viewer@example.com", [
      { project: "shop", role: "viewer" },
    ]);
    expect((await api(path, "GET", undefined, viewer)).status).toBe(200);
    expect((await api(path, "POST", { ...input(), branch: "new" }, viewer)).status).toBe(403);
    expect((await api(`${path}/${branch.id}/audit`, "POST", undefined, viewer)).status).toBe(403);
    expect((await api("/inventory?name=drupal%2Fcore", "GET", undefined, viewer)).status).toBe(403);
    expect((await api(path, "POST", input())).status).toBe(409);
    expect(
      (await api(path, "POST", { ...input(), expiresAt: new Date(c.deps.now() - 1).toISOString() })).status,
    ).toBe(400);
  });
  it("audits a project without a box and preserves its last evidence on failure", async () => {
    const started = enqueueSurvey(c.deps, "shop", "schedule");
    expect((await done(started.action.id)).status).toBe("succeeded");
    expect(findSurveyById(c.deps.db, started.survey.id)).toMatchObject({
      counts: { high: 1 },
      targets: [{ status: "done", source: "dependencies" }],
    });
    expect(inventory(c.deps, "drupal/core", "<10.6.24")).toMatchObject([{ commit: sha, stale: false }]);
    expect(inventory(c.deps, "drupal/core", ">10.6.24")).toEqual([]);
    expect((await check()).status).toBe("succeeded");
    expect(history(c.deps, branch.id).some((r) => r.added.length === 0 && r.unchanged === 1)).toBe(true);
    vi.mocked(auditPair).mockRejectedValueOnce(new Error("Registry unavailable"));
    expect((await check()).status).toBe("failed");
    expect(inventory(c.deps, "drupal/core")[0]?.stale).toBe(true);
    expect(history(c.deps, branch.id)).toHaveLength(2);
    c.advance(SETTLE_MS);
    tellNews(c.deps, { calm: true });
    expect(emitSummary).toHaveBeenCalledTimes(1);
    expect(vi.mocked(emitSummary).mock.calls[0]?.[2]).toEqual([
      {
        name: "depsCheckFailed",
        headline: "1 package check failed",
        body: expect.stringMatching(
          /^1 package check failed:\nshop: org\/app@main: The composer audit failed\./,
        ),
      },
    ]);
    expect((await api(`${path}/${branch.id}`, "DELETE")).status).toBe(204);
    expect(history(c.deps, branch.id)).toEqual([]);
    expect(inventory(c.deps, "drupal/core")).toEqual([]);
  });
  it("keeps one inventory per audited commit and never substitutes the current head for history", async () => {
    const at = async (commit: string) =>
      (
        await api<{ items: { commit: string; version: string; stale: boolean }[] }>(
          "/inventory?name=drupal%2Fcore&commit=" + commit,
        )
      ).body.items;
    expect((await check()).status).toBe("succeeded");
    expect(await at("c".repeat(40))).toEqual([]);
    expect((await api("/inventory?name=drupal%2Fcore&commit=bad")).status).toBe(400);
    c.advance(10);
    expect((await check()).status).toBe("succeeded");
    const second = "c".repeat(40);
    c.advance(10);
    vi.mocked(readBranch).mockResolvedValueOnce({
      commit: second,
      pairs: [{ root, lock: "{}", manifest: "{}" }],
    });
    vi.mocked(auditPair).mockResolvedValueOnce({
      packages: [{ ...pkg, version: "10.6.24" }],
      findings: [],
      databaseAt: new Date(c.deps.now()).toISOString(),
    });
    expect((await check()).status).toBe("succeeded");
    expect(await at(sha)).toMatchObject([{ version: "10.6.23", commit: sha, stale: true }]);
    expect(await at(second)).toMatchObject([{ version: "10.6.24", commit: second, stale: false }]);
    expect(inventory(c.deps, pkg.name, "<10.6.24")).toEqual([]);
    const archived = () => evidence(c.deps, "shop", "inventory").jsonl;
    expect(c.deps.db.select().from(branchInventories).all()).toHaveLength(2);
    expect(archived().trim().split("\n")).toHaveLength(2);
    expect(archived()).not.toContain(input().token);
    expect(JSON.parse(archived().split("\n")[0] ?? "")).toMatchObject({
      project: "shop",
      repository: "org/app",
      branch: "main",
      commit: sha,
      sourceId: branch.id,
      inventory: [pkg],
    });
    c.advance(401 * 86400000);
    prune(c.deps);
    expect(inventory(c.deps, pkg.name, undefined, sha)).toEqual([]);
    expect(archived()).toBe("");
    expect(inventory(c.deps, pkg.name)).toMatchObject([{ commit: second, stale: true }]);
  });
  it("deletes archived inventories with a revoked branch", async () => {
    await check();
    const archived = () => evidence(c.deps, "shop", "inventory").jsonl;
    expect(c.deps.db.select().from(branchInventories).all()).toMatchObject([{ commit: sha }]);
    expect(archived()).toContain(sha);
    await api(`${path}/${branch.id}`, "DELETE");
    expect(archived()).toBe("");
  });
  const listen = () =>
    subscribe(c.deps, "shop", {
      endpoint: "https://receiver.example.org/events",
      types: ["vulnerability.new", "vulnerability.fixed"],
      secret: randomBytes(32).toString("hex"),
      minimum: "unknown",
    });
  it("links a fixed advisory to one retained audit past the recent history limit", async () => {
    listen();
    await check();
    c.advance(5);
    vi.mocked(auditPair).mockResolvedValueOnce({
      packages: [{ ...pkg, version: "10.6.24" }],
      findings: [],
      databaseAt: new Date(c.deps.now()).toISOString(),
    });
    await check();
    const event = deliveries(c.deps, "shop")[0]?.event;
    expect(event?.type).toBe("vulnerability.fixed");
    if (!event) throw Error("Missing event");
    const row = c.deps.db
      .select()
      .from(branchAudits)
      .all()
      .find((v) => v.id === event.data.reference);
    if (!row) throw Error("Missing audit");
    c.deps.db.transaction((tx) => {
      for (let i = 0; i < 400; i++) {
        const id = `later${i}`;
        tx.insert(branchAudits)
          .values({
            ...row,
            id,
            checkedAt: new Date(c.deps.now() + i + 1),
            result: { ...row.result, id, fixed: [] },
          })
          .run();
      }
    });
    expect(history(c.deps, branch.id).some((a) => a.id === row.id)).toBe(false);
    const get = () => call<{ items: { id: string }[] }>(c.app, event.evidence, { cookie: admin });
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.body.items.map((r) => r.id)).toEqual([row.id]);
    expect(response.body.items[0]).toEqual(row.result);
    c.advance(401 * 86400000);
    prune(c.deps);
    expect((await get()).status).toBe(401);
    expect(history(c.deps, branch.id, event.data.reference)).toEqual([]);
  });
  it.each([true, false])(
    "links the single branch alert to the last overlapping exception (intermediate sweep %s)",
    async (intermediate) => {
      listen();
      await check();
      vi.mocked(emitEvent).mockClear();
      for (const hours of [1, 2]) {
        const response = await api(`${path}/${branch.id}/exceptions`, "POST", {
          kind: "accepted_risk",
          reason: "Testing",
          advisory: finding.advisory,
          endsAt: new Date(c.deps.now() + hours * 3600000).toISOString(),
        });
        expect(response.status).toBe(201);
      }
      c.advance(3600000);
      if (intermediate) maintainTracked(c.deps, false);
      expect(emitEvent).not.toHaveBeenCalled();
      c.advance(3600000);
      maintainTracked(c.deps, false);
      maintainTracked(c.deps, false);
      expect(emitEvent).toHaveBeenCalledTimes(1);
      const events = deliveries(c.deps, "shop");
      expect(events).toHaveLength(1);
      const event = events[0]?.event;
      if (!event) throw Error("Missing exception event");
      const response = await call<{ items: { id: string; endsAt: string }[] }>(c.app, event.evidence, {
        cookie: admin,
      });
      expect(response.status).toBe(200);
      expect(response.body.items.map((r) => r.id)).toEqual([event.data.reference]);
      expect(response.body.items[0]?.endsAt).toBe(new Date(c.deps.now()).toISOString());
    },
  );
  it("revokes every concurrent manifest read and audit before the next request", async () => {
    let finish = () => {};
    const pause = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const signals: AbortSignal[] = [];
    const head = vi.fn(async (_url: Parameters<typeof fetch>[0], options?: RequestInit) => {
      if (options?.signal) signals.push(options.signal);
      await pause;
      return Response.json({ commit: { sha } });
    });
    vi.mocked(readBranch).mockImplementationOnce(async (_spec, _token, signal) => {
      signals.push(signal);
      await pause;
      return { commit: sha, pairs: [{ root, lock: "{}", manifest: "{}" }] };
    });
    const pending = check();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    const reads = Promise.allSettled([
      branchManifest(c.deps, "shop", branch.id, head),
      branchManifest(c.deps, "shop", branch.id, head),
    ]);
    untrack(c.deps, "shop", branch.id);
    finish();
    expect((await reads).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect((await pending).status).toBe("failed");
    expect(signals.map((s) => s.aborted)).toEqual([true, true, true]);
    expect(head).toHaveBeenCalledTimes(2);
    expect(auditPair).not.toHaveBeenCalled();
    expect(emitEvent).not.toHaveBeenCalled();
  });
  it("checks the read expiry again between resolving a head and downloading its manifest", async () => {
    const request = vi.fn(async () => {
      c.advance(86400001);
      return Response.json({ commit: { sha } });
    });
    await expect(branchManifest(c.deps, "shop", branch.id, request)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("never reads a branch after the grant expires", async () => {
    c.advance(86400001);
    const started = enqueueSurvey(c.deps, "shop", "schedule");
    await vi.waitFor(() => expect(findSurveyById(c.deps.db, started.survey.id)?.status).toBe("failed"));
    expect(readBranch).not.toHaveBeenCalled();
  });
});

import { advisories, pollDrupal } from "./feeds";

describe("Drupal feeds", () => {
  const xml = (id: string, name: string) =>
    `<rss><channel><item><guid>${id}</guid><description><![CDATA[<a href="/project/${name}">module</a>]]></description></item></channel></rss>`;
  it("reads machine names and rejects broken XML or a DTD", () => {
    expect(advisories("contrib/", xml("a", "my_mod"))[0]?.packages).toEqual(new Set(["drupal/my_mod"]));
    expect(advisories("psa/", xml("a", "my_mod"))[0]?.packages.has("*")).toBe(true);
    expect(() => advisories("", "<rss/>")).toThrow();
    expect(() => advisories("", `<!DOCTYPE rss>${xml("a", "my_mod")}`)).toThrow();
  });
  it("polls once an hour, checks only affected projects and retries failed actions", async () => {
    await check();
    let core = "A",
      contrib = "B";
    const fetchFeed = vi.fn(
      async (url: Parameters<typeof fetch>[0]) =>
        new Response(
          xml(String(url).includes("contrib") ? contrib : String(url).includes("psa") ? "P" : core, "other"),
        ),
    );
    const poll = () => pollDrupal(c.deps, new Set(["shop"]), new AbortController().signal, fetchFeed);
    await poll();
    await poll();
    expect(fetchFeed).toHaveBeenCalledTimes(3);
    contrib = "B2";
    c.advance(3600000);
    await poll();
    expect(auditPair).toHaveBeenCalledTimes(1);
    core = "A2";
    vi.mocked(auditPair).mockRejectedValueOnce(new Error("registry"));
    c.advance(3600000);
    await poll();
    expect(auditPair).toHaveBeenCalledTimes(2);
    c.advance(3600000);
    await poll();
    c.advance(3600000);
    await poll();
    expect(auditPair).toHaveBeenCalledTimes(3);
    expect(sources(c.deps)[0]?.error).toBeNull();
  });
  it("tells of feeds that stay unreadable, once, and not of a short absence", async () => {
    await check();
    let away = true;
    const fetchFeed = vi.fn(async () => {
      if (away) throw new Error("no answer");
      return new Response(xml("A", "other"));
    });
    const hours = async (count: number) => {
      for (let hour = 0; hour < count; hour++) {
        c.advance(3600000);
        await pollDrupal(c.deps, new Set(["shop"]), new AbortController().signal, fetchFeed);
      }
    };
    vi.mocked(emitEvent).mockClear();
    await hours(3);
    away = false;
    await hours(1);
    away = true;
    await hours(12);
    expect(emitEvent).not.toHaveBeenCalled();
    await hours(3);
    const told = vi.mocked(emitEvent).mock.calls.map(([, event]) => event);
    expect(new Set(told.map(({ id }) => id)).size).toBe(1);
    expect(told[0]).toMatchObject({
      name: "depsCheckFailed",
      body: expect.stringContaining("/security/rss.xml, /security/contrib/rss.xml, /security/psa/rss.xml"),
    });
  });
});
