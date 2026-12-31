import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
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
import { MAX_GLOBAL_CONCURRENCY } from "../../core/actions";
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
import type { PanelEvent, SummaryPart } from "../notifications/service";
import {
  noteCapacityReading,
  READING_FRESH_MS,
  readCapacityGate,
  saveCapacityGate,
} from "../project-expiry/capacity";
import { listServiceRecords } from "../services/repo";
import { announceEndedExceptions } from "./events";
import { SETTLE_MS, tellNews } from "./news";
import { recordObservation } from "./record";
import {
  findSurveyById,
  insertSurvey,
  lastResult,
  latestSurveys,
  openFindings,
  pruneWatch,
  runningSurveys,
} from "./repo";
import { startWatchScheduler, stopWatchScheduler, type WatchScheduler } from "./scheduler";
import { enqueueSurvey, ROOM_WAIT_MS } from "./survey";

const sent = vi.hoisted(() => [] as { name: string; id: string; title: string; body: string }[]);

vi.mock("../notifications/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../notifications/service")>();
  return {
    ...actual,
    emitEvent: (_deps: unknown, event: PanelEvent) => {
      sent.push({ name: event.name, id: event.id, title: event.title, body: event.body });
    },
    emitSummary: (_deps: unknown, { id }: { id: string }, parts: readonly SummaryPart[]) => {
      sent.push(...parts.map(({ name, headline, body }) => ({ name, id, title: headline, body })));
    },
  };
});

/** What the watch has kept to say, once no survey runs and nothing came for a while. */
function settle(): void {
  context.advance(SETTLE_MS);
  tellNews(context.deps, { calm: true });
}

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
    await delay(5);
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
  const project = [...images.keys()].find((name) =>
    listServiceRecords(context.deps.db, name).some((record) => record.deployed?.imageId === imageId),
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
  await deployImage(name, "web");
}

async function deployImage(name: string, service: string) {
  expect((await api(`/projects/${name}/services`, "POST", { name: service })).status).toBe(201);
  const path = `/projects/${name}/services/${service}`;
  await api(`${path}/source`, "PUT", { image: `example/${name}-${service}:1` });
  const deploy = await api<ActionEntry>(`${path}/deploy`, "POST");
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

describe("a script that failed on a node", () => {
  /** What the node says it did: it has nobody of its own to tell. */
  const onFront = (id: string, change: Partial<Parameters<typeof context.deps.actions.mirror>[1]> = {}) => {
    const at = new Date(context.deps.now());
    context.deps.actions.mirror("front", {
      id,
      type: "service.script",
      title: "Run nightly on shop/web",
      status: "failed",
      projectName: "shop",
      serviceName: "web",
      actorEmail: null,
      origin: "system",
      originDetail: null,
      hasLog: true,
      logTruncated: false,
      phase: null,
      error: "Exit code 1",
      createdAt: at,
      startedAt: at,
      finishedAt: at,
      ...change,
    });
  };

  it("is told by the panel when nobody was watching, once", () => {
    onFront("nightly");
    onFront("nightly");
    expect(sent).toEqual([
      {
        name: "scriptFailed",
        id: "action:nightly",
        title: "Run nightly on shop/web: failed",
        body: "Exit code 1",
      },
    ]);
  });

  it("is not told to whoever started it, nor when it ends well", () => {
    onFront("by-hand", { origin: "session", actorEmail: "ada@example.com" });
    onFront("by-a-key", { origin: "api_key", actorEmail: "ada@example.com" });
    onFront("fine", { status: "succeeded", error: null });
    expect(sent).toEqual([]);
  });

  it("is not told when the node only started again before its turn came", () => {
    onFront("waiting", { error: "The panel shut down before this action could start." });
    onFront("running", { error: "The panel restarted while this action was running." });
    expect(sent).toEqual([]);
  });

  it("leaves its scans to what the watch gathers there", () => {
    onFront("scan", { type: "service.scan" });
    settle();
    expect(sent).toEqual([]);
  });
});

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
    settle();
    expect(sent).toEqual([]);

    // openssl moves to a version that still has the flaw, zlib goes, libxml2 and sqlite come.
    images.set("shop", [A2, C, D, E]);
    await scan("shop");
    const gap = await diff("shop");
    expect(names(gap.new)).toEqual(["CVE-A openssl 3.0.5", "CVE-D libxml2 2.9.14", "CVE-E sqlite 3.40.0"]);
    expect(names(gap.fixed)).toEqual(["CVE-A openssl 3.0.1", "CVE-B zlib 1.2.11"]);
    expect(gap.unchanged).toBe(1);
    expect(gap.to).toMatchObject({ new: 3, fixed: 2, unchanged: 1, total: 4 });
    expect(sent).toEqual([]);
    settle();
    expect(sent.map((event) => event.name)).toEqual(["vulnerabilityNew", "vulnerabilityFixed"]);
    // Medium is below the watch's default severity, and openssl's flaw is neither new nor gone.
    expect(sent[0]).toMatchObject({
      title: "1 new vulnerability in shop/web",
      body: [
        "1 new vulnerability in shop/web: 1 high. A fix exists.",
        "high CVE-D: libxml2 2.9.14, fixed in 2.9.14-fix",
        "  in shop/web",
      ].join("\n"),
    });
    expect(sent[1]?.body).toBe(
      "1 vulnerability no longer found in shop/web:\ncritical CVE-B: zlib 1.2.11, in shop/web",
    );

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
    settle();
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
    settle();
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

  it("tells of an accepted flaw once the package has a version that nobody accepted", async () => {
    await deployedProject("shop", [A]);
    await scan("shop");
    const accepted = await api(`/projects/shop/services/web/vulnerabilities/exceptions`, "POST", {
      advisory: A.id,
      kind: "accepted_risk",
      reason: "Not used here",
      endsAt: new Date(context.deps.now() + 3 * DAY_MS).toISOString(),
    });
    expect(accepted.status).toBe(201);
    images.set("shop", [A2]);
    await scan("shop");
    settle();
    expect(sent.map(({ title }) => title)).toEqual(["1 new vulnerability in shop/web"]);
    expect(sent[0]?.body).toContain("CVE-A: openssl 3.0.5");
  });

  it("leaves out of its message what somebody accepted before it went out", async () => {
    await deployedProject("shop", [A]);
    await scan("shop");
    images.set("shop", [A, B, D]);
    await scan("shop");
    const accepted = await api(`/projects/shop/services/web/vulnerabilities/exceptions`, "POST", {
      advisory: B.id,
      kind: "accepted_risk",
      reason: "Not used here",
      endsAt: new Date(context.deps.now() + 3 * DAY_MS).toISOString(),
    });
    expect(accepted.status).toBe(201);
    settle();
    expect(sent.map(({ title }) => title)).toEqual(["1 new vulnerability in shop/web"]);
    expect(sent[0]?.body).toContain(D.id);
    expect(sent[0]?.body).not.toContain(B.id);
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

  it.each(["overlap", "manual end", "renewal", "same end", "fixed"])(
    "announces only the last exception ending on a key (%s)",
    async (scenario) => {
      await deployedProject("shop", [A]);
      await scan("shop");
      const path = "/projects/shop/services/web/vulnerabilities/exceptions";
      const accept = async (days: number) => {
        const created = await api<WatchExceptionList>(path, "POST", {
          advisory: A.id,
          kind: "accepted_risk",
          reason: "Not exposed",
          endsAt: new Date(context.deps.now() + days * DAY_MS).toISOString(),
        });
        expect(created.status).toBe(201);
        return created.body.items[0]?.id;
      };
      const first = await accept(3);
      if (scenario === "renewal") {
        context.advance(2 * DAY_MS);
        await signInAgain();
      }
      await accept(scenario === "same end" ? 3 : 7);
      if (scenario === "manual end") {
        expect((await api(`${path}/${first}`, "DELETE")).status).toBe(200);
      } else if (scenario === "fixed") {
        images.set("shop", []);
        await scan("shop");
      }
      sent.length = 0;
      const announce = () => {
        for (let pass = 0; pass < 2; pass++) {
          announceEndedExceptions(context.deps, new Date(context.deps.now()));
        }
        return sent.filter((event) => event.name === "vulnerabilityNew");
      };
      if (scenario !== "manual end") {
        context.advance(4 * DAY_MS);
        await signInAgain();
      }
      if (scenario !== "same end") {
        if (scenario !== "fixed") {
          expect((await projectWatch("shop")).open).toMatchObject({ total: 0, excepted: 1 });
        }
        expect(announce()).toHaveLength(0);
        context.advance(8 * DAY_MS);
        await signInAgain();
      }
      const expected = scenario === "fixed" ? 0 : 1;
      expect(announce()).toHaveLength(expected);
      expect((await projectWatch("shop")).open).toMatchObject({ total: expected, excepted: 0 });
      expect((await api<WatchExceptionList>("/security/exceptions?state=all")).body.items).toHaveLength(2);
    },
  );

  it.each(["still open", "new", "fixed"])(
    "preserves the sequence after a full retention gap (%s)",
    async (scenario) => {
      await deployedProject("shop", []);
      await scan("shop");
      await scan("shop");
      images.set("shop", [A]);
      await scan("shop");
      const target = { projectName: "shop", serviceName: "web" };
      const { db } = context.deps;
      expect(openFindings(db, target, "image")[0]?.firstSeq).toBe(3);
      context.advance(31 * DAY_MS);
      await signInAgain();
      pruneWatch(db, new Date(context.deps.now() - 30 * DAY_MS));
      settle();
      sent.length = 0;
      images.set("shop", scenario === "new" ? [A, B] : scenario === "fixed" ? [] : [A]);
      await scan("shop");
      settle();
      const gap = await diff("shop");
      if (scenario === "new") {
        expect(sent.map((e) => e.name)).toEqual(["vulnerabilityNew"]);
        expect(sent[0]?.body).toContain(B.id);
        expect(sent[0]?.body).not.toContain(A.id);
        expect(names(gap.new)).toEqual(["CVE-B zlib 1.2.11"]);
      } else if (scenario === "fixed") {
        expect(sent.map((e) => e.name)).toEqual(["vulnerabilityFixed"]);
        expect(names(gap.fixed)).toEqual(["CVE-A openssl 3.0.1"]);
      } else {
        expect(sent).toEqual([]);
        expect(gap.new).toEqual([]);
      }
      expect(gap.unchanged).toBe(scenario === "fixed" ? 0 : 1);
      expect(lastResult(db, target, "image")?.seq).toBe(4);
      expect(await history("shop")).toHaveLength(2);
    },
  );

  it("keeps independent baselines across sources, projects and a service move", async () => {
    await deployedProject("shop", []);
    await deployedProject("blog", [B]);
    await scan("shop");
    await scan("shop");
    await scan("blog");
    const target = { projectName: "shop", serviceName: "web" };
    const { db } = context.deps;
    recordObservation(context.deps, {
      target,
      source: "dependencies",
      actionId: null,
      imageId: null,
      databaseUpdatedAt: null,
      found: [],
      partial: false,
      at: new Date(context.deps.now()),
    });
    const stop = await api<ActionEntry>("/projects/shop/services/web/stop", "POST");
    expect((await waitForAction(stop.body.id)).status).toBe("succeeded");
    const moved = { projectName: "blog", serviceName: "site" };
    expect(
      (await api("/projects/shop/services/web/rename", "POST", { projectName: "blog", name: "site" })).status,
    ).toBe(200);
    expect(lastResult(db, moved, "image")?.seq).toBe(2);
    expect(lastResult(db, moved, "dependencies")?.seq).toBe(1);
    expect(lastResult(db, target, "image")).toBeUndefined();
    context.advance(401 * DAY_MS);
    pruneWatch(db, new Date(context.deps.now() - 400 * DAY_MS));
    expect(lastResult(db, moved, "image")?.seq).toBe(2);
    expect(lastResult(db, moved, "dependencies")?.seq).toBe(1);
    expect(lastResult(db, { ...target, projectName: "blog" }, "image")?.seq).toBe(1);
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

  it("releases the schedule when a survey is cancelled behind another project", async () => {
    await deployedProject("shop", [A]);
    await deployedProject("blog", [B]);
    await deployedProject("portal", []);
    await advanceTo(1, 10);
    held.set("shop", () => undefined);
    const first = await api<StartedWatchSurvey>("/projects/shop/security/surveys", "POST");
    await until(() => scansOf("shop").length === 1);
    const next = await api<StartedWatchSurvey>("/projects/blog/security/surveys", "POST");
    const { action, survey } = next.body;
    try {
      expect((await waitForActionStatus(action.id)).status).toBe("running");
      await api(`/actions/${action.id}/cancel`, "POST");
      expect((await waitForAction(action.id)).status).toBe("cancelled");
      expect(scansOf("blog")).toHaveLength(0);
      expect(findSurveyById(context.deps.db, survey.id)).toMatchObject({
        status: "cancelled",
        finishedAt: expect.any(Date),
        reason: "Cancelled.",
      });
    } finally {
      held.get("shop")?.();
    }
    expect((await waitForAction(first.body.action.id)).status).toBe("succeeded");
    expect(runningSurveys(context.deps.db)).toEqual([]);
    await startScheduler().tick();
    const [scheduled] = runningSurveys(context.deps.db);
    expect(scheduled?.projectName).toBe("portal");
    expect((await waitForAction(scheduled?.actionId ?? "")).status).toBe("succeeded");
    expect(scansOf("portal")).toHaveLength(1);
  });

  it("settles a survey cancelled in the engine queue before its run starts", async () => {
    await deployedProject("shop", [A]);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    for (let i = 0; i < MAX_GLOBAL_CONCURRENCY; i++) {
      context.deps.actions.enqueue({ type: "test.hold", title: "Hold a slot", run: () => gate });
    }
    try {
      const { action, survey } = (await api<StartedWatchSurvey>("/projects/shop/security/surveys", "POST"))
        .body;
      expect((await waitForActionStatus(action.id)).status).toBe("queued");
      await api(`/actions/${action.id}/cancel`, "POST");
      expect((await waitForAction(action.id)).status).toBe("cancelled");
      expect(findSurveyById(context.deps.db, survey.id)?.status).toBe("cancelled");
      expect(runningSurveys(context.deps.db)).toEqual([]);
      expect(scansOf("shop")).toHaveLength(0);
    } finally {
      release();
    }
  });

  it("recovers both a running and a waiting survey after shutdown", async () => {
    await deployedProject("shop", [A]);
    await deployedProject("blog", [B]);
    noteCapacityReading(context.deps, {
      at: context.deps.now(),
      memoryPercent: 93,
      cpuPercent: 10,
      diskPercent: 40,
    });
    const first = await api<StartedWatchSurvey>("/projects/shop/security/surveys", "POST");
    await until(() => !!findSurveyById(context.deps.db, first.body.survey.id)?.reason);
    const next = await api<StartedWatchSurvey>("/projects/blog/security/surveys", "POST");
    expect((await waitForActionStatus(next.body.action.id)).status).toBe("running");
    await context.runtime.close();
    const restarted = await context.restart();
    expect(runningSurveys(restarted.deps.db)).toEqual([]);
    for (const { body } of [first, next]) {
      expect(findSurveyById(restarted.deps.db, body.survey.id)).toMatchObject({
        status: "failed",
        reason: "The panel stopped during the survey.",
      });
    }
  });

  it("does not repeat a failed manual survey inside the same window", async () => {
    await advanceTo(1, 5);
    await deployedProject("shop", [A]);
    failing.add("shop");
    const manual = await api<StartedWatchSurvey>("/projects/shop/security/surveys", "POST");
    expect((await waitForAction(manual.body.action.id)).status).toBe("failed");
    await advanceTo(1, 30);
    const scheduler = startScheduler();
    await scheduler.tick();
    expect(runningSurveys(context.deps.db)).toEqual([]);
    expect(latestSurveys(context.deps.db).get("shop")?.id).toBe(manual.body.survey.id);
    settle();
    expect(sent.filter((event) => event.name === "scanFailed")).toEqual([]);
  });

  it("say what failed, and alert only on what nobody watched", async () => {
    // A manual run inside today's window would already count as the scheduled pass.
    await advanceTo(0, 30);
    await deployedProject("shop", [A]);
    failing.add("shop");
    const manual = await api<StartedWatchSurvey>("/projects/shop/security/surveys", "POST");
    expect((await waitForAction(manual.body.action.id)).status).toBe("failed");
    const survey = (await api<WatchSurvey>(`/projects/shop/security/surveys/${manual.body.survey.id}`)).body;
    expect(survey.status).toBe("failed");
    expect(survey.targets[0]).toMatchObject({ status: "failed" });
    // A person started it: the failure shows where they started it.
    settle();
    expect(sent.filter((event) => event.name === "scanFailed")).toEqual([]);

    // The same, started by the schedule.
    await advanceTo(1, 30);
    const scheduler = startScheduler();
    await scheduler.tick();
    const [running] = runningSurveys(context.deps.db);
    expect(running?.trigger).toBe("schedule");
    await waitForAction(running?.actionId ?? "");
    settle();
    expect(sent.filter((event) => event.name === "scanFailed")).toEqual([
      expect.objectContaining({
        title: "1 image scan failed",
        body: expect.stringMatching(/^1 image scan failed:\nshop\/web: .+/),
      }),
    ]);
  });
});

async function waitForActionStatus(id: string) {
  return (await api<ActionEntry>(`/actions/${id}`)).body;
}

describe("memory between targets", () => {
  function memory(memoryPercent: number | null) {
    noteCapacityReading(context.deps, {
      at: context.deps.now(),
      memoryPercent,
      cpuPercent: 10,
      diskPercent: 40,
    });
  }

  it("checks a direct scan at the configured threshold, ignoring missing and stale readings", async () => {
    await deployedProject("shop", [A]);
    memory(79);
    expect((await scan("shop")).status).toBe("succeeded");
    for (const percent of [80, 81, 95]) {
      memory(percent);
      expect(await scan("shop")).toMatchObject({
        status: "failed",
        error: expect.stringContaining(`${percent}%`),
      });
    }
    expect(scansOf("shop")).toHaveLength(1);
    saveCapacityGate(context.deps, { ...readCapacityGate(context.deps), memoryPercent: 70 }, undefined);
    memory(70);
    expect((await scan("shop")).status).toBe("failed");
    context.advance(READING_FRESH_MS + 1);
    expect((await scan("shop")).status).toBe("succeeded");
    memory(null);
    expect((await scan("shop")).status).toBe("succeeded");
  });

  it("rechecks memory after waiting for the scanner", async () => {
    await deployedProject("shop", [A]);
    await deployedProject("blog", [B]);
    held.set("shop", () => undefined);
    const first = scan("shop");
    await until(() => scansOf("shop").length === 1);
    const next = await api<ActionEntry>("/projects/blog/services/web/vulnerabilities", "POST");
    await vi.waitFor(async () => {
      const detail = await api<{ log: string }>(`/actions/${next.body.id}`);
      expect(detail.body.log).toContain("Waiting for another scan");
    });
    memory(93);
    held.get("shop")?.();
    expect((await first).status).toBe("succeeded");
    expect((await waitForAction(next.body.id)).status).toBe("failed");
    expect(scansOf("blog")).toHaveLength(0);
  });

  it.each(["manual", "schedule", "catch_up", "cancel", "timeout"] as const)(
    "holds the next target without restarting the first (%s)",
    async (mode) => {
      await deployedProject("shop", [A]);
      await deployImage("shop", "worker");
      await deployImage("shop", "www");
      await advanceTo(4, 59);
      memory(65);
      held.set("shop", () => undefined);
      const trigger = mode === "cancel" || mode === "timeout" ? "manual" : mode;
      const { survey, action } = enqueueSurvey(context.deps, "shop", trigger);
      const row = () => findSurveyById(context.deps.db, survey.id);
      await until(() => scansOf("shop").length === 1);
      const high = mode === "manual" ? 80 : 93;
      memory(high);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        held.get("shop")?.();
        held.delete("shop");
        await until(() => !!row()?.reason || scansOf("shop").length > 1 || row()?.status !== "running");
        expect(row()?.reason).toContain(`${high}%`);
        expect(scansOf("shop")).toHaveLength(1);
        expect(row()?.targets[0]).toMatchObject({ serviceName: "web", status: "done" });
        if (mode === "cancel") {
          context.deps.actions.cancel(action.id);
        } else {
          context.advance(mode === "timeout" ? ROOM_WAIT_MS : 60_000);
          memory(mode === "timeout" ? 93 : 70);
          await vi.advanceTimersByTimeAsync(30_000);
        }
      } finally {
        vi.useRealTimers();
      }
      const finished = await waitForAction(action.id);
      expect(row()?.counts.high).toBe(mode === "cancel" || mode === "timeout" ? 1 : 3);
      if (mode === "cancel" || mode === "timeout") {
        const status = mode === "cancel" ? "cancelled" : "failed";
        expect(finished.status).toBe(status);
        expect(row()?.status).toBe(status);
        expect(scansOf("shop")).toHaveLength(1);
        if (mode === "timeout") {
          expect(row()?.reason).toContain("30 minutes");
          expect(row()?.targets.map((t) => t.status)).toEqual(["done", "skipped", "skipped"]);
        }
      } else {
        expect(finished.status).toBe("succeeded");
        expect(row()?.reason).toBeNull();
        expect(row()?.targets.map((t) => t.serviceName)).toEqual(["web", "worker", "www"]);
        expect(scansOf("shop")).toHaveLength(3);
      }
    },
  );
});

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
    expect(latestSurveys(context.deps.db).get("shop")).toMatchObject({ status: "missed" });
    expect(sent).toEqual([]);
    await advanceTo(5, 11);
    await scheduler.tick();
    await scheduler.tick();
    expect(sent.map(({ name, title }) => [name, title])).toEqual([["scheduleMissed", "shop not surveyed"]]);
    expect(sent[0]?.body).toContain("95%");
  });

  it.each([
    { what: "what held it back", memoryPercent: 95, reason: "95%" },
    { what: "that the panel was away", memoryPercent: 45, reason: "not running for the whole window" },
  ])(
    "says $what, when the panel came back in the middle of the window",
    async ({ memoryPercent, reason }) => {
      await deployedProject("shop", [A]);
      await advanceTo(0, 30);
      // The watch has been there since before the window.
      await startScheduler().tick();
      await advanceTo(4, 59);
      const scheduler = startScheduler();
      noteCapacityReading(context.deps, {
        at: context.deps.now(),
        memoryPercent,
        cpuPercent: 10,
        diskPercent: 40,
      });
      if (memoryPercent > 80) {
        await scheduler.tick();
      }

      await advanceTo(5, 1);
      await scheduler.tick();
      expect(latestSurveys(context.deps.db).get("shop")).toMatchObject({ status: "missed" });
      expect(latestSurveys(context.deps.db).get("shop")?.reason).toContain(reason);
    },
  );

  /** A night when every project gets the same new flaw. */
  async function night(projects: readonly string[]): Promise<WatchScheduler> {
    for (const name of projects) {
      await deployedProject(name, [A]);
      await scan(name);
      images.set(name, [A, B]);
    }
    await advanceTo(0, 30);
    const scheduler = startScheduler();
    await scheduler.tick();
    await advanceTo(1, 5);
    return scheduler;
  }

  /** One look, and the survey it starts, to its end. */
  async function lookAndSurvey(scheduler: WatchScheduler): Promise<void> {
    await scheduler.tick();
    const [running] = runningSurveys(context.deps.db);
    if (running !== undefined) {
      await waitForAction(running.actionId ?? "");
    }
  }

  it("makes one message of a whole night, once the last survey is over", async () => {
    const scheduler = await night(["shop", "blog", "docs"]);
    for (let round = 0; round < 3; round += 1) {
      await lookAndSurvey(scheduler);
      // Each one takes long enough for the one before to have settled.
      context.advance(SETTLE_MS - 1000);
    }
    expect(latestSurveys(context.deps.db).size).toBe(3);
    await scheduler.tick();
    expect(sent).toEqual([]);

    context.advance(1000);
    await scheduler.tick();
    await scheduler.tick();
    expect(sent.map(({ title }) => title)).toEqual(["1 new vulnerability"]);
    expect(sent[0]?.body).toBe(
      [
        "1 new vulnerability, in 3 services of 3 projects: 1 critical. A fix exists.",
        "critical CVE-B: zlib 1.2.11, fixed in 1.2.11-fix",
        "  in blog/web, docs/web, shop/web",
      ].join("\n"),
    );
  });

  it("waits for those whose turn may still come, then says it all, with those that never had one", async () => {
    const scheduler = await night(["shop", "blog", "docs"]);
    await lookAndSurvey(scheduler);
    const [done] = [...latestSurveys(context.deps.db).keys()];
    const busy = (memoryPercent: number) =>
      noteCapacityReading(context.deps, {
        at: context.deps.now(),
        memoryPercent,
        cpuPercent: 10,
        diskPercent: 40,
      });
    for (const [minutes, memoryPercent] of [
      [10, 91],
      [40, 95],
    ] as const) {
      context.advance(minutes * 60_000);
      busy(memoryPercent);
      await scheduler.tick();
      expect(scheduler.heldBack).toContain(`${memoryPercent}%`);
    }
    expect(sent).toEqual([]);

    await advanceTo(5, 1);
    await scheduler.tick();
    expect(sent).toEqual([]);
    await advanceTo(5, 11);
    await scheduler.tick();
    const others = ["blog", "docs", "shop"].filter((name) => name !== done);
    expect(sent.map(({ title }) => title)).toEqual([
      `1 new vulnerability in ${done}/web`,
      "2 projects not surveyed",
    ]);
    expect(new Set(sent.map(({ id }) => id)).size).toBe(1);
    expect(sent[1]?.body).toMatch(
      new RegExp(`^2 projects were not surveyed on .+95%.*\\n  ${others.join(", ")}\\nIf it goes on, `),
    );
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
