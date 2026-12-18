import { writeFileSync } from "node:fs";
import type {
  ActionEntry,
  ProjectWatch,
  StartedWatchSurvey,
  WatchDiff,
  WatchExceptionList,
  WatchHistory,
  WatchSurvey,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeTools, ToolRequest, ToolResult } from "../../core/tools";
import {
  apiErrorOf,
  authPost,
  call,
  createTestContext,
  setupAdmin,
  TEST_EMAIL,
  TEST_ORIGIN,
  TEST_PASSWORD,
  type TestContext,
} from "../../testing/harness";
import type { PanelEvent } from "../notifications/service";
import { noteCapacityReading } from "../project-expiry/capacity";
import { findService } from "../services/repo";
import { announceEndedExceptions } from "./events";
import { findSurveyById, insertSurvey, latestSurveys, runningSurveys } from "./repo";
import { startWatchScheduler, stopWatchScheduler, type WatchScheduler } from "./scheduler";

const sent = vi.hoisted(() => [] as { name: string; id: string; title: string; body: string }[]);

vi.mock("../notifications/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../notifications/service")>();
  return {
    ...actual,
    emitEvent: (_deps: unknown, event: PanelEvent) => {
      sent.push({ name: event.name, id: event.id, title: event.title, body: event.body });
    },
  };
});

const HELPER = `registry.example/opsifier@sha256:${"a".repeat(64)}`;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

interface Vuln {
  id: string;
  pkg: string;
  version: string;
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
}

let context: TestContext;
let cookie: string;
/** What the scanner finds in each project's image, as the test says. */
const images = new Map<string, Vuln[]>();
/** Scans that wait until the test lets them through, by project. */
const held = new Map<string, () => void>();
const failing = new Set<string>();

function api<T = unknown>(path: string, method = "GET", body?: unknown) {
  return call<T>(context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });
}

async function waitForAction(id: string): Promise<ActionEntry & { log: string }> {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    const { status, body } = await api<ActionEntry & { log: string }>(`/actions/${id}`);
    if (status !== 200) {
      throw new Error(`The action answered ${status}`);
    }
    if (body.status !== "queued" && body.status !== "running") {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("The action did not finish");
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("The condition never held");
}

const tools = () => context.deps.tools as FakeTools;
const valueAfter = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1] ?? "";
const isScan = (request: ToolRequest) =>
  request.command === "docker" &&
  request.args.includes("--entrypoint=trivy") &&
  request.args.includes("--input");
const scansOf = (project: string) =>
  tools().calls.filter((request) => isScan(request) && projectOf(request) === project);

function report(vulns: readonly Vuln[]) {
  return {
    SchemaVersion: 2,
    Trivy: { Version: "0.77.0" },
    Metadata: { OS: { Family: "debian", Name: "12.4" } },
    Results: [
      {
        Target: "image (debian 12.4)",
        Class: "os-pkgs",
        Type: "debian",
        Vulnerabilities: vulns.map((vuln) => ({
          VulnerabilityID: vuln.id,
          PkgName: vuln.pkg,
          InstalledVersion: vuln.version,
          FixedVersion: `${vuln.version}-fix`,
          Severity: vuln.severity,
        })),
      },
    ],
  };
}

/** Which project's image went into which archive, as Docker was asked to export it. */
const archives = new Map<string, string>();

function noteExport(request: ToolRequest): void {
  if (request.command !== "docker" || request.args[0] !== "save") {
    return;
  }
  const archive = (request.args.find((arg) => arg.startsWith("--output=")) ?? "").slice("--output=".length);
  const imageId = request.args.at(-1);
  const project = [...images.keys()].find(
    (name) => findService(context.deps.db, name, "web")?.deployed?.imageId === imageId,
  );
  if (project !== undefined) {
    archives.set(archive, project);
  }
}

/** The project whose image a scan reads, from the archive it was exported to. */
const projectOf = (request: ToolRequest): string => archives.get(valueAfter(request.args, "--input")) ?? "";

beforeEach(async () => {
  sent.length = 0;
  images.clear();
  archives.clear();
  held.clear();
  failing.clear();
  context = await createTestContext({ env: { OPSIFIER_HELPER_IMAGE: HELPER } });
  cookie = await setupAdmin(context.app);
  tools().handler = (request): ToolResult | Promise<ToolResult> | undefined => {
    noteExport(request);
    if (!isScan(request)) {
      return undefined;
    }
    const project = projectOf(request);
    const answer = (): ToolResult => {
      if (failing.has(project)) {
        return { exitCode: 1, tail: ["FATAL the scanner broke"] };
      }
      writeFileSync(valueAfter(request.args, "--output"), JSON.stringify(report(images.get(project) ?? [])));
      return { exitCode: 0, tail: [] };
    };
    if (held.has(project)) {
      return new Promise<ToolResult>((resolve) => {
        const release = held.get(project);
        held.set(project, () => {
          release?.();
          resolve(answer());
        });
      });
    }
    return answer();
  };
});

afterEach(async () => {
  stopWatchScheduler(context.deps);
  await context.close();
});

async function deployedProject(name: string, vulns: Vuln[]): Promise<void> {
  images.set(name, vulns);
  expect((await api("/projects", "POST", { name })).status).toBe(201);
  expect((await api(`/projects/${name}/services`, "POST", { name: "web" })).status).toBe(201);
  await api(`/projects/${name}/services/web/source`, "PUT", { image: `example/${name}:1` });
  const deploy = await api<ActionEntry>(`/projects/${name}/services/web/deploy`, "POST");
  expect((await waitForAction(deploy.body.id)).status).toBe("succeeded");
}

async function scan(project: string) {
  const accepted = await api<ActionEntry>(`/projects/${project}/services/web/vulnerabilities`, "POST");
  expect(accepted.status).toBe(202);
  return waitForAction(accepted.body.id);
}

const history = async (project: string) =>
  (await api<WatchHistory>(`/projects/${project}/services/web/vulnerabilities/history`)).body.items;
const diff = async (project: string, query = "") =>
  (await api<WatchDiff>(`/projects/${project}/services/web/vulnerabilities/diff${query}`)).body;
const names = (findings: { advisory: string; packageName: string; installedVersion: string }[]) =>
  findings.map((finding) => `${finding.advisory} ${finding.packageName} ${finding.installedVersion}`).sort();
const projectWatch = async (project: string) =>
  (await api<ProjectWatch>(`/projects/${project}/security`)).body;

/** A scheduler as the panel starts it, that only looks when the test says. */
const startScheduler = (): WatchScheduler =>
  startWatchScheduler(context.deps, { bootGraceMs: 0, tickMs: HOUR_MS });

/** Signs in again: a session over plain HTTP lasts twelve hours, and the clock moves by days here. */
async function signInAgain(): Promise<void> {
  const login = await authPost(context.app, "login", { email: TEST_EMAIL, password: TEST_PASSWORD });
  if (login.cookie === undefined) {
    throw new Error(`Could not sign in again: ${login.status}`);
  }
  cookie = login.cookie;
}

/** Moves the clock to the next time of day given, in UTC. */
async function advanceTo(hours: number, minutes = 0): Promise<void> {
  const now = context.deps.now();
  const day = now - (now % DAY_MS);
  let target = day + hours * HOUR_MS + minutes * 60_000;
  if (target <= now) {
    target += DAY_MS;
  }
  context.advance(target - now);
  await signInAgain();
}

const A: Vuln = { id: "CVE-A", pkg: "openssl", version: "3.0.1", severity: "HIGH" };
const A2: Vuln = { id: "CVE-A", pkg: "openssl", version: "3.0.5", severity: "HIGH" };
const B: Vuln = { id: "CVE-B", pkg: "zlib", version: "1.2.11", severity: "CRITICAL" };
const C: Vuln = { id: "CVE-C", pkg: "curl", version: "7.88.0", severity: "MEDIUM" };
const D: Vuln = { id: "CVE-D", pkg: "libxml2", version: "2.9.14", severity: "HIGH" };
const E: Vuln = { id: "CVE-E", pkg: "sqlite", version: "3.40.0", severity: "MEDIUM" };

describe("the watch over a service's image", () => {
  it("writes down each scan and alerts on the gap, never on the total", async () => {
    await deployedProject("shop", [A, B, C]);

    await scan("shop");
    let [first] = await history("shop");
    expect(first).toMatchObject({
      source: "image",
      total: 3,
      new: 3,
      fixed: 0,
      unchanged: 0,
      partial: false,
    });
    // The first result is where the watch starts from: nothing to compare it with, so nothing is said.
    expect(sent).toEqual([]);

    // openssl moves to a version that still has the flaw, zlib goes, libxml2 and sqlite come.
    images.set("shop", [A2, C, D, E]);
    await scan("shop");
    const gap = await diff("shop");
    expect(names(gap.new)).toEqual(["CVE-A openssl 3.0.5", "CVE-D libxml2 2.9.14", "CVE-E sqlite 3.40.0"]);
    expect(names(gap.fixed)).toEqual(["CVE-A openssl 3.0.1", "CVE-B zlib 1.2.11"]);
    expect(gap.unchanged).toBe(1);
    expect(gap.to).toMatchObject({ new: 3, fixed: 2, unchanged: 1, total: 4 });
    expect(sent.map((event) => event.name).sort()).toEqual(["vulnerabilityFixed", "vulnerabilityNew"]);
    const announced = sent.find((event) => event.name === "vulnerabilityNew");
    // Medium is below the watch's default severity.
    expect(announced?.title).toContain("2 new vulnerabilities");
    expect(announced?.body).toContain("CVE-A");
    expect(announced?.body).toContain("CVE-D");
    expect(announced?.body).not.toContain("CVE-E");

    // The same again: an empty gap, the same fingerprint, and nothing said.
    sent.length = 0;
    await scan("shop");
    const items = await history("shop");
    expect(items).toHaveLength(3);
    [first] = items;
    expect(first).toMatchObject({ new: 0, fixed: 0, unchanged: 4 });
    expect(first?.fingerprint).toBe(items[1]?.fingerprint);
    const empty = await diff("shop");
    expect(empty.new).toEqual([]);
    expect(empty.fixed).toEqual([]);
    expect(sent).toEqual([]);

    // Any two results compare, older first.
    const oldest = items[2]?.id ?? "";
    const newest = items[0]?.id ?? "";
    expect(names((await diff("shop", `?from=${oldest}&to=${newest}`)).fixed)).toEqual([
      "CVE-A openssl 3.0.1",
      "CVE-B zlib 1.2.11",
    ]);
    const backwards = await api(
      `/projects/shop/services/web/vulnerabilities/diff?from=${newest}&to=${oldest}`,
    );
    expect(backwards.status).toBe(400);
  });

  it("keeps out of an alert what an exception covers, until its end, then counts it again once", async () => {
    await deployedProject("shop", [A]);
    await scan("shop");
    const tooLate = new Date(context.deps.now() + 400 * DAY_MS).toISOString().slice(0, 10);
    const refused = await api(`/projects/shop/services/web/vulnerabilities/exceptions`, "POST", {
      advisory: "CVE-A",
      kind: "accepted_risk",
      reason: "Not reachable from outside",
      endsAt: tooLate,
    });
    expect(refused.status).toBe(400);
    expect(apiErrorOf(refused).code).toBe("exception_too_long");
    const unknown = await api(`/projects/shop/services/web/vulnerabilities/exceptions`, "POST", {
      advisory: "CVE-Z",
      kind: "false_positive",
      reason: "Never there",
      endsAt: new Date(context.deps.now() + 3 * DAY_MS).toISOString(),
    });
    expect(unknown.status).toBe(404);

    const created = await api<WatchExceptionList>(
      `/projects/shop/services/web/vulnerabilities/exceptions`,
      "POST",
      {
        advisory: "CVE-A",
        kind: "accepted_risk",
        reason: "Not reachable from outside",
        endsAt: new Date(context.deps.now() + 3 * DAY_MS).toISOString(),
      },
    );
    expect(created.status).toBe(201);
    expect(created.body.items).toHaveLength(1);
    expect(created.body.items[0]).toMatchObject({
      advisory: "CVE-A",
      author: "admin@example.com",
      active: true,
    });
    expect((await projectWatch("shop")).open).toMatchObject({ total: 0, excepted: 1 });

    // Fixed, then back while its exception holds: not announced as new.
    images.set("shop", []);
    await scan("shop");
    sent.length = 0;
    images.set("shop", [A]);
    await scan("shop");
    expect(sent.filter((event) => event.name === "vulnerabilityNew")).toEqual([]);

    // Past its end it counts again, and is said once.
    context.advance(4 * DAY_MS);
    await signInAgain();
    announceEndedExceptions(context.deps, new Date(context.deps.now()));
    announceEndedExceptions(context.deps, new Date(context.deps.now()));
    const ended = sent.filter((event) => event.id.startsWith("exception-end:"));
    expect(ended).toHaveLength(1);
    expect(ended[0]?.name).toBe("vulnerabilityNew");
    expect((await projectWatch("shop")).open).toMatchObject({ total: 1, excepted: 0 });

    const all = await api<WatchExceptionList>("/security/exceptions?state=all");
    expect(all.body.items.map((item) => item.active)).toEqual([false]);
    expect((await api<WatchExceptionList>("/security/exceptions")).body.items).toEqual([]);
  });

  it("ends an exception early on request", async () => {
    await deployedProject("shop", [A]);
    await scan("shop");
    const created = await api<WatchExceptionList>(
      `/projects/shop/services/web/vulnerabilities/exceptions`,
      "POST",
      {
        advisory: "CVE-A",
        kind: "false_positive",
        reason: "The scanner reads the wrong version",
        endsAt: new Date(context.deps.now() + 30 * DAY_MS).toISOString().slice(0, 10),
      },
    );
    const id = created.body.items[0]?.id ?? "";
    const ended = await api(`/projects/shop/services/web/vulnerabilities/exceptions/${id}`, "DELETE");
    expect(ended.status).toBe(200);
    expect(ended.body).toMatchObject({ active: false });
    expect((await projectWatch("shop")).open).toMatchObject({ total: 1, excepted: 0 });
  });

  it("follows a service to its new name", async () => {
    await deployedProject("shop", [A]);
    await scan("shop");
    const stop = await api<ActionEntry>("/projects/shop/services/web/stop", "POST");
    expect((await waitForAction(stop.body.id)).status).toBe("succeeded");
    const moved = await api("/projects/shop/services/web/rename", "POST", {
      projectName: "shop",
      name: "site",
    });
    expect(moved.status).toBe(200);
    const items = (await api<WatchHistory>("/projects/shop/services/site/vulnerabilities/history")).body
      .items;
    expect(items).toHaveLength(1);
  });
});

describe("surveys", () => {
  it("survey a project now, and asking twice gives the same survey", async () => {
    await deployedProject("shop", [A, C]);
    const first = await api<StartedWatchSurvey>("/projects/shop/security/surveys", "POST");
    const second = await api<StartedWatchSurvey>("/projects/shop/security/surveys", "POST");
    expect(first.status).toBe(202);
    expect(second.body.survey.id).toBe(first.body.survey.id);
    const action = await waitForAction(first.body.action.id);
    expect(action.status).toBe("succeeded");
    const survey = (await api<WatchSurvey>(`/projects/shop/security/surveys/${first.body.survey.id}`)).body;
    expect(survey).toMatchObject({ status: "done", trigger: "manual", new: 2, fixed: 0 });
    expect(survey.targets).toEqual([
      expect.objectContaining({ serviceName: "web", source: "image", status: "done" }),
    ]);
    expect((await history("shop"))[0]?.surveyId).toBe(survey.id);
  });

  it("waits for memory when asked for by hand too, says why, and can be cancelled meanwhile", async () => {
    await deployedProject("shop", [A]);
    noteCapacityReading(context.deps, {
      at: context.deps.now(),
      memoryPercent: 93,
      cpuPercent: 10,
      diskPercent: 40,
    });
    const started = await api<StartedWatchSurvey>("/projects/shop/security/surveys", "POST");
    const path = `/projects/shop/security/surveys/${started.body.survey.id}`;
    await until(() =>
      (findSurveyById(context.deps.db, started.body.survey.id)?.reason ?? "").includes("93%"),
    );
    expect((await api<WatchSurvey>(path)).body.status).toBe("running");
    expect(scansOf("shop")).toHaveLength(0);

    expect((await api(`/actions/${started.body.action.id}/cancel`, "POST")).status).toBeLessThan(300);
    expect((await waitForAction(started.body.action.id)).status).toBe("cancelled");
    expect((await api<WatchSurvey>(path)).body).toMatchObject({ status: "cancelled", reason: "Cancelled." });
    expect(scansOf("shop")).toHaveLength(0);
  });

  it("ends as failed, not cancelled, when the panel stops during it", async () => {
    await deployedProject("shop", [A]);
    noteCapacityReading(context.deps, {
      at: context.deps.now(),
      memoryPercent: 93,
      cpuPercent: 10,
      diskPercent: 40,
    });
    const started = await api<StartedWatchSurvey>("/projects/shop/security/surveys", "POST");
    const id = started.body.survey.id;
    await until(() => (findSurveyById(context.deps.db, id)?.reason ?? "").includes("93%"));

    await context.deps.actions.stop(1000);
    expect(findSurveyById(context.deps.db, id)).toMatchObject({
      status: "failed",
      reason: "The panel stopped during the survey.",
    });
  });

  it("never run two at once on a server", async () => {
    await deployedProject("shop", [A]);
    await deployedProject("blog", [B]);
    held.set("shop", () => undefined);
    const shop = await api<StartedWatchSurvey>("/projects/shop/security/surveys", "POST");
    await until(() => scansOf("shop").length === 1);
    const blog = await api<StartedWatchSurvey>("/projects/blog/security/surveys", "POST");
    // The second waits for the first, however long it takes.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(scansOf("blog")).toHaveLength(0);
    expect((await waitForActionStatus(blog.body.action.id)).status).toBe("running");
    held.get("shop")?.();
    expect((await waitForAction(shop.body.action.id)).status).toBe("succeeded");
    const blogDone = await waitForAction(blog.body.action.id);
    expect(blogDone.status).toBe("succeeded");
    expect(blogDone.log).toContain("Another survey is under way");
  });

  it("say what failed, and alert only on what nobody watched", async () => {
    await deployedProject("shop", [A]);
    failing.add("shop");
    const manual = await api<StartedWatchSurvey>("/projects/shop/security/surveys", "POST");
    expect((await waitForAction(manual.body.action.id)).status).toBe("failed");
    const survey = (await api<WatchSurvey>(`/projects/shop/security/surveys/${manual.body.survey.id}`)).body;
    expect(survey.status).toBe("failed");
    expect(survey.targets[0]).toMatchObject({ status: "failed" });
    // A person started it: the failure shows where they started it.
    expect(sent.filter((event) => event.name === "scanFailed")).toEqual([]);

    // The same, started by the schedule.
    await advanceTo(1, 30);
    const scheduler = startScheduler();
    await scheduler.tick();
    const [running] = runningSurveys(context.deps.db);
    expect(running?.trigger).toBe("schedule");
    await waitForAction(running?.actionId ?? "");
    expect(sent.filter((event) => event.name === "scanFailed")).toHaveLength(1);
  });
});

async function waitForActionStatus(id: string) {
  return (await api<ActionEntry>(`/actions/${id}`)).body;
}

describe("the schedule", () => {
  it("surveys each watched project in the window, and leaves out the ephemeral and the unwatched", async () => {
    await deployedProject("shop", [A]);
    await deployedProject("blog", [B]);
    await api("/projects", "POST", { name: "left-out" });
    expect((await api("/security/projects/left-out", "PUT", { watched: false })).status).toBe(200);
    await advanceTo(1, 10);
    const scheduler = startScheduler();

    const started: string[] = [];
    for (let round = 0; round < 6; round += 1) {
      await scheduler.tick();
      const [running] = runningSurveys(context.deps.db);
      if (running !== undefined) {
        started.push(running.projectName);
        await waitForAction(running.actionId ?? "");
      }
    }
    expect(started.sort()).toEqual(["blog", "shop"]);
    const overview = await api<{ projects: ProjectWatch[] }>("/security");
    const leftOut = overview.body.projects.find((project) => project.projectName === "left-out");
    expect(leftOut).toMatchObject({ watched: false, nextAt: null, lastSurvey: null });
  });

  it("waits while the server's memory is at its limit", async () => {
    await deployedProject("shop", [A]);
    await advanceTo(1, 30);
    const scheduler = startScheduler();
    noteCapacityReading(context.deps, {
      at: context.deps.now(),
      memoryPercent: 92,
      cpuPercent: 10,
      diskPercent: 40,
    });
    await scheduler.tick();
    expect(runningSurveys(context.deps.db)).toEqual([]);
    expect(scheduler.heldBack).toContain("92%");
    expect((await api<{ heldBack: string | null }>("/security")).body.heldBack).toContain("92%");

    noteCapacityReading(context.deps, {
      at: context.deps.now(),
      memoryPercent: 45,
      cpuPercent: 10,
      diskPercent: 40,
    });
    await scheduler.tick();
    const [running] = runningSurveys(context.deps.db);
    expect(running?.projectName).toBe("shop");
    await waitForAction(running?.actionId ?? "");
    expect(scheduler.heldBack).toBeNull();
  });

  it("records a window that ended before a survey could start, and says so once", async () => {
    await deployedProject("shop", [A]);
    await advanceTo(0, 30);
    const scheduler = startScheduler();
    await scheduler.tick();
    await advanceTo(1, 5);
    noteCapacityReading(context.deps, {
      at: context.deps.now(),
      memoryPercent: 95,
      cpuPercent: 10,
      diskPercent: 40,
    });
    await scheduler.tick();
    expect(runningSurveys(context.deps.db)).toEqual([]);

    await advanceTo(5, 1);
    await scheduler.tick();
    await scheduler.tick();
    const missed = sent.filter((event) => event.name === "scheduleMissed");
    expect(missed).toHaveLength(1);
    expect(missed[0]?.body).toContain("95%");
    expect(latestSurveys(context.deps.db).get("shop")).toMatchObject({ status: "missed" });
  });

  it("catches up after a restart a project whose last survey is more than a day old", async () => {
    await deployedProject("shop", [A]);
    await api("/projects", "POST", { name: "fresh" });
    await advanceTo(12);
    insertSurvey(context.deps.db, {
      id: "old-survey",
      projectName: "shop",
      trigger: "schedule",
      status: "done",
      actionId: null,
      windowDay: null,
      counts: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
      targets: [],
      startedAt: new Date(context.deps.now() - 30 * HOUR_MS),
      finishedAt: new Date(context.deps.now() - 30 * HOUR_MS),
    });

    // A panel that comes back at noon, far from the window.
    const scheduler = startScheduler();
    await scheduler.tick();
    const [running] = runningSurveys(context.deps.db);
    expect(running).toMatchObject({ projectName: "shop", trigger: "catch_up" });
    await waitForAction(running?.actionId ?? "");

    // Caught up once; a project never surveyed waits for the window.
    await scheduler.tick();
    expect(runningSurveys(context.deps.db)).toEqual([]);
    expect(latestSurveys(context.deps.db).get("fresh")).toBeUndefined();
  });

  it("starts nothing in the window while another survey runs", async () => {
    await deployedProject("shop", [A]);
    await deployedProject("blog", [B]);
    held.set("shop", () => undefined);
    const manual = await api<StartedWatchSurvey>("/projects/shop/security/surveys", "POST");
    await until(() => scansOf("shop").length === 1);
    await advanceTo(1, 30);
    const scheduler = startScheduler();
    await scheduler.tick();
    await scheduler.tick();
    expect(runningSurveys(context.deps.db).map((survey) => survey.projectName)).toEqual(["shop"]);
    held.get("shop")?.();
    await waitForAction(manual.body.action.id);
  });
});
