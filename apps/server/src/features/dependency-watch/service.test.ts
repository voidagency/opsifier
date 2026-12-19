import type { ActionEntry, TrackedBranch } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { branchInventories } from "../../core/db/schema";
import {
  call,
  createTestContext,
  setupAdmin,
  signInMember,
  TEST_ORIGIN,
  type TestContext,
} from "../../testing/harness";
import { emitEvent } from "../notifications/service";
import { findSurveyById } from "../security-watch/repo";
import { enqueueSurvey } from "../security-watch/survey";
import { auditPair } from "./runner";
import { history, inventory, maintainTracked, sources } from "./service";
import { readBranch } from "./source";

vi.mock("./source", async (original) => ({
  ...(await original<typeof import("./source")>()),
  readBranch: vi.fn(),
}));
vi.mock("./runner", () => ({ auditPair: vi.fn() }));
vi.mock("../notifications/service", async (original) => ({
  ...(await original<typeof import("../notifications/service")>()),
  emitEvent: vi.fn(),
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
    expect(emitEvent).toHaveBeenCalledWith(c.deps, expect.objectContaining({ name: "depsCheckFailed" }));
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
    const archived = () => c.deps.db.select().from(branchInventories).all();
    expect(archived()).toHaveLength(2);
    expect(JSON.stringify(archived())).not.toContain(input().token);
    c.advance(401 * 86400000);
    maintainTracked(c.deps, true);
    expect(inventory(c.deps, pkg.name, undefined, sha)).toEqual([]);
    expect(archived()).toEqual([]);
    expect(inventory(c.deps, pkg.name)).toMatchObject([{ commit: second, stale: true }]);
  });
  it("deletes archived inventories with a revoked branch", async () => {
    await check();
    const archived = () => c.deps.db.select().from(branchInventories).all();
    expect(archived()).toMatchObject([{ commit: sha }]);
    await api(`${path}/${branch.id}`, "DELETE");
    expect(archived()).toEqual([]);
  });
  it("announces a branch finding once after overlapping exceptions", async () => {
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
    maintainTracked(c.deps, false);
    expect(emitEvent).not.toHaveBeenCalled();
    c.advance(3600000);
    maintainTracked(c.deps, false);
    maintainTracked(c.deps, false);
    expect(emitEvent).toHaveBeenCalledTimes(1);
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
});
