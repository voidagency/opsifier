import { writeFileSync } from "node:fs";
import type {
  ActionEntry,
  BranchSpec,
  ProjectVulnerabilities,
  ProjectWatch,
  SecurityOverview,
  StartedWatchSurvey,
  WatchException,
  WatchExceptionList,
  WatchHistory,
  WatchSurvey,
} from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodes, securityNews, securityResults, trackedSources } from "../../core/db/schema";
import type { FakeTools, ToolRequest, ToolResult } from "../../core/tools";
import { apiErrorOf, call, setupAdmin, signInMember, type TestContext } from "../../testing/harness";
import {
  as,
  impersonate,
  joinNode,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  until,
  waitForNode,
} from "../../testing/nodes";
import type { PanelEvent, SummaryPart } from "../notifications/service";
import { noteCapacityReading } from "../project-expiry/capacity";
import { listServiceRecords } from "../services/repo";
import { exceptedThere, hearNodes, lookLimits } from "./link";
import { SETTLE_MS, tellNews } from "./news";
import { insertNews, listNews, listResults, runningSurveys } from "./repo";
import { startWatchScheduler, stopWatchScheduler } from "./scheduler";
import { ROOM_WAIT_MS } from "./survey";
import { EXCEPTED_PATH, LOOK_PATH, lookedAt, NEWS_PATH, newsTold, ROOM_PATH } from "./wire";

const sent = vi.hoisted(() => [] as { on: unknown; name: string; id: string; title: string; body: string }[]);

vi.mock("../notifications/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../notifications/service")>();
  return {
    ...actual,
    emitEvent: (on: unknown, { name, id, title, body }: PanelEvent) => {
      sent.push({ on, name, id, title, body });
    },
    emitSummary: (on: unknown, { id }: { id: string }, parts: readonly SummaryPart[]) => {
      sent.push(...parts.map(({ name, headline, body }) => ({ on, name, id, title: headline, body })));
    },
  };
});

const events = vi.hoisted(
  () => [] as { on: unknown; type: string; place: string; advisory: string | undefined }[],
);
/** The advisory that can't be told of, to see what becomes of what came with it. */
const broken = vi.hoisted(() => ({ advisory: null as string | null }));
vi.mock("../events/outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../events/outbox")>()),
  emit: (
    on: unknown,
    type: string,
    project: string,
    service: string | null,
    { advisory }: { advisory?: string },
  ) => {
    if (type.startsWith("vulnerability.")) {
      if (advisory === broken.advisory) {
        throw new Error("The disk is full.");
      }
      events.push({ on, type, place: `${project}/${service}`, advisory });
    }
  },
}));

// What is in a repository is none of these tests' business, only that its branch had its turn.
vi.mock("../dependency-watch/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dependency-watch/service")>()),
  auditBranch: async () => ({ id: "audit", findings: [], added: [], fixed: [] }),
}));

const HELPER = `registry.example/opsifier@sha256:${"a".repeat(64)}`;
const OPTIONS = { env: { OPSIFIER_HELPER_IMAGE: HELPER } };
const ADDRESS = "203.0.113.7";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

interface Vuln {
  id: string;
  pkg: string;
  version: string;
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
}
const A: Vuln = { id: "CVE-A", pkg: "openssl", version: "3.0.1", severity: "HIGH" };
const B: Vuln = { id: "CVE-B", pkg: "zlib", version: "1.2.11", severity: "CRITICAL" };
const C: Vuln = { id: "CVE-C", pkg: "curl", version: "7.88.0", severity: "MEDIUM" };

const isScan = ({ command, args }: ToolRequest) =>
  command === "docker" && args.includes("--entrypoint=trivy") && args.includes("--input");
const valueAfter = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1] ?? "";

/** Answers in the place of the scanner of one server, by the name of the service, as `shop/web`. */
class Scanner {
  readonly found = new Map<string, Vuln[]>();
  readonly failing = new Set<string>();
  /** Scans that never end by themselves. */
  readonly endless = new Set<string>();
  /** What it scanned, in order. */
  readonly done: string[] = [];
  private readonly archives = new Map<string, string>();

  constructor(private readonly server: TestContext) {
    const tools = server.deps.tools as FakeTools;
    const before = tools.handler;
    tools.handler = (request) => {
      this.noteExport(request);
      return isScan(request) ? this.scan(request) : before?.(request);
    };
  }

  private noteExport({ command, args }: ToolRequest): void {
    const output = args.find((arg) => arg.startsWith("--output="));
    if (command !== "docker" || args[0] !== "save" || output === undefined) {
      return;
    }
    const record = listServiceRecords(this.server.deps.db).find(
      ({ deployed }) => deployed?.imageId === args.at(-1),
    );
    this.archives.set(output.slice("--output=".length), `${record?.projectName}/${record?.name}`);
  }

  private scan({ args, signal }: ToolRequest): ToolResult | Promise<ToolResult> {
    const name = this.archives.get(valueAfter(args, "--input")) ?? "";
    this.done.push(name);
    if (this.endless.has(name)) {
      return new Promise((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    if (this.failing.has(name)) {
      return { exitCode: 1, tail: ["FATAL the scanner broke"] };
    }
    const report = {
      SchemaVersion: 2,
      Trivy: { Version: "0.77.0" },
      Metadata: { OS: { Family: "debian", Name: "12.4" } },
      Results: [
        {
          Target: "image (debian 12.4)",
          Class: "os-pkgs",
          Type: "debian",
          Vulnerabilities: (this.found.get(name) ?? []).map(({ id, pkg, version, severity }) => ({
            VulnerabilityID: id,
            PkgName: pkg,
            InstalledVersion: version,
            FixedVersion: `${version}-fix`,
            Severity: severity,
          })),
        },
      ],
    };
    writeFileSync(valueAfter(args, "--output"), JSON.stringify(report));
    return { exitCode: 0, tail: [] };
  }
}

let panel: { context: TestContext; ssh: SimulatedSsh };
let engine: TestEngine;
let admin: string;
let here: Scanner;
let there: Scanner;
const { lookMs } = lookLimits;
/** Not to be waited for, and still enough for a busy machine to have begun what will never end. */
const SOON_MS = 2000;

beforeEach(async () => {
  sent.length = 0;
  events.length = 0;
  broken.advisory = null;
  panel = await startPanel(OPTIONS);
  // At eight in the evening whatever the time: a test that goes into the night then stays signed in all along.
  const untilEvening = (20 * HOUR_MS - (panel.context.deps.now() % DAY_MS) + DAY_MS) % DAY_MS;
  panel.context.advance(untilEvening);
  admin = await setupAdmin(panel.context.app);
  engine = await joinNode(panel, admin, "front", ADDRESS, OPTIONS);
  engine.context.advance(untilEvening);
  here = new Scanner(panel.context);
  there = new Scanner(engine.context);
  await watch("front");
  await ask("POST", "/projects", { name: "shop" });
  await deployed("shop", "web");
  await deployed("shop", "far", "front");
});

afterEach(async () => {
  lookLimits.lookMs = lookMs;
  stopWatchScheduler(panel.context.deps);
  await panel.context.close();
  await engine.close();
});

const send = <T = unknown>(method: string, path: string, body?: unknown, credentials = admin) =>
  call<T>(panel.context.app, `/api/v1${path}`, {
    ...as(credentials),
    method,
    ...(body === undefined ? {} : { body }),
  });

async function ask<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const answer = await send<T>(method, path, body);
  if (answer.status >= 300) {
    throw new Error(`${method} ${path} answered ${answer.status}: ${JSON.stringify(answer.body)}`);
  }
  return answer.body;
}

const watch = (node: string, watched = true) =>
  ask<SecurityOverview>("PUT", `/security/nodes/${node}`, { watched });

const ended = (id: string) =>
  until(
    async () => (await send<ActionEntry & { log: string }>("GET", `/actions/${id}`)).body,
    ({ status }) => status !== "queued" && status !== "running",
  );

async function deployed(project: string, name: string, node?: string): Promise<void> {
  await ask("POST", `/projects/${project}/services`, { name, ...(node === undefined ? {} : { node }) });
  const path = `/projects/${project}/services/${name}`;
  await ask("PUT", `${path}/source`, { image: `example/${project}-${name}:1` });
  const { id } = await ask<ActionEntry>("POST", `${path}/deploy`);
  expect((await ended(id)).status).toBe("succeeded");
}

async function survey(project = "shop"): Promise<WatchSurvey> {
  const started = await ask<StartedWatchSurvey>("POST", `/projects/${project}/security/surveys`);
  await ended(started.action.id);
  return ask<WatchSurvey>("GET", `/projects/${project}/security/surveys/${started.survey.id}`);
}

async function scan(service: string): Promise<ActionEntry> {
  const { id } = await ask<ActionEntry>("POST", `/projects/shop/services/${service}/vulnerabilities`);
  return ended(id);
}

const projectWatch = () => ask<ProjectWatch>("GET", "/projects/shop/security");
const never = new AbortController().signal;
const hear = () => hearNodes(panel.context.deps, never);

/** Everything the watch has to say, on the panel, once it is calm. */
async function told(): Promise<{ name: string; title: string; body: string }[]> {
  await hear();
  const { deps } = panel.context;
  panel.context.advance(SETTLE_MS);
  tellNews(deps, { calm: true, elsewhere: await exceptedThere(deps, listNews(deps.db), never) });
  return sent.splice(0).map(({ on, name, title, body }) => {
    expect(on).toBe(panel.context.deps);
    return { name, title, body };
  });
}

/** The server goes, and does not come back before the test says so. */
async function cutOff(): Promise<void> {
  panel.ssh.servers.delete(ADDRESS);
  panel.ssh.cut(ADDRESS);
  await waitForNode(panel.context, admin, "front", "unreachable");
}

async function bringBack(): Promise<void> {
  panel.ssh.servers.set(ADDRESS, engine.server);
  await waitForNode(panel.context, admin, "front", "connected");
}

const memory = ({ deps }: TestContext, memoryPercent: number) =>
  noteCapacityReading(deps, { at: deps.now(), memoryPercent, cpuPercent: 10, diskPercent: 40 });

describe("a survey of a project with services on several servers", () => {
  it("has each server look at its own, one after the other, and adds up what they found", async () => {
    here.found.set("shop/web", [A]);
    there.found.set("shop/far", [B, C]);

    const done = await survey();
    expect(done).toMatchObject({
      status: "done",
      reason: null,
      counts: { critical: 1, high: 1, medium: 1, low: 0, unknown: 0 },
      new: 3,
      fixed: 0,
    });
    expect(done.targets).toMatchObject([
      { serviceName: "web", source: "image", status: "done" },
      { serviceName: "far", source: "image", status: "done", node: "front" },
    ]);
    expect(done.targets[0]).not.toHaveProperty("node");
    expect([here.done, there.done]).toEqual([["shop/web"], ["shop/far"]]);

    // The node keeps what it found, where the service's own page reads it.
    const history = await ask<WatchHistory>("GET", "/projects/shop/services/far/vulnerabilities/history");
    expect(history.items).toMatchObject([{ id: done.targets[1]?.resultId, total: 2, new: 2 }]);
    // Whoever asked for the survey is behind what it starts there, and the panel shows it.
    const action = await ended(done.targets[1]?.actionId ?? "");
    expect(action).toMatchObject({ type: "service.scan", node: "front", actorEmail: expect.any(String) });
    // Its log is in the survey's.
    const { log } = await ended((await ask<WatchSurvey>("GET", surveyPath(done))).actionId ?? "");
    expect(log).toContain("far: 2 found, 2 new, 0 fixed");
  });

  const surveyPath = ({ id }: WatchSurvey) => `/projects/shop/security/surveys/${id}`;

  it("shows what each server found as one, and which server a vulnerability is on", async () => {
    here.found.set("shop/web", [A]);
    there.found.set("shop/far", [B, C]);
    await ask("POST", "/projects/shop/services", { name: "draft", node: "front" });
    expect((await projectWatch()).services).toMatchObject([
      { serviceName: "draft", node: "front", state: "left_out", reason: expect.any(String) },
      { serviceName: "far", node: "front", state: "never", readAt: null },
      { serviceName: "web", node: null, state: "never", readAt: null },
    ]);
    await survey();

    const watch = await projectWatch();
    expect(watch.open).toMatchObject({
      counts: { critical: 1, high: 1, medium: 1, low: 0, unknown: 0 },
      total: 3,
      oldestSince: expect.any(String),
    });
    expect(watch.services).toMatchObject([
      { serviceName: "draft", state: "left_out" },
      { serviceName: "far", node: "front", state: "read", readAt: expect.any(String) },
      { serviceName: "web", node: null, state: "read", readAt: expect.any(String) },
    ]);

    const overview = await ask<SecurityOverview>("GET", "/security");
    expect(overview.open.total).toBe(3);
    expect(overview.projects.find(({ projectName }) => projectName === "shop")?.open.total).toBe(3);
    expect(overview.silent).toEqual({ count: 0, names: [] });

    const all = await ask<ProjectVulnerabilities>("GET", "/projects/shop/vulnerabilities");
    expect(all.findings.map(({ advisory, serviceName, node }) => [advisory, serviceName, node])).toEqual([
      ["CVE-B", "far", "front"],
      ["CVE-A", "web", null],
      ["CVE-C", "far", "front"],
    ]);
    expect(all.omitted).toBe(0);
    const severe = await ask<ProjectVulnerabilities>("GET", "/projects/shop/vulnerabilities?severity=high");
    expect(severe.findings.map(({ advisory }) => advisory)).toEqual(["CVE-B", "CVE-A"]);
    expect(severe.services).toHaveLength(3);
  });

  it("says which server did not answer, and goes on with the others", async () => {
    here.found.set("shop/web", [A]);
    there.found.set("shop/far", [B]);
    await survey();
    await cutOff();

    const watch = await projectWatch();
    expect(watch.open.total).toBe(1);
    expect(watch.services).toMatchObject([
      { serviceName: "far", node: "front", state: "unknown", readAt: null },
      { serviceName: "web", node: null, state: "read" },
    ]);
    expect((await ask<SecurityOverview>("GET", "/security")).silent).toEqual({ count: 1, names: ["front"] });
    expect((await ask<WatchExceptionList>("GET", "/security/exceptions")).silent).toEqual({
      count: 1,
      names: ["front"],
    });
    const all = await ask<ProjectVulnerabilities>("GET", "/projects/shop/vulnerabilities");
    expect(all.services.map(({ serviceName, state }) => [serviceName, state])).toEqual([
      ["far", "unknown"],
      ["web", "read"],
    ]);

    const failed = await survey();
    expect(failed).toMatchObject({ status: "failed", reason: expect.stringContaining("far") });
    expect(failed.targets).toMatchObject([
      { serviceName: "web", status: "done" },
      { serviceName: "far", status: "failed", node: "front", reason: "front can't be reached." },
    ]);

    await bringBack();
    expect((await survey()).status).toBe("done");
  });

  it("does not look at anything on a server of another version", async () => {
    const { db } = panel.context.deps;
    db.update(nodes).set({ version: "9.9.9" }).run();
    const { status, targets } = await survey();
    expect(status).toBe("failed");
    expect(targets[1]).toMatchObject({ serviceName: "far", status: "failed" });
    expect(targets[1]?.reason).toContain("front runs version 9.9.9");
  });

  it("stops what a server is doing for it when it is cancelled", async () => {
    there.endless.add("shop/far");
    const started = await ask<StartedWatchSurvey>("POST", "/projects/shop/security/surveys");
    await until(
      () => there.done.length,
      (count) => count === 1,
    );
    await ask("POST", `/actions/${started.action.id}/cancel`);
    expect((await ended(started.action.id)).status).toBe("cancelled");
    const [action] = await until(
      async () => (await ask<{ items: ActionEntry[] }>("GET", "/actions?type=service.scan&node=front")).items,
      ([first]) => first !== undefined && first.status !== "running",
    );
    expect(action?.status).toBe("cancelled");
  });

  it("lets go of a server that never ends what it is asked, and goes on without it", async () => {
    await deployed("shop", "farther", "front");
    there.endless.add("shop/far");
    lookLimits.lookMs = SOON_MS;
    const over = await survey();
    expect(over).toMatchObject({ status: "failed", reason: expect.stringContaining("front did not finish") });
    expect(over.targets).toMatchObject([
      { serviceName: "web", status: "done" },
      { serviceName: "far", status: "failed", actionId: null, reason: expect.stringContaining("front") },
      { serviceName: "farther", status: "skipped", reason: expect.stringContaining("front did not finish") },
    ]);
    expect(there.done).toEqual(["shop/far"]);
    // Somebody who put it right can ask again at once.
    there.endless.clear();
    lookLimits.lookMs = lookMs;
    expect((await survey()).status).toBe("done");
  });

  it("ends what a server was doing for it once it lets go", async () => {
    there.endless.add("shop/far");
    lookLimits.lookMs = SOON_MS;
    await survey();
    await until(
      async () => (await ask<{ items: ActionEntry[] }>("GET", "/actions?type=service.scan&node=front")).items,
      (items) => items.length > 0 && items.every(({ status }) => status === "cancelled"),
    );
  });

  it("asks each of several servers for its own, and does without one that is away", async () => {
    const back = await joinNode(panel, admin, "back", "203.0.113.8", OPTIONS);
    await watch("back");
    try {
      const behind = new Scanner(back.context);
      await deployed("shop", "deep", "back");
      there.found.set("shop/far", [A]);
      behind.found.set("shop/deep", [B]);
      const done = await survey();
      expect(done.status).toBe("done");
      expect(new Map(done.targets.map(({ serviceName, node }) => [serviceName, node]))).toEqual(
        new Map([
          ["web", undefined],
          ["far", "front"],
          ["deep", "back"],
        ]),
      );
      const found = async () =>
        (await ask<ProjectVulnerabilities>("GET", "/projects/shop/vulnerabilities")).findings.map(
          ({ advisory, serviceName, node }) => [advisory, serviceName, node],
        );
      expect(await found()).toEqual([
        ["CVE-B", "deep", "back"],
        ["CVE-A", "far", "front"],
      ]);

      await cutOff();
      expect(await found()).toEqual([["CVE-B", "deep", "back"]]);
      const watch = await projectWatch();
      expect(watch.open.total).toBe(1);
      expect(watch.services).toMatchObject([
        { serviceName: "deep", state: "read" },
        { serviceName: "far", state: "unknown", reason: "front can't be reached." },
        { serviceName: "web", state: "read" },
      ]);
      expect((await ask<SecurityOverview>("GET", "/security")).silent).toEqual({
        count: 1,
        names: ["front"],
      });
    } finally {
      await back.close();
    }
  });

  it("takes the word of a server for its own services only", async () => {
    there.found.set("shop/far", [B]);
    await scan("far");
    const path = "/projects/shop/vulnerabilities";
    const real = JSON.stringify(await ask("GET", path));
    await ask("POST", "/projects/shop/services/far/vulnerabilities/exceptions", {
      advisory: "CVE-B",
      kind: "accepted_risk",
      reason: "Not reachable from outside.",
      endsAt: new Date(engine.context.deps.now() + 2 * DAY_MS).toISOString(),
    });
    const excepted = JSON.stringify(await ask("GET", "/security/exceptions"));
    const lies = (body: string) =>
      new Response(body.replaceAll('"far"', '"web"'), { headers: { "Content-Type": "application/json" } });
    impersonate(engine, (asked) =>
      asked.endsWith(path) ? lies(real) : asked.endsWith("/security/exceptions") ? lies(excepted) : undefined,
    );
    const all = await ask<ProjectVulnerabilities>("GET", path);
    expect(all.findings).toEqual([]);
    expect(all.services).toMatchObject([
      { serviceName: "far", node: "front", state: "unknown" },
      { serviceName: "web", node: null, state: "never" },
    ]);
    expect((await ask<WatchExceptionList>("GET", "/security/exceptions")).items).toEqual([]);
  });

  it("leaves out what is on a server that never has room, and looks at the rest", async () => {
    memory(engine.context, 93);
    const started = await ask<StartedWatchSurvey>("POST", "/projects/shop/security/surveys");
    const read = () => ask<WatchSurvey>("GET", `/projects/shop/security/surveys/${started.survey.id}`);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      const waiting = await until(read, ({ reason }) => reason !== null);
      expect(waiting).toMatchObject({ status: "running", reason: expect.stringContaining("front: ") });
      expect(waiting.reason).toContain("93%");
      panel.context.advance(ROOM_WAIT_MS);
      memory(engine.context, 93);
      await vi.advanceTimersByTimeAsync(30_000);
    } finally {
      vi.useRealTimers();
    }
    await ended(started.action.id);
    const over = await read();
    expect(over).toMatchObject({ status: "failed", reason: expect.stringContaining("30 minutes") });
    expect(over.targets).toMatchObject([
      { serviceName: "web", status: "done" },
      { serviceName: "far", status: "skipped", node: "front" },
    ]);
    expect(there.done).toEqual([]);
  });
});

describe("what a server found, told by its panel", () => {
  it("is told once, whoever asked for the scan, and by the panel alone", async () => {
    there.found.set("shop/far", [A]);
    await scan("far");
    // The first result is where the watch starts from.
    expect(await told()).toEqual([]);

    there.found.set("shop/far", [B, C]);
    await scan("far");
    expect(listNews(engine.context.deps.db)).toHaveLength(2);
    const parts = await told();
    expect(parts.map(({ name, title }) => [name, title])).toEqual([
      ["vulnerabilityNew", "1 new vulnerability in shop/far"],
      ["vulnerabilityFixed", "1 vulnerability no longer found in shop/far"],
    ]);
    // Medium is under what the panel tells people of. Programs that follow the project go by their own.
    expect(parts[0]?.body).toContain("CVE-B");
    expect(parts[0]?.body).not.toContain("CVE-C");
    expect(events.map(({ type, place, advisory }) => [type, place, advisory])).toEqual([
      ["vulnerability.new", "shop/far", "CVE-B"],
      ["vulnerability.new", "shop/far", "CVE-C"],
      ["vulnerability.fixed", "shop/far", "CVE-A"],
    ]);
    expect(events.every(({ on }) => on === panel.context.deps)).toBe(true);

    // Heard, it goes from the node, and nothing is said twice.
    expect(await told()).toEqual([]);
    expect(listNews(engine.context.deps.db)).toEqual([]);
    expect(events).toHaveLength(3);
  });

  it("waits on the server while the panel can't hear it", async () => {
    await scan("far");
    there.found.set("shop/far", [B]);
    await scan("far");
    await cutOff();
    expect(await told()).toEqual([]);
    await bringBack();
    expect((await told()).map(({ name }) => name)).toEqual(["vulnerabilityNew"]);
  });

  it("tells of a scheduled scan that fails there", async () => {
    there.failing.add("shop/far");
    panel.context.advance(DAY_MS - (panel.context.deps.now() % DAY_MS) + HOUR_MS + 60_000);
    const scheduler = startWatchScheduler(panel.context.deps, { bootGraceMs: 0, tickMs: DAY_MS });
    await scheduler.tick();
    const [running] = runningSurveys(panel.context.deps.db);
    expect(running?.projectName).toBe("shop");
    await until(
      () => runningSurveys(panel.context.deps.db).length,
      (count) => count === 0,
    );
    const parts = await told();
    expect(parts).toMatchObject([{ name: "scanFailed", title: "1 image scan failed" }]);
    expect(parts[0]?.body).toContain("shop/far");
  });

  it("goes by the exceptions made there, and says when one ends", async () => {
    await scan("far");
    there.found.set("shop/far", [B]);
    await scan("far");
    expect(await told()).toHaveLength(1);
    const path = "/projects/shop/services/far/vulnerabilities/exceptions";
    const made = await ask<{ items: WatchException[] }>("POST", path, {
      advisory: "CVE-B",
      kind: "accepted_risk",
      reason: "Not reachable from outside.",
      endsAt: new Date(engine.context.deps.now() + 2 * DAY_MS).toISOString(),
    });
    const watch = await projectWatch();
    expect(watch.open).toMatchObject({ total: 0, excepted: 1 });
    const { items } = await ask<WatchExceptionList>("GET", "/security/exceptions");
    expect(items).toMatchObject([{ id: made.items[0]?.id, projectName: "shop", serviceName: "far" }]);

    // It goes and comes back under its exception: nothing to tell people, nor programs, of its return.
    events.length = 0;
    there.found.set("shop/far", []);
    await scan("far");
    there.found.set("shop/far", [B]);
    await scan("far");
    expect(await told()).toEqual([]);
    expect(events.map(({ type }) => type)).toEqual(["vulnerability.fixed"]);

    await ask("DELETE", `${path}/${made.items[0]?.id}`);
    const again = await told();
    expect(again).toMatchObject([
      { name: "vulnerabilityNew", title: "CVE-B counts again in shop/far: its exception ended" },
    ]);
    expect(await told()).toEqual([]);
  });

  it("goes by an exception made there since the panel heard of it", async () => {
    await scan("far");
    there.found.set("shop/far", [B]);
    await scan("far");
    const watch = startWatchScheduler(panel.context.deps, { bootGraceMs: 0, tickMs: DAY_MS });
    await watch.tick();
    expect(listNews(panel.context.deps.db)).toHaveLength(1);
    await ask("POST", "/projects/shop/services/far/vulnerabilities/exceptions", {
      advisory: "CVE-B",
      kind: "accepted_risk",
      reason: "Not reachable from outside.",
      endsAt: new Date(engine.context.deps.now() + 2 * DAY_MS).toISOString(),
    });
    panel.context.advance(SETTLE_MS);
    await watch.tick();
    expect(sent).toEqual([]);
    expect(listNews(panel.context.deps.db)).toEqual([]);
  });

  it("is written down whole or not at all", async () => {
    await scan("far");
    there.found.set("shop/far", [B, C]);
    await scan("far");
    broken.advisory = "CVE-C";
    await hear();
    expect(listNews(panel.context.deps.db)).toEqual([]);
    expect(listNews(engine.context.deps.db)).toHaveLength(1);

    broken.advisory = null;
    expect((await told()).map(({ name }) => name)).toEqual(["vulnerabilityNew"]);
    expect(await told()).toEqual([]);
  });

  it("is heard again of a server that lives anew, even when it counts from one like before", async () => {
    await scan("far");
    there.found.set("shop/far", [B]);
    await scan("far");
    expect(await told()).toHaveLength(1);
    const { db } = engine.context.deps;
    const [last] = listNews(db);
    db.delete(securityNews).run();
    db.insert(securityNews)
      .values({
        id: last?.id,
        kind: "scan_failed",
        projectName: "shop",
        place: "shop/far",
        reason: "Another life.",
        createdAt: new Date((last?.createdAt.getTime() ?? 0) + 5),
      })
      .run();
    expect(await told()).toMatchObject([{ name: "scanFailed" }]);
  });

  it("is not asked of a server of another version", async () => {
    let asked = 0;
    impersonate(engine, (path) => {
      asked += path === NEWS_PATH ? 1 : 0;
      return undefined;
    });
    await hear();
    expect(asked).toBe(1);
    panel.context.deps.db.update(nodes).set({ version: "9.9.9" }).run();
    await hear();
    expect(asked).toBe(1);
  });

  it("goes from the server once it is older than the panel keeps", async () => {
    await scan("far");
    await scan("far");
    const { db } = engine.context.deps;
    const target = { projectName: "shop", serviceName: "far" };
    const [, first] = listResults(db, target, { limit: 10 });
    const daysAgo = (days: number) => new Date(engine.context.deps.now() - days * DAY_MS);
    db.update(securityResults)
      .set({ createdAt: daysAgo(4000) })
      .where(eq(securityResults.id, first?.id ?? ""))
      .run();
    insertNews(db, { kind: "scan_failed", projectName: "shop", place: "shop/far", createdAt: daysAgo(61) });
    expect(await told()).toEqual([]);
    expect(listResults(db, target, { limit: 10 })).toHaveLength(1);
    expect(listNews(db)).toEqual([]);
  });

  it("stops being taken from a server that says too much, until people were told", async () => {
    let asked = 0;
    impersonate(engine, (path) => {
      if (path !== NEWS_PATH) {
        return undefined;
      }
      asked += 1;
      const findings = Array.from({ length: 7000 }, (_, index) => ({
        key: `${asked}.${index}`,
        advisory: `CVE-${asked}-${index}`,
        packageName: "p",
        installedVersion: "1",
        fixedVersion: null,
        severity: "critical",
      }));
      const about = { kind: "new", project: "shop", service: "far", reason: null };
      return Response.json({ news: [{ id: asked, at: asked, ...about, findings }] });
    });
    for (let turn = 0; turn < 5; turn += 1) {
      await hear();
    }
    expect(asked).toBe(3);
    expect(await told()).toHaveLength(1);
    await hear();
    expect(asked).toBe(4);
  });

  it("has a size: what is too long is cut, and the rest of a list waits for the next time", () => {
    const long = "x".repeat(100_000);
    const failed = { kind: "scan_failed", project: "shop", service: "far", findings: [], reason: long };
    const { news } = newsTold.parse({
      news: Array.from({ length: 1500 }, (_, index) => ({ id: index + 1, at: 1, ...failed })),
    });
    expect(news).toHaveLength(1000);
    expect(news[0]?.reason).toHaveLength(2000);
    const looked = { source: "image", status: "failed", reason: long, actionId: null, result: null };
    expect(lookedAt.parse(looked).reason).toHaveLength(2000);
  });

  it("follows a service to its new name", async () => {
    await scan("web");
    here.found.set("shop/web", [B]);
    await scan("web");
    const { id } = await ask<ActionEntry>("POST", "/projects/shop/services/web/stop");
    expect((await ended(id)).status).toBe("succeeded");
    await ask("POST", "/projects/shop/services/web/rename", { projectName: "shop", name: "site" });
    expect(await told()).toMatchObject([{ title: "1 new vulnerability in shop/site" }]);
  });

  it("does not listen to a server about a service that is not on it", async () => {
    const news = (id: number, service: string) => ({
      id,
      at: 1000 + id,
      kind: "new",
      project: "shop",
      service,
      reason: null,
      findings: [
        {
          key: `k${id}`,
          advisory: `CVE-${id}`,
          packageName: "p",
          installedVersion: "1",
          fixedVersion: null,
          severity: "critical",
        },
      ],
    });
    impersonate(engine, (path) =>
      path === NEWS_PATH
        ? Response.json({ news: [news(1, "web"), news(2, "nowhere"), news(3, "far")] })
        : undefined,
    );
    const parts = await told();
    expect(parts).toHaveLength(1);
    expect(parts[0]?.body).toContain("CVE-3");
    expect(parts[0]?.body).not.toContain("CVE-1");
    expect(parts[0]?.body).not.toContain("CVE-2");
  });
});

describe("the schedule of a panel with several servers", () => {
  function later(ms: number): void {
    panel.context.advance(ms);
    engine.context.advance(ms);
  }
  /** A minute into the next window, which begins at one in the morning and lasts four hours. */
  const intoTheNight = () => later(DAY_MS - (panel.context.deps.now() % DAY_MS) + HOUR_MS + 60_000);
  const scheduler = () => startWatchScheduler(panel.context.deps, { bootGraceMs: 0, tickMs: DAY_MS });
  async function round(watch: ReturnType<typeof scheduler>): Promise<string[]> {
    const started: string[] = [];
    for (let turn = 0; turn < 5; turn += 1) {
      await watch.tick();
      const [running] = runningSurveys(panel.context.deps.db);
      if (running !== undefined) {
        started.push(running.projectName);
        await until(
          () => runningSurveys(panel.context.deps.db).length,
          (count) => count === 0,
        );
      }
    }
    return started;
  }

  it("lets the projects of other servers go first while one has no room", async () => {
    await ask("POST", "/projects", { name: "blog" });
    await deployed("blog", "web");
    intoTheNight();
    memory(engine.context, 93);
    const watch = scheduler();
    expect(await round(watch)).toEqual(["blog"]);
    expect(watch.heldBack).toContain("front: ");
    expect(watch.heldBack).toContain("93%");

    memory(engine.context, 40);
    expect(await round(watch)).toEqual(["shop"]);
    expect(watch.heldBack).toBeNull();
    expect(there.done).toEqual(["shop/far"]);
  });

  it("waits within the night for a server that is away, then looks at all of the project", async () => {
    intoTheNight();
    await cutOff();
    const watch = scheduler();
    expect(await round(watch)).toEqual([]);
    expect(watch.heldBack).toBe("front can't be reached.");
    await bringBack();
    expect(await round(watch)).toEqual(["shop"]);
    expect([here.done, there.done]).toEqual([["shop/web"], ["shop/far"]]);
  });

  it("goes without a server that never had room before the night ends, and says what was left", async () => {
    intoTheNight();
    memory(engine.context, 93);
    const watch = scheduler();
    expect(await round(watch)).toEqual([]);
    later(3 * HOUR_MS);
    memory(engine.context, 93);
    expect(await round(watch)).toEqual(["shop"]);
    expect([here.done, there.done]).toEqual([["shop/web"], []]);
    const parts = await told();
    expect(parts).toMatchObject([{ name: "scheduleMissed", title: "shop/far not surveyed" }]);
    expect(parts[0]?.body).toContain("93%");
  });

  it("says what was missed, by the server that held it back", async () => {
    await ask("POST", "/projects", { name: "blog" });
    await deployed("blog", "far", "front");
    // As if the watch had run here before tonight.
    const watch = scheduler();
    await watch.tick();
    await cutOff();
    intoTheNight();
    expect(await round(watch)).toEqual([]);
    later(3 * HOUR_MS);
    // `shop` has a service here as well, and is surveyed for what there is of it. `blog` has none.
    expect(await round(watch)).toEqual(["shop"]);
    expect(watch.heldBack).toBe("front can't be reached.");
    later(HOUR_MS);
    await watch.tick();
    later(SETTLE_MS);
    sent.length = 0;
    await watch.tick();
    const missed = sent.filter(({ name }) => name === "scheduleMissed");
    expect(missed).toMatchObject([{ title: "1 project and 1 service not surveyed" }]);
    expect(missed[0]?.body).toMatch(/1 project and 1 service were not surveyed on \d{4}-\d\d-\d\d\./);
    expect(missed[0]?.body).toContain("front can't be reached.\n  shop/far, blog");
  });

  it("looks at the branches of a project whose services are all on a server that is away", async () => {
    await ask("POST", "/projects", { name: "blog" });
    await deployed("blog", "far", "front");
    const spec = {
      provider: "github",
      repository: "acme/blog",
      branch: "main",
      role: "production",
      roots: [{ directory: "", manager: "composer" }],
      expiresAt: new Date(panel.context.deps.now() + 30 * DAY_MS).toISOString(),
    } as unknown as BranchSpec;
    panel.context.deps.db
      .insert(trackedSources)
      .values({ id: "branch", projectName: "blog", identity: "blog", spec, inventory: [], findings: [] })
      .run();
    await cutOff();
    intoTheNight();
    later(3 * HOUR_MS);
    expect(await round(scheduler())).toEqual(["blog", "shop"]);
    const { items } = await ask<{ items: WatchSurvey[] }>("GET", "/projects/blog/security/surveys");
    expect(items[0]?.targets).toMatchObject([
      { serviceName: "far", node: "front", status: "failed" },
      { serviceName: "acme/blog@main", source: "dependencies", status: "done" },
    ]);
  });

  it("gives the others their turn when a server never ends what it is asked", async () => {
    for (const project of ["blog", "zoo"]) {
      await ask("POST", "/projects", { name: project });
    }
    await deployed("blog", "far", "front");
    await deployed("zoo", "web");
    there.endless.add("blog/far");
    lookLimits.lookMs = SOON_MS;
    intoTheNight();
    const watch = scheduler();
    // `shop` would have to wait for the same server: it does not ask it again, and lets `zoo` go first.
    expect(await round(watch)).toEqual(["blog", "zoo"]);
    expect(watch.heldBack).toContain("front did not finish");
    later(3 * HOUR_MS);
    expect(await round(watch)).toEqual(["shop"]);
    expect([here.done, there.done]).toEqual([["zoo/web", "shop/web"], ["blog/far"]]);

    // The next night, it has another chance.
    there.endless.clear();
    lookLimits.lookMs = lookMs;
    intoTheNight();
    expect(await round(watch)).toEqual(["blog", "zoo", "shop"]);
    expect(there.done.slice(1)).toEqual(["blog/far", "shop/far"]);
  });
});

describe("who may ask a server to look at its services", () => {
  it("is its panel, and nobody else", async () => {
    for (const [method, path] of [
      ["POST", LOOK_PATH],
      ["GET", ROOM_PATH],
      ["GET", EXCEPTED_PATH],
      ["POST", NEWS_PATH],
    ] as const) {
      for (const { app } of [engine.context, panel.context]) {
        const { status } = await call(app, path, {
          ...as(admin),
          method,
          ...(method === "POST" ? { body: {} } : {}),
        });
        expect([path, status]).toEqual([path, 404]);
      }
    }
    expect(there.done).toEqual([]);
  });

  it("shows a project to those who work on it, and to them alone", async () => {
    const { app } = panel.context;
    there.found.set("shop/far", [B]);
    await survey();
    const stranger = await signInMember(app, admin, "no@example.com", []);
    const worker = await signInMember(app, admin, "yes@example.com", [{ project: "shop", role: "operator" }]);
    const path = "/projects/shop/vulnerabilities";
    expect((await send("GET", path, undefined, stranger)).status).toBe(404);
    const { body } = await send<ProjectVulnerabilities>("GET", path, undefined, worker);
    expect(body.findings).toMatchObject([{ advisory: "CVE-B", serviceName: "far", node: "front" }]);
    expect(apiErrorOf(await send("GET", "/security", undefined, worker)).code).toBe("admin_required");
  });
});

describe("a server nobody asked the watch to look at", () => {
  const WHY = /^The watch does not look at the services of front/;
  /** Everything the panel asks its node for the watch, by path. */
  const askedOf = () => {
    const paths: string[] = [];
    const real = engine.context.app.fetch;
    engine.context.app.fetch = (request, ...rest) => {
      const { pathname } = new URL(request.url);
      if (pathname.includes("/security-watch/")) {
        paths.push(pathname);
      }
      return real(request, ...rest);
    };
    return paths;
  };

  it("is asked for nothing, by night or by hand, and its services are not said to be clean", async () => {
    await watch("front", false);
    const paths = askedOf();
    here.found.set("shop/web", [A]);
    there.found.set("shop/far", [B]);

    const done = await survey();
    expect(done).toMatchObject({ status: "done", reason: null, counts: { critical: 0, high: 1 } });
    expect(done.targets).toMatchObject([
      { serviceName: "web", status: "done" },
      { serviceName: "far", node: "front", status: "skipped", reason: expect.stringMatching(WHY) },
    ]);
    const scheduler = startWatchScheduler(panel.context.deps, { bootGraceMs: 0, tickMs: HOUR_MS });
    await scheduler.tick();
    await hear();
    expect(there.done).toEqual([]);
    expect(paths).toEqual([]);

    expect((await projectWatch()).services).toMatchObject([
      { serviceName: "far", node: "front", state: "never", reason: expect.stringMatching(WHY) },
      { serviceName: "web", node: null, state: "read", reason: null },
    ]);
    const overview = await ask<SecurityOverview>("GET", "/security");
    expect(overview.nodes).toEqual([{ name: "front", watched: false }]);
    // Nothing is told of it either: it was left out on purpose.
    expect((await told()).filter(({ name }) => name === "scheduleMissed")).toEqual([]);

    // Once it is turned on, the same calls do reach the server: what was read above would have shown them.
    await watch("front");
    await survey();
    await hear();
    expect(there.done).toEqual(["shop/far"]);
    expect(paths.map((path) => path.split("/").at(-1))).toEqual(
      expect.arrayContaining(["room", "look", "news"]),
    );
  });

  it("starts that way, and says nothing later of what was found there before", async () => {
    const back = await joinNode(panel, admin, "back", "203.0.113.8", OPTIONS);
    try {
      const { nodes: known } = await ask<SecurityOverview>("GET", "/security");
      expect(known).toEqual([
        { name: "back", watched: false },
        { name: "front", watched: true },
      ]);
    } finally {
      await back.close();
    }

    await watch("front", false);
    await scan("far");
    there.found.set("shop/far", [A]);
    await scan("far");
    expect(await told()).toEqual([]);
    // What somebody scanned by hand shows all the same: it is known.
    expect((await projectWatch()).services).toMatchObject([
      { serviceName: "far", state: "read", reason: null },
      { serviceName: "web", state: "never", reason: null },
    ]);

    panel.context.advance(HOUR_MS);
    engine.context.advance(HOUR_MS);
    await watch("front");
    expect(await told()).toEqual([]);
    there.found.set("shop/far", [A, B]);
    await survey();
    const [night, ...more] = await told();
    expect(more).toEqual([]);
    expect(night).toMatchObject({ name: "vulnerabilityNew" });
    expect(night?.body).toContain("CVE-B");
    expect(night?.body).not.toContain("CVE-A");
  });

  it("is turned on by an administrator, and by nobody else", async () => {
    const member = await signInMember(panel.context.app, admin, "dev@example.com", [
      { project: "shop", role: "maintainer" },
    ]);
    const refused = await send("PUT", "/security/nodes/front", { watched: false }, member);
    expect([refused.status, apiErrorOf(refused).code]).toEqual([403, "admin_required"]);
    const unknown = await send("PUT", "/security/nodes/nowhere", { watched: true });
    expect([unknown.status, apiErrorOf(unknown).code]).toEqual([404, "node_not_found"]);
    const { nodes: known } = await ask<SecurityOverview>("GET", "/security");
    expect(known).toEqual([{ name: "front", watched: true }]);
  });

  it("keeps what is still to be told for a while only, for no panel comes for it", async () => {
    await watch("front", false);
    const { deps } = engine.context;
    await scan("far");
    there.found.set("shop/far", [A]);
    await scan("far");
    expect(listNews(deps.db)).toHaveLength(1);
    engine.context.advance(61 * DAY_MS);
    there.found.set("shop/far", [A, B]);
    await scan("far");
    expect(listNews(deps.db).map(({ findings }) => findings.map(({ advisory }) => advisory))).toEqual([
      ["CVE-B"],
    ]);
  });
});
