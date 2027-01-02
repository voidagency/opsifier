import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  type ActionEntry,
  type CleanupPreview,
  DEFAULT_PLAYWRIGHT_VERSION,
  defaultSiteTestSettings,
  KEPT_TEST_RUNS,
  type ServiceTests,
  type StartTestRunRequest,
  type TestRunDetail,
  type UploadedSuite,
  type WorkspaceSuites,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROXY_CONTAINER } from "../../../bootstrap/proxy-container";
import type { BuildCacheRecord, ExecOptions } from "../../../core/docker";
import type { FakeTools, ToolRequest, ToolResult } from "../../../core/tools";
import {
  apiErrorOf,
  call,
  createTestContext,
  setupAdmin,
  signInMember,
  TEST_ORIGIN,
  type TestContext,
} from "../../../testing/harness";
import type { PanelEvent } from "../../notifications/service";
import { seedProtection } from "../../server-purpose/repo";
import { RELAY_SETTING } from "../../site-relay/node-routes";
import { putSetting } from "../../system/repo";
import { withTestFolder } from "./container";
import { testImageName } from "./image";

const events = vi.hoisted(() => [] as PanelEvent[]);

vi.mock("../../notifications/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../notifications/service")>()),
  emitEvent: (_deps: unknown, event: PanelEvent) => {
    events.push(event);
  },
}));

const WEB = "/projects/shop/services/web";
const BOX = "/projects/shop/services/dev";
const ORIGIN = "https://shop-web.203.0.113.10.sslip.io";

let context: TestContext;
let admin: string;

const as =
  (cookie: string) =>
  <T = unknown>(path: string, method = "GET", body?: unknown) =>
    call<T>(context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });

const api = <T = unknown>(path: string, method = "GET", body?: unknown) => as(admin)<T>(path, method, body);

async function waitForAction(id: string): Promise<ActionEntry & { log: string }> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const { body } = await api<ActionEntry & { log: string }>(`/actions/${id}`);
    if (body.status !== "queued" && body.status !== "running") {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("The action did not finish");
}

async function run(
  path: string,
  body: unknown = {},
  method = "POST",
): Promise<ActionEntry & { log: string }> {
  const accepted = await api<ActionEntry>(path, method, body);
  if (accepted.status !== 202) {
    throw new Error(`${method} ${path} answered ${accepted.status}: ${JSON.stringify(accepted.body)}`);
  }
  return waitForAction(accepted.body.id);
}

async function deployWeb(path = WEB): Promise<void> {
  await api(`${path}/source`, "PUT", { image: "traefik/whoami:v1.10" });
  expect((await run(`${path}/deploy`)).status).toBe("succeeded");
}

async function deployBox(): Promise<void> {
  await api("/projects/shop/box", "POST", { name: "dev", preset: null });
  expect((await api(`${BOX}/box/modules`, "PUT", { node: { version: "24" } })).status).toBe(200);
  expect((await run(`${BOX}/deploy`)).status).toBe("succeeded");
}

const state = async (path = WEB) => (await api<ServiceTests>(`${path}/tests`)).body;
const test = (body: StartTestRunRequest, path = WEB) => run(`${path}/tests/runs`, body);
const refusal = async (body: unknown, path = WEB) => {
  const answer = await api(`${path}/tests/runs`, "POST", body);
  return { status: answer.status, code: apiErrorOf(answer).code };
};
const save = (settings: Partial<ServiceTests["settings"]>, path = WEB) =>
  api(`${path}/tests/settings`, "PUT", { ...defaultSiteTestSettings, ...settings });

const send = (content: Uint8Array<ArrayBuffer> | string, path = WEB) =>
  call<UploadedSuite>(context.app, `/api/v1${path}/tests/uploads`, {
    method: "POST",
    rawBody: new Blob([content]),
    headers: { "content-type": "application/octet-stream" },
    cookie: admin,
    origin: TEST_ORIGIN,
  });
const PACKED = new Uint8Array(gzipSync("a packed suite"));

const tools = () => context.deps.tools as FakeTools;
const isTestRun = ({ command, args }: ToolRequest) =>
  command === "docker" && args.includes("--entrypoint=node");
const testRuns = () => tools().calls.filter(isTestRun);
const builds = () => tools().calls.filter(({ args }) => args[0] === "buildx" && args[1] === "build");

/** Where a folder the container is given is on the server. */
function folderOf({ args }: ToolRequest, target: string): string {
  const mount = args.find((arg) => arg.startsWith("--mount=") && arg.includes(`"target=${target}"`));
  const source = /"source=([^"]*)"/.exec(mount ?? "")?.[1];
  if (source === undefined) {
    throw new Error(`The container is not given ${target}`);
  }
  return source;
}

const inputOf = (request: ToolRequest) =>
  JSON.parse(readFileSync(join(folderOf(request, "/input"), "input.json"), "utf8"));

/** What the scripts of a container do, in place of the simulation. Its input is read before it goes. */
function answerTests(
  answer: (output: string, input: Record<string, unknown>, request: ToolRequest) => ToolResult | undefined,
): void {
  tools().handler = (request) =>
    isTestRun(request)
      ? (answer(folderOf(request, "/output"), inputOf(request), request) ?? { exitCode: 0, tail: [] })
      : undefined;
}

const write = (folder: string, name: string, value: unknown) =>
  writeFileSync(join(folder, name), typeof value === "string" ? value : JSON.stringify(value));

const page = (more: object = {}) => ({
  path: "/",
  device: "desktop",
  url: `${ORIGIN}/`,
  title: "Shop",
  httpStatus: 200,
  durationMs: 312.4,
  problems: [],
  screenshot: null,
  ...more,
});

const suiteTest = (more: object = {}) => ({
  title: "Checkout › pays",
  project: "desktop",
  file: "checkout.spec.ts",
  line: 12,
  status: "passed",
  durationMs: 1200,
  retries: 0,
  errors: [],
  pictures: [],
  ...more,
});

function writeSuite(output: string, results: object, summary: object = {}): void {
  write(output, "suite.json", { playwright: null, skipped: [], problem: null, ...summary });
  write(output, "results.json", {
    version: 1,
    status: "passed",
    total: 1,
    counts: { passed: 1, failed: 0, flaky: 0, skipped: 0 },
    tests: [suiteTest()],
    errors: [],
    ...results,
  });
}

const keptFiles = (id: string) => {
  const folder = join(context.dataDir, "tests", id);
  return existsSync(folder) ? readdirSync(folder).sort() : [];
};

beforeEach(async () => {
  events.length = 0;
  context = await createTestContext();
  admin = await setupAdmin(context.app);
  await api("/projects", "POST", { name: "shop" });
  await api("/projects/shop/services", "POST", { name: "web" });
});

afterEach(async () => {
  await context.close();
});

describe("the checks that are ready to use", () => {
  const point = (more: object = {}) => ({
    code: "nothing-sent-before",
    device: "desktop",
    page: null,
    outcome: "passed",
    reason: null,
    seen: [],
    more: 0,
    pictures: [],
    ...more,
  });
  const answerWith = (points: object[], more: object = {}) =>
    answerTests((output) => {
      write(output, "results.json", { version: 1, problem: null, notes: [], points, ...more });
      return undefined;
    });
  const SIGN_IN = { kind: "sign-in", path: "/login", page: "/account", user: "someone" } as const;

  it("looks at a first visit on both screens, and says each point once it is over", async () => {
    await deployWeb();
    await save({ paths: ["/", "/contact"] });
    let input: Record<string, unknown> = {};
    answerTests((output, given) => {
      input = given;
      write(output, "test-1.png", Buffer.from("89504e470d0a1a0a", "hex").toString("latin1"));
      const points = [
        point({ device: "phone" }),
        point({ device: "phone", code: "asked", outcome: "warned", reason: "no-banner" }),
        point({ code: "asked", outcome: "skipped" }),
        point({ outcome: "failed", reason: "without-consent", seen: ["Tool: t.example.com/c"], more: 2 }),
      ];
      write(output, "results.json", { version: 1, problem: null, notes: [], points });
      return undefined;
    });

    const action = await test({ kind: "first-visit", accept: "Yes", allow: ["Matomo"], justDeployed: true });

    expect(input).toMatchObject({
      origin: ORIGIN,
      paths: ["/", "/contact"],
      devices: ["desktop", "phone"],
      accept: "Yes",
      refuse: null,
      allow: ["Matomo"],
      settleMs: 45_000,
    });
    expect(action).toMatchObject({ type: "service.ready-check", status: "failed" });
    expect(action.error).toContain("Before a choice, nothing is sent to a measurement tool");
    const { latest } = await state();
    expect(latest).toMatchObject({
      kind: "suite",
      check: "first-visit",
      status: "failed",
      counts: { passed: 2, failed: 1, flaky: 0, skipped: 1 },
      warnings: 1,
    });
    // In the order they are read, whichever screen was first to say them.
    expect(latest?.tests.map(({ ready, project }) => `${ready?.code} ${project} ${ready?.outcome}`)).toEqual([
      "nothing-sent-before desktop failed",
      "nothing-sent-before phone passed",
      "asked desktop skipped",
      "asked phone warned",
    ]);
    expect(latest?.tests[0]?.ready).toEqual({
      code: "nothing-sent-before",
      outcome: "failed",
      reason: "without-consent",
      page: null,
      seen: ["Tool: t.example.com/c"],
      more: 2,
    });
  });

  it("never takes what could not be seen for good", async () => {
    await deployWeb();
    answerWith([point(), point({ code: "asked", outcome: "undone", reason: "page-failed" })]);
    const action = await test({ kind: "first-visit" });
    expect(action.status).toBe("failed");
    expect((await state()).latest).toMatchObject({ status: "failed", counts: { passed: 1, failed: 1 } });
  });

  it("is not good when nothing at all was said", async () => {
    await deployWeb();
    answerWith([]);
    expect((await test({ kind: "content-policy" })).status).toBe("failed");
  });

  it("leaves out what is none of its points, whoever wrote it", async () => {
    await deployWeb();
    answerWith([
      point({ code: "has-a-policy" }),
      point({ code: "nothing-sent-before" }),
      { code: 3 },
      null as never,
    ]);
    await test({ kind: "content-policy", paths: ["/"] });
    expect((await state()).latest?.tests.map(({ ready }) => ready?.code)).toEqual(["has-a-policy"]);
  });

  it("writes what it takes to sign in nowhere, whatever a site says back", async () => {
    await deployWeb();
    const [password, secret] = ["correct horse battery", "JBSWY3DPEHPK3PXP"];
    let input: Record<string, unknown> = {};
    answerTests((output, given, request) => {
      input = given;
      const said = `Typed ${password}, with the key ${secret}`;
      request.onLine?.(request.redact?.apply(said) ?? said);
      write(output, "results.json", {
        version: 1,
        problem: null,
        notes: [],
        points: [point({ code: "needs-a-code", seen: [`The site says: ${password} ${secret}`] })],
      });
      return undefined;
    });

    const action = await test({ ...SIGN_IN, password, secret, shows: "Log out", fields: { code: "#otp" } });

    expect(input).toMatchObject({
      user: "someone",
      password,
      secret,
      shows: "Log out",
      fields: { code: "#otp" },
    });
    const kept = JSON.stringify([action, await state(), await api("/actions?limit=50")]);
    for (const hidden of [password, secret]) {
      expect(kept).not.toContain(hidden);
    }
    // Neither in what the container is started with, which the server's list of programs shows.
    expect(testRuns()[0]?.args.join(" ")).not.toContain(password);
    expect(readdirSync(join(context.dataDir, "tmp"))).toEqual([]);
  });

  it("refuses what it could not look at", async () => {
    await deployWeb();
    const wrong = async (body: object) =>
      Object.keys(apiErrorOf(await api(`${WEB}/tests/runs`, "POST", body)).fields ?? {});
    expect(await wrong({ ...SIGN_IN })).toEqual(["password"]);
    expect(await wrong({ ...SIGN_IN, password: "a", secret: "not a key!" })).toEqual(["secret"]);
    expect(await wrong({ kind: "content-policy", policy: "default-src 'self'\nscript-src *" })).toEqual([
      "policy",
    ]);
    expect(await wrong({ kind: "first-visit", paths: ["contact"] })).toEqual(["paths.0"]);
  });

  it("is made up by the panel's own simulation, which fails on an image that is said to be broken", async () => {
    await deployWeb();
    for (const request of [
      { kind: "first-visit" },
      { ...SIGN_IN, password: "a", secret: "JBSWY3DPEHPK3PXP" },
      { kind: "content-policy" },
    ] as StartTestRunRequest[]) {
      expect((await test(request)).status).toBe("succeeded");
      expect((await state()).latest).toMatchObject({
        status: "passed",
        simulated: true,
        check: request.kind,
      });
    }
    await api(`${WEB}/source`, "PUT", { image: "example/site:broken" });
    await run(`${WEB}/deploy`);
    expect((await test({ kind: "content-policy" })).status).toBe("failed");
  });
});

describe("checking the pages of a site", () => {
  it("has nothing to open before the service is deployed, or without a domain", async () => {
    expect(await state()).toEqual({
      pagesUnavailable: "not_deployed",
      suiteUnavailable: "not_deployed",
      hasWorkspace: false,
      address: ORIGIN,
      settings: { paths: ["/"], suiteFolder: null, afterDeploy: false },
      latest: null,
      runs: [],
    });
    expect(await refusal({ kind: "pages" })).toEqual({ status: 409, code: "service_not_deployed" });

    await deployWeb();
    const { domains } = (await api<{ domains: Array<{ id: string }> }>(`${WEB}/domains`)).body;
    await api(`${WEB}/domains/${domains[0]?.id}`, "DELETE");
    expect(await state()).toMatchObject({ pagesUnavailable: "no_domain", address: null });
    expect(await refusal({ kind: "pages" })).toEqual({ status: 409, code: "no_domain" });
  });

  it("says so while nobody has a password for the server's sites", async () => {
    await deployWeb();
    // As a new server is: nobody has said what it is for, so it is protected, and has no user yet.
    seedProtection(context.deps.db, null, new Date(context.deps.now()));
    expect(await state()).toMatchObject({ pagesUnavailable: "locked", suiteUnavailable: null });
    expect(await refusal({ kind: "pages" })).toEqual({ status: 409, code: "site_locked" });

    // What a service lets through without a password can be opened all the same.
    const exempt = { project: "shop", service: "web", kind: "path", value: "/open" };
    const { id } = (await api<{ id: string }>("/server-purpose/allowlist", "POST", exempt)).body;
    expect(await state()).toMatchObject({ pagesUnavailable: null });
    await api(`/server-purpose/allowlist/${id}`, "DELETE");
    expect(await state()).toMatchObject({ pagesUnavailable: "locked" });

    // Choosing what the server is for gives it its first user.
    expect((await api("/server-purpose", "PUT", { purpose: "staging" })).status).toBe(200);
    expect(await state()).toMatchObject({ pagesUnavailable: null });
  });

  it.each([
    ["is held by the panel's server, which passes on every visitor", { direct: false }, true],
    ["is held here, since its name leads here as well", { direct: true }, false],
    [
      "is held here, whatever is passed on of other sites",
      { direct: false, host: "other.example.com" },
      false,
    ],
  ])("knows whether the certificate %s", async (_what, passedOn, isElsewhere) => {
    await deployWeb();
    await save({ paths: ["/"] });
    putSetting(
      context.deps.db,
      RELAY_SETTING,
      {
        certificate: "",
        gated: false,
        hosts: [{ host: new URL(ORIGIN).hostname, wildcard: false, ...passedOn }],
      },
      new Date(),
    );
    let input: Record<string, unknown> = {};
    answerTests((output, given) => {
      input = given;
      write(output, "results.json", { version: 1, notes: [], links: [], pages: [page()] });
      return undefined;
    });

    await test({ kind: "pages" });

    expect(input.certificateElsewhere).toBe(isElsewhere);
  });

  it("opens the pages in a container that can do nothing else", async () => {
    await deployWeb();
    await save({ paths: ["/", "/contact"] });
    let input: Record<string, unknown> = {};
    answerTests((output, given) => {
      input = given;
      write(output, "results.json", { version: 1, notes: [], links: [], pages: [page()] });
      return undefined;
    });

    const action = await test({ kind: "pages" });

    expect(action).toMatchObject({
      status: "succeeded",
      type: "service.pages-check",
      title: "Check the pages of shop/web",
    });
    expect(input).toMatchObject({
      origin: ORIGIN,
      ownHosts: ["shop-web.203.0.113.10.sslip.io"],
      paths: ["/", "/contact"],
      devices: ["desktop", "phone"],
      cookies: [],
      credentials: null,
      settleMs: 0,
    });
    const [started] = testRuns();
    expect(started?.args).toEqual(
      expect.arrayContaining([
        "--rm",
        "--pull=never",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--read-only",
        "--user=1000:1000",
        "--network=opsifier-shop_proxy",
        "--label=opsifier.helper=true",
        testImageName(DEFAULT_PLAYWRIGHT_VERSION),
      ]),
    );
    const options = started?.args.join(" ") ?? "";
    expect(options).toMatch(/--memory=\d+ --memory-swap=\d+ --cpus=\d+ --pids-limit=\d+/);
    expect(options).not.toContain("docker.sock");
    expect(options).not.toContain("--privileged");
    expect(started?.args.filter((arg) => arg.startsWith("--mount="))).toHaveLength(2);
    expect(readdirSync(join(context.dataDir, "tmp"))).toEqual([]);
  });

  it("gives a site the time to show that it was deployed a moment ago, when it is told so", async () => {
    await deployWeb();
    const given: unknown[] = [];
    answerTests((output, { settleMs }) => {
      given.push(settleMs);
      write(output, "results.json", { version: 1, notes: [], links: [], pages: [page()] });
      return undefined;
    });

    await test({ kind: "pages", paths: ["/"], justDeployed: true });
    await test({ kind: "pages", paths: ["/"], justDeployed: false });
    await test({ kind: "pages", paths: ["/"] });

    expect(given).toEqual([45_000, 0, 0]);
  });

  it("gives the container every file the scripts it runs need", async () => {
    await withTestFolder(context.deps, async ({ input }) => {
      const runner = new URL("./runner/", import.meta.url);
      expect(readdirSync(input).sort()).toEqual(readdirSync(runner).sort());
    });
  });

  it("reaches the site through the proxy of this server, whatever its DNS says", async () => {
    await deployWeb();
    const proxy = await context.docker.createPlainContainer({
      name: PROXY_CONTAINER,
      image: "traefik:v3",
      env: [],
      labels: {},
      binds: [],
      ports: [],
      networks: ["opsifier-shop_proxy"],
      stopTimeoutSeconds: 1,
    });
    await context.docker.startContainer(proxy);
    const address = (await context.docker.inspectPlainContainer(PROXY_CONTAINER))?.networks[0]?.address;
    expect(address).toMatch(/^10\./);

    await test({ kind: "pages" });

    expect(testRuns()[0]?.args).toContain(`--add-host=shop-web.203.0.113.10.sslip.io:${address}`);
  });

  it("prepares the browser once", async () => {
    await deployWeb();
    const first = await test({ kind: "pages" });
    const second = await test({ kind: "pages" });

    expect(first.log).toContain("Preparing Chromium");
    expect(second.log).not.toContain("Preparing Chromium");
    expect(builds()).toHaveLength(1);
    expect(builds()[0]?.args).toContain(`--tag=${testImageName(DEFAULT_PLAYWRIGHT_VERSION)}`);
  });

  describe("on the disk", () => {
    const layer = (
      id: string,
      second: number,
      changes: Partial<BuildCacheRecord> = {},
    ): BuildCacheRecord => ({
      id,
      sizeBytes: 1,
      inUse: false,
      // Docker says so of whatever an image has too, even where it holds each of them twice.
      shared: true,
      description: "",
      createdAt: `2026-12-16T18:41:5${second}.230000000Z`,
      lastUsedAt: null,
      ...changes,
    });
    const theirs = layer("theirs", 0, { shared: false });

    beforeEach(async () => {
      await deployWeb();
      context.docker.disk = { ...context.docker.disk, buildCache: [theirs] };
      context.docker.builtOn
        .set("packages", "node")
        .set("playwright", "packages")
        .set("browser", "playwright");
      tools().handler = ({ args }) => {
        if (args[0] === "buildx" && args[1] === "build") {
          const { buildCache } = context.docker.disk;
          context.docker.disk = {
            ...context.docker.disk,
            buildCache: [
              ...buildCache,
              layer("playwright", 3),
              layer("node", 1),
              layer("browser", 4),
              layer("packages", 2),
              layer("another-build", 4, { shared: false, inUse: true }),
            ],
          };
        }
        return undefined;
      };
    });

    const cached = () => context.docker.disk.buildCache.map(({ id }) => id);

    it("leaves no second copy of the browser", async () => {
      expect((await test({ kind: "pages" })).status).toBe("succeeded");

      expect(cached()).toEqual(["theirs", "another-build"]);
    });

    it("leaves the next version something to start from, where that takes no room", async () => {
      context.docker.engine = { ...context.docker.engine, containerdImages: false };

      expect((await test({ kind: "pages" })).status).toBe("succeeded");

      expect(cached()).toHaveLength(6);
      const { body } = await api<CleanupPreview>("/server/docker/cleanup/builder");
      expect(body).toMatchObject({ items: [], foreignCount: 1 });
      expect(body.retained).toHaveLength(5);
    });
  });

  it("keeps what it found, with the pictures, and fails when a page does", async () => {
    await deployWeb();
    answerTests((output) => {
      write(output, "page-1.jpg", "one");
      write(output, "page-2.jpg", "two");
      write(output, "results.json", {
        version: 1,
        notes: [{ code: "certificate", detail: "CERT_HAS_EXPIRED" }],
        links: ["/about", "/about", "//elsewhere.example"],
        pages: [
          page({
            screenshot: "page-1.jpg",
            problems: [
              {
                level: "warning",
                code: "broken-image",
                detail: null,
                url: "/logo.png",
                status: null,
                count: 2,
              },
            ],
          }),
          page({
            path: "/old",
            device: "phone",
            httpStatus: 404,
            screenshot: "page-2.jpg",
            problems: [
              { level: "error", code: "http-status", detail: null, url: null, status: 404, count: 1 },
            ],
          }),
        ],
      });
      return undefined;
    });

    const action = await test({ kind: "pages", paths: ["/", "/old"] });

    expect(action).toMatchObject({ status: "failed", error: "1 of 2 pages failed." });
    const { latest, runs } = await state();
    expect(runs).toHaveLength(1);
    expect(latest).toMatchObject({
      id: action.id,
      actionId: action.id,
      kind: "pages",
      status: "failed",
      counts: { passed: 1, failed: 1, flaky: 0, skipped: 0 },
      warnings: 1,
      address: ORIGIN,
      notes: [{ code: "certificate", detail: "CERT_HAS_EXPIRED" }],
      links: ["/about"],
    });
    expect(
      latest?.tests.map(({ title, project, status, durationMs }) => [title, project, status, durationMs]),
    ).toEqual([
      ["/", "desktop", "passed", 312],
      ["/old", "phone", "failed", 312],
    ]);
    expect(latest?.tests[0]?.pictures).toEqual([{ file: "page-1.jpg", name: "" }]);
    expect(keptFiles(action.id)).toEqual(["page-1.jpg", "page-2.jpg"]);

    const picture = await api<string>(`${WEB}/tests/runs/${action.id}/files/page-2.jpg`);
    expect(picture.status).toBe(200);
    expect(picture.headers.get("content-type")).toBe("image/jpeg");
    expect(picture.headers.get("x-content-type-options")).toBe("nosniff");
    expect(picture.body).toBe("two");
  });

  it("counts a page and its warnings once, whatever the number of screens", async () => {
    await deployWeb();
    const asset = {
      level: "warning",
      code: "request-failed",
      detail: "net::ERR_FAILED https://user:hunter2hunter2@cdn.example/app.js",
      url: "https://user:hunter2hunter2@cdn.example/app.js",
      status: null,
      count: 1,
    };
    const wide = { level: "warning", code: "wide-page", detail: "24", url: null, status: null, count: 1 };
    answerTests((output) => {
      write(output, "results.json", {
        version: 1,
        notes: [],
        links: [],
        pages: [page({ problems: [asset] }), page({ device: "phone", problems: [asset, wide] })],
      });
      return undefined;
    });

    const action = await test({ kind: "pages" });

    expect(action.status).toBe("succeeded");
    expect(action.log).toContain("1 page opened without an error. 2 warnings.");
    const { latest } = await state();
    expect(latest).toMatchObject({ counts: { passed: 2 }, warnings: 2 });
    // An address can hold a password, and everybody who sees the tab would read it.
    expect(JSON.stringify(latest)).not.toContain("hunter2");
    expect(latest?.tests[0]?.problems[0]?.url).toBe("https://[redacted]@cdn.example/app.js");
  });

  it("fails without a run when the browser gives nothing to read", async () => {
    await deployWeb();
    for (const left of [undefined, "not json", { pages: [] }, { pages: "none" }]) {
      answerTests((output) => {
        if (left !== undefined) {
          write(output, "results.json", left);
        }
        return { exitCode: 133, tail: ["", "browserType.launch: Target closed"] };
      });
      const action = await test({ kind: "pages" });
      expect(action.status).toBe("failed");
      expect(action.error).toContain("exit code 133");
      expect(action.error).toContain("Target closed");
    }
    expect((await state()).runs).toEqual([]);
  });

  it("says why the browser did not start, in its own words", async () => {
    await deployWeb();
    answerTests((output) => {
      write(output, "results.json", { pages: [], problem: "libnss3.so: cannot open shared object file" });
      return { exitCode: 1, tail: ["a long trail"] };
    });

    const action = await test({ kind: "pages" });

    expect(action.error).toBe(
      "The browser could not open a page. libnss3.so: cannot open shared object file",
    );
    expect((await state()).runs).toEqual([]);
  });

  it.each([
    [
      { problem: "The browser closed while a page was open." },
      1,
      "The browser closed while a page was open.",
    ],
    [{}, 137, "The browser did not see every page (stopped by the server, most likely for lack of memory)."],
  ])("never passes a check that was cut short: %o", async (left, exitCode, problem) => {
    await deployWeb();
    await save({ paths: ["/", "/heavy"], afterDeploy: true });
    answerTests((output) => {
      write(output, "results.json", { pages: [page()], ...left });
      return { exitCode, tail: [] };
    });

    const action = await test({ kind: "pages" });

    expect(action).toMatchObject({
      status: "failed",
      error: `The check stopped before its end. ${problem}`,
    });
    // The page it did see is kept, with what stopped the check.
    expect((await state()).latest).toMatchObject({
      id: action.id,
      status: "failed",
      counts: { passed: 1, failed: 0 },
      errors: [problem],
    });
  });

  it("brings the passwords a visitor would be asked for, and shows them nowhere", async () => {
    await deployWeb();
    const password = "a long and fake secret";
    await api(`${WEB}/basic-auth`, "POST", { username: "probeuser", password });
    expect((await api("/server-purpose", "PUT", { purpose: "staging" })).status).toBe(200);
    let input: Record<string, unknown> = {};
    answerTests((output, given) => {
      input = given;
      write(output, "results.json", { version: 1, notes: [], links: [], pages: [page()] });
      return undefined;
    });

    const action = await test({ kind: "pages" });

    expect(input.credentials).toEqual({ username: "probeuser", password });
    const cookies = input.cookies as Array<{ name: string; value: string; url: string }>;
    expect(cookies).toEqual([{ name: "opsifier_gate", value: expect.any(String), url: ORIGIN }]);
    const token = cookies[0]?.value ?? "";
    expect(token.length).toBeGreaterThan(20);
    for (const text of [
      action.log,
      ...testRuns().flatMap(({ args, env }) => [...args, ...Object.values(env)]),
    ]) {
      expect(text).not.toContain(password);
      expect(text).not.toContain(token);
    }
  });

  it("never opens another site", async () => {
    await deployWeb();
    for (const path of [
      "//evil.example",
      "https://evil.example",
      "/\\evil.example",
      "contact",
      "/a b",
      "/a#b",
    ]) {
      expect(await refusal({ kind: "pages", paths: [path] })).toEqual({
        status: 400,
        code: "validation_failed",
      });
    }
    expect((await save({ paths: ["/", "/"] })).status).toBe(400);
    expect((await save({ paths: [] })).status).toBe(400);
  });

  it("keeps the last runs, and the files of no other", async () => {
    await deployWeb();
    const ids: string[] = [];
    for (let count = 0; count < KEPT_TEST_RUNS + 2; count += 1) {
      // Two at a time begin at the same moment: the one kept last is still the newest.
      context.advance(count % 2 === 0 ? 1000 : 0);
      ids.push((await test({ kind: "pages" })).id);
    }
    const { runs, latest } = await state();
    expect(runs.map(({ id }) => id)).toEqual(ids.slice(2).reverse());
    expect(latest?.id).toBe(ids.at(-1));
    expect(readdirSync(join(context.dataDir, "tests")).sort()).toEqual(
      ["CACHEDIR.TAG", ...ids.slice(2)].sort(),
    );
    const gone = await api(`${WEB}/tests/runs/${ids[0]}`);
    expect(gone.status).toBe(404);
    expect((await api<TestRunDetail>(`${WEB}/tests/runs/${ids[5]}`)).body.tests).toHaveLength(2);
  });

  it("gives the files of a run to whoever asks for that run only", async () => {
    await api("/projects/shop/services", "POST", { name: "other" });
    await deployWeb();
    const { id } = await test({ kind: "pages" });
    const file = (path: string) => api(`${path}/tests/runs/${id}/files/page-1.png`);

    expect((await context.app.request(`/api/v1${WEB}/tests/runs/${id}/files/page-1.png`)).status).toBe(401);
    expect((await file("/projects/shop/services/other")).status).toBe(404);
    for (const name of ["page-9.png", "input.json", "..%2f..%2fopsifier.db", "CACHEDIR.TAG"]) {
      const answer = await api(`${WEB}/tests/runs/${id}/files/${name}`);
      expect([400, 404]).toContain(answer.status);
    }
  });

  it("checks the pages again after a deployment, when it is asked to, and says when one fails", async () => {
    await deployWeb();
    expect((await state()).runs).toEqual([]);
    expect((await save({ afterDeploy: true, paths: ["/missing"] })).status).toBe(200);

    await run(`${WEB}/deploy`, { force: true });
    await vi.waitFor(async () => expect((await state()).runs).toHaveLength(1));

    const { latest } = await state();
    const action = await waitForAction(latest?.id ?? "");
    expect(action).toMatchObject({ origin: "system", originDetail: "After a deployment", status: "failed" });
    expect(events).toEqual([
      {
        id: `tests-failed:${action.id}`,
        name: "testsFailed",
        title: "The pages of shop/web have a problem",
        body: "1 of 1 page failed. /missing",
      },
    ]);

    // Somebody who starts a check is there to see how it ends.
    await test({ kind: "pages" });
    expect(events).toHaveLength(1);
  });

  it("says it for a node too, which has nobody to tell", async () => {
    const at = new Date(context.deps.now());
    const onFront = (id: string, change: Partial<Parameters<typeof context.deps.actions.mirror>[1]>) =>
      context.deps.actions.mirror("front", {
        id,
        type: "service.pages-check",
        title: "Check the pages of shop/web",
        status: "failed",
        projectName: "shop",
        serviceName: "web",
        actorEmail: null,
        origin: "system",
        originDetail: "After a deployment",
        hasLog: true,
        logTruncated: false,
        phase: null,
        error: "1 of 1 page failed.",
        createdAt: at,
        startedAt: at,
        finishedAt: at,
        ...change,
      });
    onFront("asked-by-somebody", { origin: "session" });
    onFront("went-well", { status: "succeeded", error: null });
    onFront("another-kind", { type: "service.deploy" });
    onFront("cut-short", { error: "The panel shut down while this action was running." });
    onFront("of-a-project-unknown-here", { projectName: null, serviceName: null });
    expect(events).toEqual([]);

    onFront("after-a-deployment", { status: "running", error: null, finishedAt: null });
    onFront("after-a-deployment", {});
    // The node says it again once it is back.
    onFront("after-a-deployment", {});
    expect(events).toEqual([
      {
        id: "tests-failed:after-a-deployment",
        name: "testsFailed",
        title: "The pages of shop/web have a problem",
        body: "1 of 1 page failed.",
      },
    ]);
  });

  it("follows a service to its new name, and leaves with it", async () => {
    await deployWeb();
    await save({ paths: ["/contact"] });
    const { id } = await test({ kind: "pages" });
    await run(`${WEB}/stop`);

    expect((await api(`${WEB}/rename`, "POST", { projectName: "shop", name: "site" })).status).toBe(200);
    const SITE = "/projects/shop/services/site";
    expect(await state(SITE)).toMatchObject({ settings: { paths: ["/contact"] }, runs: [{ id }] });

    const copy = await run("/projects/shop/duplicate", { name: "stage", data: "none", deploy: false });
    expect(copy.status).toBe("succeeded");
    expect(await state("/projects/stage/services/site")).toMatchObject({
      settings: { paths: ["/contact"] },
      runs: [],
    });

    expect(keptFiles(id)).toHaveLength(2);
    expect((await run(SITE, { confirm: "site" }, "DELETE")).status).toBe("succeeded");
    await vi.waitFor(() => expect(keptFiles(id)).toEqual([]));
  });
});

describe("running a suite that is sent", () => {
  const start = async (more: object = {}) => {
    const { id } = (await send(PACKED)).body;
    return test({ kind: "suite", upload: id, ...more });
  };

  it("takes a suite for an app, which has no workspace of its own", async () => {
    await deployWeb();
    expect(await refusal({ kind: "suite" })).toEqual({ status: 400, code: "suite_missing" });
    expect((await save({ suiteFolder: "e2e" })).status).toBe(400);
    expect((await send("not an archive")).status).toBe(400);
    expect((await send("")).status).toBe(400);

    const sent = await send(PACKED);
    expect(sent.status).toBe(201);
    expect(sent.body).toEqual({
      id: expect.any(String),
      sizeBytes: PACKED.length,
      expiresAt: expect.any(String),
    });
  });

  it("runs it beside the service, once, and removes it", async () => {
    await deployWeb();
    let input: Record<string, unknown> = {};
    let archive = "";
    answerTests((output, given, request) => {
      input = given;
      archive = folderOf(request, "/suite.tar.gz");
      expect(new Uint8Array(readFileSync(archive))).toEqual(PACKED);
      writeSuite(output, {});
      return undefined;
    });
    const { id } = (await send(PACKED)).body;

    const action = await test({ kind: "suite", upload: id, playwright: "1.58.0", projects: ["desktop"] });

    expect(action).toMatchObject({
      status: "succeeded",
      type: "service.tests-run",
      title: "Run the tests of shop/web",
    });
    expect(input).toMatchObject({
      root: "/workspace",
      archive: "/suite.tar.gz",
      folder: ".",
      playwright: "1.58.0",
      projects: ["desktop"],
      grep: null,
      files: [],
      trace: false,
      env: {
        BASE_URL: "http://localhost",
        PLAYWRIGHT_TEST_BASE_URL: "http://localhost",
        OPSIFIER_PUBLIC_URL: ORIGIN,
      },
    });
    const [started] = testRuns();
    expect(started?.args.find((arg) => arg.startsWith("--network="))).toMatch(/^--network=container:.+/);
    expect(started?.args).toContain(testImageName("1.58.0"));
    expect(started?.args.filter((arg) => arg.startsWith("--mount="))).toHaveLength(3);
    await vi.waitFor(() => expect(existsSync(archive)).toBe(false));
    expect((await state()).latest).toMatchObject({
      kind: "suite",
      sent: true,
      folder: ".",
      playwright: "1.58.0",
      address: "http://localhost",
    });
    expect(await refusal({ kind: "suite", upload: id })).toEqual({ status: 404, code: "not_found" });
  });

  it("takes no option for the name of a file", async () => {
    await deployWeb();
    const { id } = (await send(PACKED)).body;
    const withFile = (file: string) => refusal({ kind: "suite", upload: id, files: ["home.spec.ts", file] });
    expect(await withFile("--pass-with-no-tests")).toEqual({ status: 400, code: "validation_failed" });
    expect(testRuns()).toEqual([]);
    let input: Record<string, unknown> = {};
    answerTests((output, given) => {
      input = given;
      writeSuite(output, {});
      return undefined;
    });
    await test({ kind: "suite", upload: id, files: ["./-home.spec.ts"] });
    expect(input).toMatchObject({ files: ["./-home.spec.ts"] });
    // Only a check that was promised some files says which ones may run.
    expect(input).not.toHaveProperty("only");
  });

  it("gives a suite to the service it was sent for, and to no other", async () => {
    await api("/projects/shop/services", "POST", { name: "other" });
    await deployWeb();
    await deployWeb("/projects/shop/services/other");
    const { id } = (await send(PACKED)).body;
    expect(await refusal({ kind: "suite", upload: id }, "/projects/shop/services/other")).toEqual({
      status: 404,
      code: "not_found",
    });
    expect((await test({ kind: "suite", upload: id })).status).toBe("failed");
  });

  it("goes through the domain when asked to, with what a protected server wants", async () => {
    await deployWeb();
    expect((await api("/server-purpose", "PUT", { purpose: "staging" })).status).toBe(200);
    let stored: { cookies: Array<{ name: string; domain: string; secure: boolean }> } = { cookies: [] };
    let input: Record<string, unknown> = {};
    answerTests((output, given, request) => {
      input = given;
      stored = JSON.parse(readFileSync(join(folderOf(request, "/input"), "storage-state.json"), "utf8"));
      writeSuite(output, {});
      return undefined;
    });

    await start({ address: "public" });

    expect(input.env).toEqual({
      BASE_URL: ORIGIN,
      PLAYWRIGHT_TEST_BASE_URL: ORIGIN,
      OPSIFIER_PUBLIC_URL: ORIGIN,
      OPSIFIER_STORAGE_STATE: "/input/storage-state.json",
    });
    expect(stored.cookies).toEqual([
      expect.objectContaining({
        name: "opsifier_gate",
        domain: "shop-web.203.0.113.10.sslip.io",
        secure: true,
      }),
    ]);
    expect(testRuns()[0]?.args).toContain("--network=opsifier-shop_proxy");
  });

  it("keeps the report, the pictures and the errors of a failure, and no secret of the run", async () => {
    await deployWeb();
    const secret = "sk_test_made_up_for_this_run";
    answerTests((output, _input, request) => {
      request.onLine?.(request.redact?.apply(`Paying with ${secret}`) ?? "");
      write(output, "report.tar.gz", "report");
      write(output, "test-1.png", "picture");
      writeSuite(output, {
        status: "failed",
        total: 4,
        counts: { passed: 1, failed: 1, flaky: 1, skipped: 1 },
        tests: [
          suiteTest({
            status: "failed",
            errors: [`Error: expected\u001b[31m 200\u001b[39m\u0007\n  but ${secret} was refused`],
            pictures: [{ file: "test-1.png", name: "screenshot" }],
          }),
          suiteTest({ project: "phone", status: "flaky", retries: 1 }),
          suiteTest({ title: "Home", status: "skipped", durationMs: null }),
          suiteTest({ title: "Cart" }),
        ],
      });
      return { exitCode: 1, tail: [] };
    });

    const action = await start({ env: { PAYMENT_KEY: secret } });

    expect(action).toMatchObject({ status: "failed", error: "1 of 4 tests failed." });
    expect(action.log).toContain("1 passed, 1 failed, 1 passed after another try, 1 skipped.");
    expect(action.log).not.toContain(secret);
    const { latest } = await state();
    expect(latest).toMatchObject({ status: "failed", reportBytes: 6, omitted: 0 });
    expect(latest?.tests[0]?.errors[0]).toMatch(/^Error: expected 200 ?\n {2}but .* was refused$/);
    expect(JSON.stringify(latest)).not.toContain(secret);
    expect(keptFiles(action.id)).toEqual(["report.tar.gz", "test-1.png"]);

    const report = await api(`${WEB}/tests/runs/${action.id}/files/report.tar.gz`);
    expect(report.headers.get("content-type")).toBe("application/gzip");
    expect(report.headers.get("content-disposition")).toBe('attachment; filename="web-report.tar.gz"');
  });

  it("follows no link a suite leaves, and keeps nothing under another name", async () => {
    await deployWeb();
    const secret = join(context.dataDir, "elsewhere.txt");
    writeFileSync(secret, "a file of the server");
    answerTests((output) => {
      symlinkSync(secret, join(output, "report.tar.gz"));
      symlinkSync(secret, join(output, "test-1.png"));
      mkdirSync(join(output, "test-2.png"));
      write(output, "notes.txt", "kept by nobody");
      write(output, "test-3.png", "a picture");
      writeSuite(output, {
        tests: [
          suiteTest({
            pictures: [
              "test-1.png",
              "test-2.png",
              "../input/input.json",
              "notes.txt",
              "test-3.png",
              "test-3.png",
            ].map((file) => ({ file, name: "x" })),
          }),
        ],
      });
      return undefined;
    });

    const action = await start();

    expect(action.status).toBe("succeeded");
    const { latest } = await state();
    expect(latest?.tests[0]?.pictures).toEqual([{ file: "test-3.png", name: "x" }]);
    expect(latest?.reportBytes).toBeNull();
    expect(keptFiles(action.id)).toEqual(["test-3.png"]);
  });

  it("reads results that are links or nonsense as no results at all", async () => {
    await deployWeb();
    writeFileSync(join(context.dataDir, "made-up.json"), JSON.stringify({ problem: null, skipped: [] }));
    answerTests((output) => {
      symlinkSync(join(context.dataDir, "made-up.json"), join(output, "suite.json"));
      return { exitCode: 1, tail: ["node: bad option"] };
    });
    const action = await start();
    expect(action.status).toBe("failed");
    expect(action.error).toContain("node: bad option");
    expect((await state()).runs).toEqual([]);
  });

  it.each([
    ["no-tests", null, "No test of the suite matches what was asked."],
    ["no-tests", "absent.spec.ts", "No test of the suite is in a file that matches absent.spec.ts."],
    ["dash-file", "--list", "--list begins with a dash, as an option does."],
    ["other-files", "pay.spec.ts", "would also run pay.spec.ts, which this check was not promised."],
    ["install-failed", "npm error 404 left-pad", "packages could not be installed. npm error 404 left-pad"],
    ["no-folder", "e2e", "There is no folder named e2e in what was sent."],
    ["no-chromium", "firefox", "asks for a browser the panel doesn't have (firefox)"],
    ["unreadable-suite", "SyntaxError: Unexpected token", "SyntaxError: Unexpected token"],
    [
      "unreadable-suite",
      "SyntaxError: a.ts: Unexpected token (2:0)\n    at parse (/node_modules/x.js:1:2)\n    at load",
      "Playwright could not read the suite. SyntaxError: a.ts: Unexpected token (2:0)",
    ],
    ["something-new", "surprise", "could not be started. surprise"],
  ])("says why a suite did not run: %s", async (code, detail, message) => {
    await deployWeb();
    answerTests((output) => {
      write(output, "suite.json", { playwright: null, skipped: [], problem: { code, detail } });
      return { exitCode: 1, tail: [] };
    });
    const action = await start();
    expect(action.status).toBe("failed");
    expect(action.error).toContain(message);
    expect(action.error).not.toContain("    at ");
    expect((await state()).runs).toEqual([]);
  });

  it("starts again with the version the suite turns out to use", async () => {
    await deployWeb();
    const versions: unknown[] = [];
    answerTests((output, { playwright }) => {
      versions.push(playwright);
      if (playwright === "1.55.1") {
        writeSuite(output, {});
      } else {
        write(output, "suite.json", {
          skipped: [],
          problem: { code: "playwright-version", detail: "1.55.1" },
        });
      }
      return undefined;
    });
    expect((await start()).status).toBe("succeeded");
    expect(versions).toEqual([DEFAULT_PLAYWRIGHT_VERSION, "1.55.1"]);
    expect((await state()).latest?.playwright).toBe("1.55.1");

    answerTests((output) => {
      write(output, "suite.json", { skipped: [], problem: { code: "playwright-version", detail: "1.12.0" } });
      return undefined;
    });
    expect((await start()).error).toContain("uses Playwright 1.12.0, which the panel can't run");
  });

  it("says what was left out, and what stopped the suite outside its tests", async () => {
    await deployWeb();
    answerTests((output) => {
      writeSuite(
        output,
        {
          status: "timedout",
          total: 9,
          errors: ["Error: global setup failed\n    at setup.ts:3"],
          counts: { passed: 1, failed: 0, flaky: 0, skipped: 0 },
        },
        { skipped: [{ name: "Desktop Firefox", browser: "firefox" }] },
      );
      return { exitCode: 1, tail: [] };
    });
    const action = await start();
    expect(action).toMatchObject({
      status: "failed",
      error: "The suite did not end well. Error: global setup failed",
    });
    expect((await state()).latest?.notes).toEqual([
      { code: "browser-missing", detail: "Desktop Firefox (firefox)" },
      { code: "out-of-time", detail: "8" },
    ]);
  });
});

describe("running the suite of a box", () => {
  it("finds the suites of its workspace", async () => {
    await deployBox();
    expect((await api<WorkspaceSuites>(`${BOX}/tests/suites`)).body).toEqual({
      suites: [{ folder: "tests/e2e", config: "playwright.config.ts" }],
    });
    expect((await api(`${WEB}/tests/suites`)).status).toBe(404);
    expect(await state(BOX)).toMatchObject({ hasWorkspace: true, suiteUnavailable: null });

    const answer = context.docker.execHandler;
    context.docker.execHandler = (options: ExecOptions) =>
      options.command[5] === "find"
        ? {
            output: [
              "./a/b/playwright.config.js",
              "./playwright.config.mts",
              "./old/playwright.config.ts.bak",
              "./a/$(id)/playwright.config.ts",
              "",
            ].join("\0"),
            exitCode: 0,
          }
        : answer?.(options);
    const { suites } = (await api<WorkspaceSuites>(`${BOX}/tests/suites`)).body;
    expect(suites[0]).toEqual({ folder: ".", config: "playwright.config.mts" });
    expect(suites.map(({ config }) => config)).not.toContain("playwright.config.ts.bak");
  });

  it("runs the one it is set to, in the workspace, with the box's own variables", async () => {
    await deployBox();
    await api(`${BOX}/environment`, "PUT", {
      env: "API_TOKEN=made-up-token-of-the-box\nNODE_OPTIONS=--inspect",
    });
    expect((await run(`${BOX}/deploy`)).status).toBe("succeeded");
    expect((await save({ suiteFolder: "tests/e2e" }, BOX)).status).toBe(200);
    let input: Record<string, unknown> = {};
    answerTests((output, given, request) => {
      input = given;
      request.onLine?.("token made-up-token-of-the-box");
      writeSuite(output, {});
      return undefined;
    });

    const action = await test({ kind: "suite", env: { BASE_URL: "http://localhost:4000" } }, BOX);

    expect(action.status).toBe("succeeded");
    expect(input).toMatchObject({ archive: null, folder: "tests/e2e", root: "/workspace" });
    const env = input.env as Record<string, string>;
    expect(env.BASE_URL).toBe("http://localhost:4000");
    expect(env).not.toHaveProperty("NODE_OPTIONS");
    expect(action.log).not.toContain("made-up-token-of-the-box");
    expect(folderOf(testRuns()[0] as ToolRequest, "/workspace")).toContain(join("shop", "dev"));
    expect((await state(BOX)).latest).toMatchObject({ folder: "tests/e2e", sent: false });
  });

  it("needs the box to run", async () => {
    await deployBox();
    await run(`${BOX}/stop`);
    expect(await refusal({ kind: "suite" }, BOX)).toEqual({ status: 409, code: "box_not_running" });
    expect((await api(`${BOX}/tests/suites`)).status).toBe(409);
  });
});

describe("who may test a service", () => {
  it("leaves a suite to administrators on a service that reaches the server", async () => {
    await deployWeb();
    await api(`${WEB}/storage/mounts`, "POST", {
      type: "bind",
      hostPath: "/srv/shared",
      mountPath: "/shared",
      acknowledgeRisk: true,
    });
    const operator = as(
      await signInMember(context.app, admin, "op@example.com", [{ project: "shop", role: "operator" }]),
    );

    const seen = await operator<ServiceTests>(`${WEB}/tests`);
    expect(seen.body).toMatchObject({ pagesUnavailable: null, suiteUnavailable: "administrators_only" });
    const refused = await operator(`${WEB}/tests/runs`, "POST", { kind: "suite", upload: "x" });
    expect(refused.status).toBe(403);
    expect((await state()).suiteUnavailable).toBeNull();

    const pages = await operator<ActionEntry>(`${WEB}/tests/runs`, "POST", { kind: "pages" });
    expect(pages.status).toBe(202);
    await waitForAction(pages.body.id);
  });

  it("keeps a project's tests from those who are not of the project", async () => {
    await deployWeb();
    await api("/projects", "POST", { name: "else" });
    const stranger = as(
      await signInMember(context.app, admin, "else@example.com", [{ project: "else", role: "maintainer" }]),
    );
    for (const [path, method] of [
      [`${WEB}/tests`, "GET"],
      [`${WEB}/tests/settings`, "PUT"],
      [`${WEB}/tests/runs`, "POST"],
      [`${WEB}/tests/suites`, "GET"],
    ] as const) {
      expect([403, 404]).toContain((await stranger(path, method, method === "GET" ? undefined : {})).status);
    }
  });
});

describe("one browser at a time", () => {
  it("waits for the tests of another service, and can be cancelled meanwhile", async () => {
    await api("/projects/shop/services", "POST", { name: "other" });
    await deployWeb();
    await deployWeb("/projects/shop/services/other");
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    tools().handler = async (request) => {
      if (isTestRun(request)) {
        await held;
      }
      return undefined;
    };
    const first = await api<ActionEntry>(`${WEB}/tests/runs`, "POST", { kind: "pages" });
    await vi.waitFor(() => expect(testRuns()).toHaveLength(1));
    const second = await api<ActionEntry>("/projects/shop/services/other/tests/runs", "POST", {
      kind: "pages",
    });
    await vi.waitFor(async () => {
      const { body } = await api<{ log: string }>(`/actions/${second.body.id}`);
      expect(body.log).toContain("Waiting for the tests of another service to finish.");
    });

    expect((await api(`/actions/${second.body.id}/cancel`, "POST")).status).toBeLessThan(300);
    expect((await waitForAction(second.body.id)).status).toBe("cancelled");
    expect(testRuns()).toHaveLength(1);
    release();
    expect((await waitForAction(first.body.id)).status).toBe("succeeded");
  });

  it("removes the container of a run that is cancelled", async () => {
    await deployWeb();
    tools().handler = (request) =>
      isTestRun(request)
        ? new Promise<ToolResult>((_resolve, reject) => {
            request.signal?.addEventListener("abort", () => reject(request.signal?.reason));
          })
        : undefined;
    const { id } = (await api<ActionEntry>(`${WEB}/tests/runs`, "POST", { kind: "pages" })).body;
    await vi.waitFor(() => expect(testRuns()).toHaveLength(1));
    const name = testRuns()[0]
      ?.args.find((arg) => arg.startsWith("--name="))
      ?.slice("--name=".length);

    await api(`/actions/${id}/cancel`, "POST");

    expect((await waitForAction(id)).status).toBe("cancelled");
    expect(tools().calls.map(({ args }) => args.join(" "))).toContain(`rm --force ${name}`);
    expect((await state()).runs).toEqual([]);
  });
});
