import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliLoginSession, CliLoginStarted, SystemMetrics } from "@opsifier/contract";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAuthLimits } from "../../core/auth";
import { type Config, ConfigError, loadConfig } from "../../core/config";
import { actions, users } from "../../core/db/schema";
import { FakeDriver } from "../../core/docker";
import { createRuntime, type Runtime, type RuntimeOverrides } from "../../runtime";
import { apiErrorOf, call, createTestContext, TEST_ORIGIN } from "../../testing/harness";
import { listProjects } from "../projects/repo";
import { DEMO_MARKER, prepareDemoDirectory } from "./directory";
import { DEMO_READ_ONLY, isDemoChangeAccepted } from "./guard";
import { nextDemoReset } from "./schedule";

const DEMO_EMAIL = "demo@opsifier.com";
const DEMO_PASSWORD = "opsifier-demo";

let dataDir: string;
let config: Config;
const opened: Runtime[] = [];

function demoConfig(env: Record<string, string> = {}): Config {
  return loadConfig({ NODE_ENV: "test", OPSIFIER_DATA_DIR: dataDir, OPSIFIER_DEMO: "1", ...env });
}

async function boot(overrides: RuntimeOverrides = {}): Promise<Runtime> {
  const runtime = createRuntime(config, {
    docker: new FakeDriver({ tickMs: 60_000 }),
    logger: pino({ level: "silent" }),
    onDemoReset: () => {},
    ...overrides,
  });
  opened.push(runtime);
  await runtime.boot();
  return runtime;
}

async function shutDown(runtime: Runtime): Promise<void> {
  opened.splice(opened.indexOf(runtime), 1);
  await runtime.close();
}

async function signIn(runtime: Runtime, peer = "203.0.113.7", password = DEMO_PASSWORD) {
  return call(runtime.app, "/api/v1/auth/login", {
    method: "POST",
    body: { email: DEMO_EMAIL, password },
    origin: TEST_ORIGIN,
    peer,
  });
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "opsifier-demo-"));
  config = demoConfig();
});

afterEach(async () => {
  for (const runtime of opened.splice(0)) {
    await runtime.close();
  }
  rmSync(dataDir, { recursive: true, force: true });
});

describe("a demonstration's configuration", () => {
  it("runs on the simulated driver, in production too, and calls nothing outside", () => {
    const production = demoConfig({ NODE_ENV: "production", OPSIFIER_NAMES_URL: "https://names.example" });

    expect(production.driver).toBe("fake");
    expect(production.namesUrl).toBeNull();
    expect(production.releasesUrl).toBeNull();
    expect(production.dockerReleasesUrl).toBeNull();
    expect(production.demo).toEqual({
      email: DEMO_EMAIL,
      password: DEMO_PASSWORD,
      resetAt: { hour: 3, minute: 0 },
    });
  });

  it("never gets Docker", () => {
    expect(() => demoConfig({ OPSIFIER_DRIVER: "dockerode" })).toThrow(ConfigError);
  });

  it("takes its own account and reset time", () => {
    const custom = demoConfig({
      OPSIFIER_DEMO_EMAIL: "Visitor@Example.com",
      OPSIFIER_DEMO_PASSWORD: "a longer password",
      OPSIFIER_DEMO_RESET_AT: "22:45",
    });

    expect(custom.demo).toEqual({
      email: "visitor@example.com",
      password: "a longer password",
      resetAt: { hour: 22, minute: 45 },
    });
    expect(() => demoConfig({ OPSIFIER_DEMO_RESET_AT: "24:00" })).toThrow(ConfigError);
    expect(() => demoConfig({ OPSIFIER_DEMO_PASSWORD: "short" })).toThrow(ConfigError);
  });

  it("is off unless asked for, and production still refuses the simulated driver", () => {
    expect(loadConfig({ OPSIFIER_DATA_DIR: dataDir }).demo).toBeNull();
    expect(demoConfig({ OPSIFIER_DEMO: "off" }).demo).toBeNull();
    expect(() => loadConfig({ NODE_ENV: "production", OPSIFIER_DRIVER: "fake" })).toThrow(ConfigError);
  });
});

describe("a demonstration's data directory", () => {
  it("is marked as the demonstration's when it starts empty", () => {
    prepareDemoDirectory(dataDir);

    expect(readdirSync(dataDir)).toEqual([DEMO_MARKER]);
  });

  it("is emptied at every start, but for its lock", () => {
    prepareDemoDirectory(dataDir);
    writeFileSync(join(dataDir, "opsifier.db"), "yesterday");
    mkdirSync(join(dataDir, "actions"));
    writeFileSync(join(dataDir, "panel.lock"), "");

    prepareDemoDirectory(dataDir);

    expect(readdirSync(dataDir).sort()).toEqual([DEMO_MARKER, "panel.lock"]);
  });

  it("is refused, untouched, when it holds anything the demonstration did not make", () => {
    writeFileSync(join(dataDir, "opsifier.db"), "a real panel");

    expect(() => prepareDemoDirectory(dataDir)).toThrow(ConfigError);
    expect(() => createRuntime(config)).toThrow(/did not make/);
    expect(existsSync(join(dataDir, "opsifier.db"))).toBe(true);
    expect(existsSync(join(dataDir, DEMO_MARKER))).toBe(false);
  });
});

describe("a demonstration's reset", () => {
  it("is the next one strictly after now", () => {
    const at = { hour: 3, minute: 0 };

    expect(nextDemoReset(Date.UTC(2026, 11, 7, 1, 30), at).toISOString()).toBe("2026-12-07T03:00:00.000Z");
    expect(nextDemoReset(Date.UTC(2026, 11, 7, 3, 0), at).toISOString()).toBe("2026-12-08T03:00:00.000Z");
    expect(nextDemoReset(Date.UTC(2026, 11, 31, 22, 0), at).toISOString()).toBe("2027-01-01T03:00:00.000Z");
  });

  it("stops the panel when it comes", async () => {
    const onDemoReset = vi.fn();
    await boot({ now: () => Date.UTC(2026, 11, 7, 2, 59, 59, 950), onDemoReset });

    await vi.waitFor(() => expect(onDemoReset).toHaveBeenCalledTimes(1));
  });
});

describe("the changes a demonstration accepts", () => {
  it.each([
    ["GET", "/api/v1/users"],
    ["POST", "/api/v1/auth/login"],
    ["POST", "/api/v1/auth/logout"],
    ["POST", "/api/v1/auth/cli/start"],
    ["POST", "/api/v1/auth/cli/token"],
    ["POST", "/api/v1/auth/cli/requests/ABCD-1234/approve"],
    ["POST", "/api/v1/projects/blog/services/ghost/deploy"],
    ["POST", "/api/v1/projects/blog/services/ghost/restart"],
    ["POST", "/api/v1/projects/blog/services/ghost/stop"],
    ["POST", "/api/v1/projects/blog/services/ghost/start"],
    ["POST", "/api/v1/projects/blog/services/ghost/vulnerabilities"],
    ["POST", "/api/v1/actions/a1/cancel"],
  ])("accepts %s %s", (method, path) => {
    expect(isDemoChangeAccepted(method, path)).toBe(true);
  });

  it.each([
    ["POST", "/api/v1/auth/setup"],
    ["POST", "/api/v1/auth/credentials"],
    ["POST", "/api/v1/auth/two-factor/begin"],
    ["DELETE", "/api/v1/me/sessions/s1"],
    ["POST", "/api/v1/me/api-keys"],
    ["POST", "/api/v1/projects"],
    ["DELETE", "/api/v1/projects/blog"],
    ["PUT", "/api/v1/projects/blog/services/ghost/deploy"],
    ["POST", "/api/v1/projects/blog/services/ghost/rename"],
    ["POST", "/api/v1/projects/blog/services/ghost/deploy/extra"],
    ["POST", "/api/v1/projects/blog/services/ghost/vulnerabilities/extra"],
    ["PUT", "/api/v1/settings/two-factor"],
    ["POST", "/api/v1/server/panel/restart"],
  ])("refuses %s %s", (method, path) => {
    expect(isDemoChangeAccepted(method, path)).toBe(false);
  });
});

describe("a demonstration panel", () => {
  it("starts with its accounts and sample projects, deployed", async () => {
    const runtime = await boot();
    const accounts = runtime.deps.db.select().from(users).all();

    expect(accounts.map(({ email, role, isOwner }) => ({ email, role, isOwner }))).toEqual([
      { email: "owner@opsifier.com", role: "admin", isOwner: true },
      { email: DEMO_EMAIL, role: "admin", isOwner: false },
    ]);
    expect(accounts.every((account) => account.totpSecret === null && !account.hostAdmin)).toBe(true);
    expect(existsSync(config.setupTokenFile)).toBe(false);
    expect(listProjects(runtime.deps.db).map((project) => project.name)).toEqual([
      "apps",
      "blog",
      "monitoring",
    ]);
    const titles = runtime.deps.db.select({ title: actions.title }).from(actions).all();
    expect(titles.map(({ title }) => title)).toEqual(
      expect.arrayContaining(["Deploy Ghost in blog", "Deploy Uptime Kuma in monitoring"]),
    );
  });

  it("forgets everything done on it when it starts again", async () => {
    const first = await boot();
    first.deps.db.update(users).set({ name: "Renamed by a visitor" }).run();
    await shutDown(first);

    const second = await boot();

    expect(second.deps.db.select({ name: users.name }).from(users).all()).toEqual([
      { name: "Owner" },
      { name: "Demo" },
    ]);
  });

  it("hands its account to anyone, signed out", async () => {
    const runtime = await boot({ now: () => Date.UTC(2026, 11, 7, 12, 0) });

    const answer = await call(runtime.app, "/api/v1/auth/demo");

    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      email: DEMO_EMAIL,
      password: DEMO_PASSWORD,
      resetsAt: "2026-12-08T03:00:00.000Z",
    });
  });

  it("lets its account in, deploy, and change nothing else", async () => {
    const runtime = await boot();
    const signedIn = await signIn(runtime);
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.cookie as string;
    const send = (method: string, path: string, body?: unknown) =>
      call(runtime.app, path, { method, body, cookie, origin: TEST_ORIGIN });

    const deploy = await send("POST", "/api/v1/projects/blog/services/ghost/deploy", {});
    expect(deploy.status).toBe(202);

    for (const [method, path, body] of [
      ["POST", "/api/v1/projects", { name: "graffiti" }],
      ["POST", "/api/v1/auth/two-factor/begin", { password: DEMO_PASSWORD }],
      ["POST", "/api/v1/auth/credentials", { currentPassword: DEMO_PASSWORD, newPassword: "taken over now" }],
      ["DELETE", "/api/v1/me/sessions/someone-else", undefined],
      ["POST", "/api/v1/me/api-keys", { name: "mine", access: "write" }],
    ] as const) {
      const refused = await send(method, path, body);
      expect(refused.status, `${method} ${path}`).toBe(403);
      expect(apiErrorOf(refused).code).toBe(DEMO_READ_ONLY);
    }
    expect(listProjects(runtime.deps.db)).toHaveLength(3);
  });

  it("cannot be locked by wrong passwords sent from many addresses", async () => {
    const runtime = await boot({
      authLimits: { ...defaultAuthLimits, loginPerEmail: { limit: 2, windowMs: 60_000 } },
    });

    for (const peer of ["198.51.100.1", "198.51.100.2", "198.51.100.3"]) {
      expect((await signIn(runtime, peer, "a wrong password")).status).toBe(401);
    }

    expect((await signIn(runtime, "198.51.100.4")).status).toBe(200);
  });

  it("signs the Opsifier app in, the way the app stores' reviewers will", async () => {
    const runtime = await boot();
    const PANEL = "https://demo.opsifier.com";
    const cookie = (await signIn(runtime)).cookie as string;
    const started = (
      await call<CliLoginStarted>(runtime.app, `${PANEL}/api/v1/auth/cli/start`, {
        method: "POST",
        body: { client: "A reviewer's phone", kind: "mobile" },
      })
    ).body;

    const approved = await call(runtime.app, `/api/v1/auth/cli/requests/${started.userCode}/approve`, {
      method: "POST",
      body: { currentPassword: DEMO_PASSWORD },
      cookie,
      origin: TEST_ORIGIN,
    });
    expect(approved.status).toBe(200);
    const session = await call<CliLoginSession>(runtime.app, `${PANEL}/api/v1/auth/cli/token`, {
      method: "POST",
      body: { deviceCode: started.deviceCode },
    });
    expect(session.body.status).toBe("approved");
    const asApp = (method: string, path: string) =>
      call(runtime.app, `${PANEL}${path}`, {
        method,
        headers: { authorization: `Session ${session.body.token}` },
      });

    expect((await asApp("GET", "/api/v1/monitor/system")).status).toBe(200);
    expect((await asApp("GET", "/api/v1/projects/blog/services/ghost")).status).toBe(200);
    const deploy = await asApp("POST", "/api/v1/projects/blog/services/ghost/deploy");
    expect(deploy.status).toBe(202);
    const refused = await asApp("DELETE", "/api/v1/projects/blog");
    expect(refused.status).toBe(403);
    expect(apiErrorOf(refused).code).toBe(DEMO_READ_ONLY);
  });

  it("shows a simulated server, never the machine it runs on", async () => {
    const runtime = await boot();
    const cookie = (await signIn(runtime)).cookie as string;
    const get = (path: string) => call<SystemMetrics>(runtime.app, path, { cookie });

    const now = await get("/api/v1/monitor/system");
    const history = await get("/api/v1/monitor/system/history?range=4h");

    expect(now.status).toBe(200);
    expect(now.body.origin).toBe("simulated");
    expect(now.body.cpu.cores).toBe(4);
    expect(now.body.memory.totalBytes).toBe(8 * 1024 ** 3);
    expect(now.body.disk.totalBytes).toBe(80 * 1024 ** 3);
    expect(history.status).toBe(200);
    expect(history.body.origin).toBe("simulated");
  });
});

describe("any other panel", () => {
  it("has no demonstration account to hand over", async () => {
    const context = await createTestContext();

    const answer = await call(context.app, "/api/v1/auth/demo");

    expect(answer.status).toBe(404);
    await context.close();
  });
});
