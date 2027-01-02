import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ActionEntry,
  type DomainList,
  KEPT_LOAD_CHECKS,
  type LoadCheck,
  type ServiceLoadChecks,
  type StartLoadCheckRequest,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskStats } from "../../../core/docker";
import type { FakeTools, ToolRequest, ToolResult } from "../../../core/tools";
import {
  apiErrorOf,
  call,
  createTestContext,
  setupAdmin,
  TEST_ORIGIN,
  type TestContext,
} from "../../../testing/harness";
import { noteCapacityReading } from "../../project-expiry/capacity";
import { seedProtection } from "../../server-purpose/repo";
import { loadTiming, longestAbsence } from "./measure";
import { listUnfinished } from "./repo";

const WEB = "/projects/shop/services/web";
const NAME = "shop_web";
const HOUR_MS = 3_600_000;
const timing = { ...loadTiming };

let context: TestContext;
let admin: string;

const api = <T = unknown>(path: string, method = "GET", body?: unknown) =>
  call<T>(context.app, `/api/v1${path}`, { method, body, cookie: admin, origin: TEST_ORIGIN });

async function waitForAction(id: string): Promise<ActionEntry & { log: string }> {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    const { body } = await api<ActionEntry & { log: string }>(`/actions/${id}`);
    if (body.status !== "queued" && body.status !== "running") {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("The action did not finish");
}

async function run(path: string, body: unknown = {}, method = "POST") {
  const accepted = await api<ActionEntry>(path, method, body);
  if (accepted.status !== 202) {
    throw new Error(`${method} ${path} answered ${accepted.status}: ${JSON.stringify(accepted.body)}`);
  }
  return waitForAction(accepted.body.id);
}

const asked = (more: Partial<StartLoadCheckRequest> = {}): StartLoadCheckRequest => ({
  confirm: "web",
  ...more,
});
const measure = (more?: Partial<StartLoadCheckRequest>) => run(`${WEB}/load-checks`, asked(more));
const state = async (path = WEB) => (await api<ServiceLoadChecks>(`${path}/load-checks`)).body;
const found = async (id: string) => (await api<LoadCheck>(`${WEB}/load-checks/${id}`)).body;
const refusal = async (body: unknown = asked(), path = WEB) => {
  const answer = await api(`${path}/load-checks`, "POST", body);
  return { status: answer.status, code: apiErrorOf(answer).code };
};

const tools = () => context.deps.tools as FakeTools;
const isVisit = ({ command, args }: ToolRequest) =>
  command === "docker" && args.some((arg) => arg.endsWith("/load.mjs"));
const folderOf = ({ args }: ToolRequest, target: string): string =>
  /"source=([^"]*)"/.exec(args.find((arg) => arg.includes(`"target=${target}"`)) ?? "")?.[1] ?? "";
const inputOf = (request: ToolRequest) =>
  JSON.parse(readFileSync(join(folderOf(request, "/input"), "input.json"), "utf8"));

type Play = (input: Record<string, unknown>, request: ToolRequest) => unknown;
/** What the visitors find, in place of the simulation. Nothing leaves it to that. */
function visitorsFind(play: Play): void {
  tools().handler = async (request): Promise<ToolResult | undefined> => {
    if (!isVisit(request)) {
      return undefined;
    }
    const result = await play(inputOf(request), request);
    if (result !== undefined) {
      writeFileSync(join(folderOf(request, "/output"), "load.json"), JSON.stringify(result));
    }
    return { exitCode: 0, tail: [] };
  };
}

const replicas = async () =>
  (await context.docker.inspectService(NAME))?.spec.Mode?.Replicated?.Replicas ?? null;
/** Every number of copies Docker is told to run, from now on. */
function watchCopies(): number[] {
  const told: number[] = [];
  const update = context.docker.updateService.bind(context.docker);
  vi.spyOn(context.docker, "updateService").mockImplementation((name, spec, options) => {
    told.push(spec.Mode?.Replicated?.Replicas ?? 0);
    return update(name, spec, options);
  });
  return told;
}

async function addWeb(name = "web"): Promise<void> {
  await api("/projects/shop/services", "POST", { name });
  await api(`/projects/shop/services/${name}/source`, "PUT", { image: "traefik/whoami:v1.10" });
}
const expire = () =>
  api("/projects/shop/expiry", "PUT", {
    expiresAt: new Date(context.deps.now() + 24 * HOUR_MS).toISOString(),
    deleteVolumes: true,
  });

beforeEach(async () => {
  Object.assign(loadTiming, { sampleMs: 2, beforeMs: 10, pollMs: 2, backMs: 400, afterMs: 10 });
  context = await createTestContext({ env: { OPSIFIER_SERVER_IP: "203.0.113.10" } });
  Object.assign(context.deps.config, { helperImage: "opsifier:test" });
  admin = await setupAdmin(context.app);
  await api("/projects", "POST", { name: "shop" });
  await addWeb();
  // The server of these tests is in production: only what has a date to go is measured there.
  expect((await expire()).status).toBe(200);
  expect((await run(`${WEB}/deploy`)).status).toBe("succeeded");
});

afterEach(async () => {
  Object.assign(loadTiming, timing);
  vi.restoreAllMocks();
  await context.close();
});

describe("a measure", () => {
  it("compares one copy and two, ends one of each, and leaves the service as it was", async () => {
    const told = watchCopies();
    const before = (await api<{ deploy: unknown }>(`${WEB}/advanced`)).body;

    const action = await measure();

    expect(action).toMatchObject({ type: "service.load-check", status: "succeeded" });
    const check = await found(action.id);
    expect(check).toMatchObject({
      id: action.id,
      status: "done",
      visitors: 10,
      seconds: 20,
      copies: [1, 2],
      uncached: false,
      paths: ["/"],
      simulated: true,
    });
    expect(check.steps.map(({ copies }) => copies)).toEqual([1, 2]);
    expect(check.stops.map(({ copies }) => copies)).toEqual([1, 2]);
    const [one, two] = check.steps;
    expect(two?.perSecond).toBeGreaterThan(one?.perSecond ?? Number.POSITIVE_INFINITY);
    expect(two?.memoryBytes).toBe(2 * (one?.memoryBytes ?? 0));
    expect(check.stops.every(({ backMs }) => backMs !== null)).toBe(true);
    // One copy already ran: Docker is told of the second, then that it can go.
    expect(told).toEqual([2, 1]);
    expect(await replicas()).toBe(1);
    expect((await api(`${WEB}/advanced`)).body).toEqual(before);
    expect(action.log).toContain("2 copies: ");
    expect(action.log).toContain("Going back to 1 copy");
    expect(await state()).toMatchObject({ unavailable: null, copies: 1, checks: [{ id: action.id }] });
    expect(readdirSync(join(context.dataDir, "tmp"))).toEqual([]);
  });

  it("can go back and forth, and ends a copy once for each number", async () => {
    const told = watchCopies();
    const { id } = await measure({ copies: [1, 2, 2, 1] });
    const check = await found(id);
    expect(check.steps.map(({ copies }) => copies)).toEqual([1, 2, 2, 1]);
    expect(check.stops.map(({ copies }) => copies)).toEqual([2, 1]);
    expect(told).toEqual([2, 1]);
  });

  it("asks each copy as the proxy would, in a container that only holds the visitors", async () => {
    const [domain] = (await api<DomainList>(`${WEB}/domains`)).body.domains;
    const changed = await api(`${WEB}/domains/${domain?.id}`, "PUT", {
      host: domain?.host,
      path: "/shop",
      stripPath: true,
      port: 8080,
      https: true,
      destinationProtocol: "http",
      destinationPath: "/app/",
    });
    expect(changed.status).toBeLessThan(300);
    const given: Record<string, unknown>[] = [];
    visitorsFind((input) => {
      given.push(input);
      return undefined;
    });

    await measure({ paths: ["/shop/"], copies: [1], visitors: 25, seconds: 5, uncached: true });

    expect(given).toHaveLength(2);
    expect(given[0]).toMatchObject({
      mode: "load",
      origin: `https://${domain?.host}`,
      service: NAME,
      port: 8080,
      protocol: "http",
      strip: "/shop",
      prefix: "/app",
      paths: ["/shop/"],
      copies: 1,
      visitors: 25,
      seconds: 5,
      uncached: true,
    });
    expect(given[1]).toMatchObject({ mode: "watch", visitors: 4, credentials: null, cookies: [] });
    const [visit] = tools().calls.filter(isVisit);
    expect(visit?.args).toEqual(
      expect.arrayContaining([
        "--read-only",
        "--cap-drop=ALL",
        "--network=opsifier-shop_proxy",
        "opsifier:test",
      ]),
    );
  });

  it("ends the copy that the visitors are on", async () => {
    const received = new Map<string, number>();
    const stats = context.docker.serviceStats.bind(context.docker);
    vi.spyOn(context.docker, "serviceStats").mockImplementation(async (name) =>
      (await stats(name)).map((copy, index): TaskStats => {
        // The second has received more in its life, and the first does all the work now.
        const bytes = (received.get(copy.containerId) ?? index * 1_000_000) + (index === 0 ? 5000 : 10);
        received.set(copy.containerId, bytes);
        return { ...copy, networkRxBytes: bytes };
      }),
    );
    const kill = context.docker.killContainer.bind(context.docker);
    const ended: (number | null | undefined)[] = [];
    vi.spyOn(context.docker, "killContainer").mockImplementation(async (id) => {
      const tasks = await context.docker.listTasks({ service: NAME });
      ended.push(tasks.find(({ containerId }) => containerId === id)?.slot);
      await kill(id);
    });

    await measure({ copies: [2] });

    expect(ended).toEqual([1]);
  });

  it("says which copies ended by themselves under load, and why", async () => {
    visitorsFind(async ({ mode }) => {
      if (mode === "load") {
        const [task] = (await context.docker.listTasks({ service: NAME })).filter(
          ({ state: is }) => is === "running",
        );
        await context.docker.killContainer(task?.containerId ?? "");
      }
      return undefined;
    });
    const action = await measure({ copies: [1] });
    const { steps, stops } = await found(action.id);
    // What is seen of its memory afterwards is that of the copy that took its place.
    expect(steps[0]).toMatchObject({ ended: 1, endReason: "error", memoryBytes: null });
    expect(stops).toHaveLength(1);
    expect(action.log).toContain("1 copy ended meanwhile, so nobody knows how much memory it came to hold.");
    expect(action.log).not.toContain("At most");
  });

  it("says that a copy held all it may when that is what ended it, and nothing of several", async () => {
    const limit = 128 * 1024 ** 2;
    vi.spyOn(context.docker, "containerEnd").mockResolvedValue({
      exitCode: 137,
      endedAt: new Date().toISOString(),
      outOfMemory: true,
      unhealthy: false,
      memoryLimitBytes: limit,
    });
    visitorsFind(async ({ mode }) => {
      if (mode === "load") {
        const [task] = (await context.docker.listTasks({ service: NAME })).filter(
          ({ state: is }) => is === "running",
        );
        await context.docker.killContainer(task?.containerId ?? "");
      }
      return undefined;
    });
    const action = await measure({ stop: false });
    expect((await found(action.id)).steps).toMatchObject([
      { copies: 1, ended: 1, endReason: "memory_limit", memoryBytes: limit },
      { copies: 2, ended: 1, endReason: "memory_limit", memoryBytes: null },
    ]);
    expect(action.log).toContain("1 copy ended meanwhile. At most 128 MB of memory.");
  });

  it("counts what visitors got in place of a page while a copy was gone", async () => {
    visitorsFind(async ({ mode }, request) => {
      if (mode === "load") {
        return undefined;
      }
      writeFileSync(join(folderOf(request, "/output"), "watching"), "");
      while (!existsSync(join(folderOf(request, "/input"), "end"))) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      const now = Date.now();
      const at = (ms: number, what: string) => ({ at: now + ms, isGood: what === "200", what });
      return {
        answers: [at(-60_000, "502"), at(0, "502"), at(1000, "502"), at(1500, "cut"), at(3000, "200")],
      };
    });
    const { id } = await measure({ copies: [1] });
    const [stop] = (await found(id)).stops;
    expect(stop).toMatchObject({
      requests: 4,
      failed: 3,
      failures: [
        { what: "502", count: 2 },
        { what: "cut", count: 1 },
      ],
    });
    expect(stop?.awayMs).toBeGreaterThanOrEqual(3000);
  });

  it("does not end a copy when it is asked not to", async () => {
    const ended = vi.spyOn(context.docker, "killContainer");
    const { id } = await measure({ stop: false });
    expect((await found(id)).stops).toEqual([]);
    expect(ended).not.toHaveBeenCalled();
  });

  it("keeps the newest, and follows its service to another name", async () => {
    for (let count = 0; count <= KEPT_LOAD_CHECKS; count += 1) {
      context.advance(1000);
      await measure({ copies: [1], stop: false });
    }
    expect((await state()).checks).toHaveLength(KEPT_LOAD_CHECKS);
    expect((await run(`${WEB}/stop`)).status).toBe("succeeded");
    const renamed = await api(`${WEB}/rename`, "POST", { projectName: "shop", name: "front" });
    expect(renamed.status).toBe(200);
    expect((await state("/projects/shop/services/front")).checks).toHaveLength(KEPT_LOAD_CHECKS);
  }, 30_000);
});

describe("a measure that can't go to its end", () => {
  it("says which page doesn't open, and puts the copies back", async () => {
    visitorsFind(({ copies }) =>
      copies === 2 ? { problem: { code: "page", path: "/contact", what: "404" } } : undefined,
    );
    const action = await measure({ stop: false });
    expect(action).toMatchObject({
      status: "failed",
      error: "/contact answered 404. Only a page that opens for everyone can be measured.",
    });
    expect(await found(action.id)).toMatchObject({ status: "failed", steps: [{ copies: 1 }] });
    expect(await replicas()).toBe(1);
  });

  it("puts the copies back when it is cancelled", async () => {
    let under: (() => void) | undefined;
    const begun = new Promise<void>((resolve) => {
      under = resolve;
    });
    tools().handler = (request) => {
      if (!isVisit(request) || inputOf(request).copies !== 2) {
        return undefined;
      }
      under?.();
      return new Promise((_, reject) => {
        request.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true });
      });
    };
    const { body } = await api<ActionEntry>(`${WEB}/load-checks`, "POST", asked({ stop: false }));
    await begun;
    expect(await replicas()).toBe(2);
    expect((await api(`/actions/${body.id}/cancel`, "POST")).status).toBeLessThan(300);
    expect((await waitForAction(body.id)).status).toBe("cancelled");
    expect(await replicas()).toBe(1);
    expect((await found(body.id)).status).toBe("failed");
  });

  it("is finished by the next panel, when this one stops in the middle of it", async () => {
    let under: (() => void) | undefined;
    const begun = new Promise<void>((resolve) => {
      under = resolve;
    });
    tools().handler = (request) => {
      if (!isVisit(request) || inputOf(request).copies !== 2) {
        return undefined;
      }
      under?.();
      // The panel that is gone hears of it at the end of this test only.
      return new Promise((_, reject) => {
        request.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true });
      });
    };
    const { body } = await api<ActionEntry>(`${WEB}/load-checks`, "POST", asked({ stop: false }));
    await begun;
    expect(await replicas()).toBe(2);

    const after = await context.restart();

    expect(await replicas()).toBe(1);
    expect(listUnfinished(after.deps.db)).toEqual([]);
    expect(await found(body.id)).toMatchObject({ status: "failed", steps: [{ copies: 1 }] });
  });

  it("changes nothing where the copies would not fit in memory", async () => {
    const told = watchCopies();
    noteCapacityReading(context.deps, {
      at: context.deps.now(),
      memoryPercent: 89,
      cpuPercent: 5,
      diskPercent: 5,
    });
    // 1.5 times 64 MB for each of four more, and 1 % of 8 GB is free beyond what has to stay so.
    const action = await measure({ copies: [1, 5] });
    expect(action.status).toBe("failed");
    expect(action.error).toContain("4 more copies could take 384 MB of memory");
    expect(told).toEqual([]);
    expect((await state()).checks).toEqual([]);
  });
});

describe("what is not measured", () => {
  it("is anything people depend on", async () => {
    expect((await api("/projects/shop/expiry", "DELETE")).status).toBe(200);
    expect((await state()).unavailable).toBe("in_production");
    expect(await refusal()).toEqual({ status: 409, code: "in_production" });
    seedProtection(context.deps.db, null, new Date(context.deps.now()));
    expect((await state()).unavailable).toBe("locked");
    expect((await api("/server-purpose", "PUT", { purpose: "staging" })).status).toBe(200);
    expect((await state()).unavailable).toBeNull();
    const declared = await api("/projects/shop/pipeline/services/web", "PUT", { environment: "production" });
    expect(declared.status).toBe(200);
    expect(await refusal()).toEqual({ status: 409, code: "in_production" });
  });

  it("is a service without pages, or that doesn't run", async () => {
    await api("/projects/shop/databases", "POST", { name: "db", engine: "redis" });
    expect((await state("/projects/shop/services/db")).unavailable).toBe("not_supported");
    await api("/projects/shop/compose", "POST", { name: "stack" });
    expect((await state("/projects/shop/services/stack")).unavailable).toBe("not_supported");
    await api("/projects/shop/box", "POST", { name: "dev", preset: null });
    expect((await state("/projects/shop/services/dev")).unavailable).toBe("not_supported");
    await addWeb("other");
    expect((await state("/projects/shop/services/other")).unavailable).toBe("not_deployed");
    expect((await run(`${WEB}/stop`)).status).toBe("succeeded");
    expect(await refusal()).toEqual({ status: 409, code: "service_not_running" });
  });

  it("is a second copy of what holds a port of the server, which one alone can be measured", async () => {
    const ports = await api(`${WEB}/advanced/ports`, "POST", {
      protocol: "tcp",
      published: 30080,
      target: 80,
    });
    expect(ports.status).toBeLessThan(300);
    expect((await state()).fixedPort).toBe(true);
    expect(await refusal()).toEqual({ status: 409, code: "fixed_port" });
    expect((await measure({ copies: [1] })).status).toBe("succeeded");
  });

  it("takes the service's name, and figures that make sense", async () => {
    expect(await refusal(asked({ confirm: "Web" }))).toEqual({ status: 409, code: "confirmation_mismatch" });
    for (const wrong of [
      { copies: [] },
      { copies: [6] },
      { copies: [1, 2, 1, 2, 1] },
      { visitors: 0 },
      { visitors: 201 },
      { seconds: 4 },
      { seconds: 121 },
      { paths: ["https://example.com/"] },
      { paths: ["/", "/"] },
    ]) {
      expect((await refusal(asked(wrong))).status).toBe(400);
    }
    expect((await api(`${WEB}/load-checks/nothing`)).status).toBe(404);
  });
});

describe("how long nobody got a page", () => {
  const answers = (...list: [at: number, isGood: boolean][]) =>
    list.map(([at, isGood]) => ({ at, isGood, what: isGood ? "200" : "502" }));

  it("is nothing when everyone was served, and the longest time without a page otherwise", () => {
    expect(longestAbsence(answers([100, true], [350, true], [700, true]), 0)).toBe(0);
    expect(longestAbsence(answers([100, true], [200, false], [400, true]), 0)).toBe(300);
    // Nobody was refused, and everyone waited.
    expect(longestAbsence(answers([100, true], [6100, true]), 0)).toBe(6000);
    // Never back: until the last who asked.
    expect(longestAbsence(answers([100, true], [200, false], [9000, false]), 0)).toBe(8900);
    // What was seen before the copy ended is not counted.
    expect(longestAbsence(answers([-9000, true], [-10, false], [20, true]), 0)).toBe(0);
  });
});
