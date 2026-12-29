import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ActionEntry, AttackWatch as View } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { PROXY_CONTAINER } from "../../bootstrap/proxy-container";
import { sessions } from "../../core/db/schema";
import {
  apiErrorOf,
  call,
  createTestContext,
  setupAdmin,
  signInMember,
  TEST_ORIGIN,
  type TestContext,
} from "../../testing/harness";
import { registryRouteName } from "../services/compile/registry";
import { listOf } from "./addresses";
import { kindOf, readAlerts, siteOf } from "./alerts";
import { NO_RULES } from "./engine";
import { ENGINE_CONTAINER, ENGINE_IMAGE } from "./names";
import { readTextVisit, readVisit, VisitLog } from "./visits";
import { attackWatchOf } from "./watch";

const DAY_MS = 86_400_000;

const visit = (
  client: string,
  path: string,
  { account = "-", router = "https-shop_web-0@file", sentTo = "http://shop_web:80/" } = {},
) =>
  `${client} - ${account} [27/Dec/2026:14:54:51 +0000] "GET ${path} HTTP/2.0" 404 19 "-" "-" 7 "${router}" "${sentTo}" 3ms`;
/** The same as CrowdSec gets it. */
const handedOver = (client: string, path: string) => visit(client, path, { sentTo: "-" });
/** The same from a proxy that writes JSON. */
const jsonVisit = (
  client: string,
  path: string,
  { account = "-", router = "https-shop_web-0@file", sentTo = "http://shop_web:80/" } = {},
) =>
  JSON.stringify({
    ClientHost: client,
    ClientUsername: account,
    DownstreamContentSize: 19,
    DownstreamStatus: 404,
    Duration: 3_000_000,
    RequestCount: 7,
    RequestMethod: "GET",
    RequestPath: path,
    RequestProtocol: "HTTP/2.0",
    RouterName: router,
    ServiceURL: sentTo,
    StartUTC: "2026-12-27T14:54:51.721865707Z",
    level: "info",
    msg: "",
  });

const alert = (over: Record<string, unknown> = {}, paths: string[] = ["/.env?token=hunter2"]) => ({
  id: 1,
  scenario: "crowdsecurity/http-sensitive-files",
  created_at: new Date().toISOString(),
  remediation: true,
  source: { scope: "Ip", value: "203.0.113.7", cn: "FR", as_name: "Example Hosting" },
  events: paths.map((path) => ({
    meta: [
      { key: "http_path", value: path },
      { key: "traefik_router_name", value: "https-shop_web-0@file" },
    ],
  })),
  ...over,
});

describe.each([
  { format: "JSON", written: jsonVisit, read: readVisit },
  { format: "text", written: visit, read: readTextVisit },
])("a line of the proxy's log, in $format", ({ written, read }) => {
  const none = listOf([]);

  it("keeps the visit, and nothing of who signed in", () => {
    expect(read(written("203.0.113.7", "/a", { account: "ada" }), none)).toBe(
      handedOver("203.0.113.7", "/a"),
    );
  });

  it("leaves out where it was sent inside, which CrowdSec would refuse the whole visit for", () => {
    for (const sentTo of ["http://shop_web:80/", "http://10.0.1.5:80", "-"]) {
      expect(read(written("203.0.113.7", "/a", { sentTo }), none)).toMatch(
        / 7 "https-shop_web-0@file" "-" 3ms$/,
      );
    }
  });

  it("leaves out what an image registry is asked for, and nothing else at its address", () => {
    const layer = `/v2/team/site/blobs/sha256:${"a".repeat(64)}`;
    for (const name of ["http-tools_images-0", "https-tools_images-12", "relayed-https-tools_images-0"]) {
      const router = `${registryRouteName(name)}@file`;
      expect(read(written("203.0.113.7", layer, { router }), none)).toBeNull();
    }
    // What no route takes, and a service that is only called so.
    for (const router of ["-", "https-tools_registry-0@file", "https-registry_registry-1@file"]) {
      expect(read(written("203.0.113.7", "/.env", { router }), none)).toMatch(
        / "GET \/\.env HTTP\/2\.0" 404 /,
      );
    }
  });

  it("leaves out what is no visit", () => {
    expect(read('time="2026-12-27T14:54:51Z" level=error msg="no route"', none)).toBeNull();
    expect(read(written("not an address", "/a"), none)).toBeNull();
  });

  it("takes the nearest address no proxy of ours has, never the one a visitor claims", () => {
    const chain = "198.51.100.1, 203.0.113.7, 192.0.2.10";
    expect(read(written(chain, "/a"), listOf(["192.0.2.0/24"]))).toBe(handedOver("203.0.113.7", "/a"));
    expect(read(written(chain, "/a"), none)).toBe(handedOver("192.0.2.10", "/a"));
    expect(read(written("192.0.2.11, 192.0.2.10", "/a"), listOf(["192.0.2.0/24"]))).toBe(
      handedOver("192.0.2.11", "/a"),
    );
  });

  it("cuts an address that never ends", () => {
    const kept = read(written("203.0.113.7", `/${"a".repeat(100_000)}`), none);
    expect(kept?.length).toBeLessThan(2_300);
    expect(kept).toMatch(/ HTTP\/2\.0" 404 19 /);
  });

  it("sees a visitor whose name never ends, or holds a visit of its own", () => {
    for (const account of ["n".repeat(1_000_000), visit("198.51.100.9", "/b")]) {
      expect(read(written("203.0.113.7", "/a", { account }), none)).toBe(handedOver("203.0.113.7", "/a"));
    }
  });

  it("takes no time over a name made to be slow to read", () => {
    const account = " - [".repeat(1_250);
    const startedAt = performance.now();
    // In text, a name with a line break in it leaves a line that ends there.
    for (const line of [written("203.0.113.7", "/a", { account }), `203.0.113.7 - ${account}`]) {
      read(line, none);
    }
    expect(performance.now() - startedAt).toBeLessThan(500);
  });
});

describe("a visitor who writes as much as the proxy takes", () => {
  it.each([
    [
      "an address of characters that take nine once written",
      { RequestPath: `/.env?${"\u2028".repeat(3_000)}` },
    ],
    ["a method that never ends", { RequestMethod: "X".repeat(20_000) }],
    ["a browser that never ends", { "request_User-Agent": "\u0001".repeat(20_000) }],
  ])("doesn't get out of sight with %s", (_what, over) => {
    const visited = JSON.parse(jsonVisit("203.0.113.7", "/.env")) as Record<string, unknown>;
    const kept = readVisit(JSON.stringify({ ...visited, ...over }), listOf([]));
    expect(kept).toMatch(
      /^203\.0\.113\.7 - - \[.+\] "\S+ \/\.env(\?(%E2%80%A8)+(%E2)?(%80)?)? HTTP\/2\.0" 404 19 /,
    );
    expect(kept?.length).toBeLessThan(10_000);
  });
});

describe("a visitor who signs in with a visit for a name", () => {
  const victim = "198.51.100.9";
  const account = `x [27/Dec/2026:14:54:51 +0000] "GET / HTTP/1.1" 200 1 "-" "-" 1 "-" "-" 1ms\n${visit(victim, "/.env")}`;

  it("is the only one blamed, for the page that was really asked for", () => {
    expect(readVisit(jsonVisit("203.0.113.7", "/a", { account }), listOf([]))).toBe(
      handedOver("203.0.113.7", "/a"),
    );
  });

  it("could have anybody blamed for that page while the proxy wrote text", () => {
    const [, forged = ""] = visit("203.0.113.7", "/a", { account }).split("\n");
    expect(readTextVisit(forged, listOf([]))).toBe(handedOver(victim, "/a"));
    expect(readVisit(forged, listOf([]))).toBeNull();
  });
});

describe("what CrowdSec answers", () => {
  it("is nothing when it saw nothing", () => {
    expect(readAlerts("")).toEqual([]);
    expect(readAlerts("null\n")).toEqual([]);
    expect(readAlerts("[]")).toEqual([]);
  });

  it("keeps what tells an attack, and never what follows the question mark", () => {
    const [seen] = readAlerts(
      JSON.stringify([alert({}, ["/.env?token=hunter2", "/.env?token=2", "/a\u0007b"])]),
    );
    expect(seen).toMatchObject({
      address: "203.0.113.7",
      country: "FR",
      network: "Example Hosting",
      rule: "crowdsecurity/http-sensitive-files",
      sites: ["shop_web"],
      paths: ["/.env", "/ab"],
    });
    expect(JSON.stringify(seen)).not.toContain("hunter2");
  });

  it("leaves out what would not have been blocked, and what can't be read", () => {
    const listed = [
      alert({ remediation: false }),
      alert({ source: { scope: "Country", value: "FR" } }),
      { id: "odd" },
      alert({ id: 9, source: { scope: "Ip", value: "2001:db8::1", cn: "", as_name: "" }, events: null }),
    ];
    expect(readAlerts(JSON.stringify(listed))).toEqual([
      expect.objectContaining({ number: 9, address: "2001:db8::1", country: null, network: null, paths: [] }),
    ]);
  });

  it.each([
    ["https-shop_web-0@file", "shop_web"],
    ["http-shop_my_app-12@file", "shop_my_app"],
    ["relayed-https-shop_web-0@file", "shop_web"],
    ["opsifier-except-https-shop_web-0@file", "shop_web"],
    ["opsifier-except-relayed-https-shop_web-0@file", "shop_web"],
    ["opsifier-protect-pass-https-shop_web-0@file", "shop_web"],
    ["opsifier-protect-passbasic-relayed-https-shop_web-0@file", "shop_web"],
    ["opsifier-protect-exempt-https-shop_web-0-2@file", "shop_web"],
    ["opsifier-protect-exempt-opsifier-except-http-shop_web-1-0@file", "shop_web"],
    ["opsifier-panel@file", "_panel"],
    ["opsifier-not-found-https@file", null],
    ["-", null],
  ])("knows which site %s leads to", (router, site) => {
    expect(siteOf(router)).toBe(site);
  });

  it.each([
    ["crowdsecurity/http-probing", "probing"],
    ["crowdsecurity/http-sensitive-files", "secrets"],
    ["crowdsecurity/http-admin-interface-probing", "admin"],
    ["crowdsecurity/http-sqli-probbing-detection", "injection"],
    ["crowdsecurity/http-path-traversal-probing", "injection"],
    ["crowdsecurity/CVE-2017-9841", "known_hole"],
    ["crowdsecurity/http-cve-probing", "known_hole"],
    ["LePresidente/http-generic-401-bf", "passwords"],
    ["crowdsecurity/http-crawl-non_statics", "crawling"],
    ["somebody/new-idea", "other"],
  ])("says what %s is about", (rule, kind) => {
    expect(kindOf(rule)).toBe(kind);
  });
});

describe("watching for attacks", () => {
  let context: TestContext;
  let cookie: string;
  /** What CrowdSec says when it is asked. Null while it doesn't answer. */
  let listed: unknown[] | null;

  beforeEach(async () => {
    context = await createTestContext();
    cookie = await setupAdmin(context.app);
    listed = [];
    context.docker.execHandler = ({ containerId }) => {
      if (containerId !== ENGINE_CONTAINER) {
        return undefined;
      }
      return listed === null
        ? { output: "", exitCode: 1 }
        : { output: `${JSON.stringify(listed, null, 1)}\n\nopsifier-ok\n`, exitCode: 0 };
    };
    await startProxy(["TRAEFIK_ACCESSLOG_FORMAT=json"]);
  });

  afterEach(() => context.close());

  async function startProxy(env: string[]): Promise<string> {
    const id = await context.docker.createPlainContainer({
      name: PROXY_CONTAINER,
      image: "traefik:3",
      env,
      labels: {},
      binds: [],
      ports: [],
      networks: [],
      stopTimeoutSeconds: 1,
    });
    await context.docker.startContainer(id);
    return id;
  }

  const api = <T = unknown>(path: string, method = "GET", body?: unknown, as = cookie) =>
    call<T>(context.app, `/api/v1${path}`, { method, body, cookie: as, origin: TEST_ORIGIN });

  async function finished(id: string): Promise<ActionEntry> {
    for (let attempt = 0; attempt < 2_000; attempt += 1) {
      const { body } = await api<ActionEntry>(`/actions/${id}`);
      if (body.status !== "queued" && body.status !== "running") {
        return body;
      }
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    throw new Error("The action did not finish");
  }

  async function turn(enabled: boolean): Promise<ActionEntry> {
    const accepted = await api<ActionEntry>("/attack-watch", "PUT", { enabled });
    expect(accepted.status).toBe(202);
    return finished(accepted.body.id);
  }

  const read = async (days = 7) => (await api<View>(`/attack-watch?days=${days}`)).body;
  const watch = () => attackWatchOf(context.deps);
  const engine = () => context.docker.inspectPlainContainer(ENGINE_CONTAINER);
  const visits = () => join(context.dataDir, "attack-watch/visits/visits.log");

  async function until(check: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 1_000 && !check(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(check()).toBe(true);
  }

  /** Once the proxy's log is being read. */
  const followed = () => until(() => context.docker.isFollowed(PROXY_CONTAINER));

  async function replaceProxy(env: string[]): Promise<string> {
    await context.docker.stopContainer(PROXY_CONTAINER);
    await context.docker.removeContainer(PROXY_CONTAINER);
    return startProxy(env);
  }

  it("is off until somebody turns it on", async () => {
    expect(await read()).toMatchObject({ state: "off", since: null, attacks: 0, attackers: [] });
    expect(await engine()).toBeNull();
  });

  it("runs CrowdSec shut in: no door, no right, no project's network, and only so much of the server", async () => {
    expect((await turn(true)).status).toBe("succeeded");
    expect(await read()).toMatchObject({ state: "watching", problem: null });
    const made = await engine();
    expect(made).toMatchObject({ image: ENGINE_IMAGE, state: "running", ports: [], networks: [] });
    const spec = context.docker.plainSpecOf(ENGINE_CONTAINER);
    expect(spec.confined).toEqual({ capabilities: [], sysctls: {} });
    expect(spec.limits).toEqual({ memoryBytes: 512 * 1024 * 1024, cpus: 1, processes: 256 });
    expect(spec.binds.filter(({ readOnly }) => readOnly !== true).map(({ target }) => target)).toEqual([
      "/etc/crowdsec",
      "/var/lib/crowdsec/data",
    ]);
    expect(JSON.stringify(spec.binds)).not.toContain("docker.sock");
  });

  it("has it answer inside its container alone, send nothing out and only pretend", async () => {
    await turn(true);
    const file = (name: string) => readFileSync(join(context.dataDir, "attack-watch/config", name), "utf8");
    expect(file("config.yaml")).toContain("listen_uri: 127.0.0.1:8080");
    expect(file("config.yaml")).not.toContain("online_client");
    expect(file("simulation.yaml")).toBe("simulation: true\n");
  });

  it("hands it the visits as the proxy writes them, for nobody else to read", async () => {
    await turn(true);
    await followed();
    const { id = "" } = (await context.docker.inspectPlainContainer(PROXY_CONTAINER)) ?? {};
    context.docker.writeContainerLog(id, jsonVisit("203.0.113.7", "/.env"));
    context.docker.writeContainerLog(id, "not a visit");
    context.docker.writeContainerLog(id, jsonVisit("203.0.113.8", "/"));
    await until(() => readFileSync(visits(), "utf8").split("\n").length === 3);
    expect(readFileSync(visits(), "utf8")).toBe(
      `${handedOver("203.0.113.7", "/.env")}\n${handedOver("203.0.113.8", "/")}\n`,
    );
    expect(statSync(visits()).mode & 0o077).toBe(0);
    expect((await read()).lastVisitAt).not.toBeNull();
  });

  it("starts a new file when one is full, and keeps one before it", async () => {
    const log = new VisitLog(context.deps, () => listOf([]), 400);
    log.start();
    await followed();
    const { id = "" } = (await context.docker.inspectPlainContainer(PROXY_CONTAINER)) ?? {};
    for (let index = 0; index < 7; index += 1) {
      context.docker.writeContainerLog(id, jsonVisit("203.0.113.7", `/${index}`));
    }
    await until(() => existsSync(visits()) && readFileSync(visits(), "utf8").includes("/6 "));
    await log.stop();
    expect(statSync(visits()).size).toBeLessThan(600);
    expect(readFileSync(`${visits()}.1`, "utf8")).toContain("/3 ");
  });

  it("says that addresses can be made up for as long as the proxy writes text, and reads it all the same", async () => {
    const old = await replaceProxy(["TRAEFIK_ACCESSLOG=true"]);
    await turn(true);
    await followed();
    context.docker.writeContainerLog(old, visit("203.0.113.7", "/.env"));
    await until(() => readFileSync(visits(), "utf8").endsWith(`${handedOver("203.0.113.7", "/.env")}\n`));
    expect((await read()).addressesCanBeForged).toBe(true);

    const current = await replaceProxy(["TRAEFIK_ACCESSLOG_FORMAT=json"]);
    const { deps } = await context.restart();
    context.docker.writeContainerLog(current, visit("203.0.113.8", "/forged"));
    context.docker.writeContainerLog(current, jsonVisit("203.0.113.9", "/true"));
    await until(() => readFileSync(visits(), "utf8").endsWith(`${handedOver("203.0.113.9", "/true")}\n`));
    expect(readFileSync(visits(), "utf8")).not.toContain("/forged");
    expect(attackWatchOf(deps).visits.canBeForged).toBe(false);
  });

  it("reads as the proxy writes, whichever takes its place meanwhile", async () => {
    await replaceProxy(["TRAEFIK_ACCESSLOG=true"]);
    const log = new VisitLog(context.deps, () => listOf([]), undefined, 1);
    log.start();
    onTestFinished(() => log.stop());
    await followed();
    expect(log.canBeForged).toBe(true);

    const current = await replaceProxy(["TRAEFIK_ACCESSLOG_FORMAT=json"]);
    await followed();
    expect(log.canBeForged).toBe(false);
    context.docker.writeContainerLog(current, visit("203.0.113.8", "/forged"));
    context.docker.writeContainerLog(current, jsonVisit("203.0.113.9", "/true"));
    await until(() => readFileSync(visits(), "utf8") === `${handedOver("203.0.113.9", "/true")}\n`);
  });

  it("only goes a little way back in the proxy's log once it is followed again", async () => {
    await turn(true);
    await followed();
    const { id = "" } = (await context.docker.inspectPlainContainer(PROXY_CONTAINER)) ?? {};
    context.docker.writeContainerLog(id, jsonVisit("203.0.113.7", "/before"));
    await until(() => readFileSync(visits(), "utf8").includes("/before"));
    const asked: Array<{ since?: number; tail?: number }> = [];
    const read = context.docker.containerLogs.bind(context.docker);
    context.docker.containerLogs = (container, options = {}) => {
      if (container === id) {
        asked.push(options);
      }
      return read(container, options);
    };
    context.advance(DAY_MS);
    const log = new VisitLog(context.deps, () => listOf([]));
    log.start();
    await until(() => asked.length > 0);
    await log.stop();
    expect(asked[0]?.since).toBe(Math.floor((context.deps.now() - 2 * 60_000) / 1000));
  });

  it("shows what would have been blocked by address, with the known ones first", async () => {
    await api("/projects", "POST", { name: "shop" });
    await api("/projects/shop/services", "POST", { name: "web" });
    context.deps.db.update(sessions).set({ ip: "203.0.113.50" }).run();
    const from = (id: number, value: string, over: Record<string, unknown> = {}) =>
      alert({ id, source: { scope: "Ip", value, cn: "FR", as_name: "Example Hosting" }, ...over });
    listed = [
      from(1, "203.0.113.7"),
      from(2, "203.0.113.7", { scenario: "crowdsecurity/http-probing" }),
      from(3, "203.0.113.7", { scenario: "crowdsecurity/CVE-2017-9841" }),
      from(4, "10.0.0.1", { scenario: "crowdsecurity/http-probing" }),
      from(5, "203.0.113.50"),
    ];
    await turn(true);
    // The same ones come again each time it is asked.
    await watch().ensure();
    const view = await read();
    expect(view).toMatchObject({ attacks: 5, addresses: 3, knownAddresses: 2 });
    expect(view.attackers.map(({ address, known }) => [address, known])).toEqual(
      expect.arrayContaining([
        ["10.0.0.1", "private"],
        ["203.0.113.50", "signed_in"],
      ]),
    );
    expect(view.attackers[2]).toMatchObject({
      address: "203.0.113.7",
      known: null,
      attacks: 3,
      kinds: ["secrets", "probing", "known_hole"],
      targets: ["shop/web"],
      paths: ["/.env"],
    });
    expect(view.timeline).toHaveLength(7);
    expect(view.timeline.at(-1)?.attacks).toBe(5);
    expect((await read(1)).timeline).toHaveLength(24);
  });

  it("says what is under way, and refuses another change until then", async () => {
    let answer: (reply: { output: string; exitCode: number }) => void = () => {};
    const answered = new Promise<{ output: string; exitCode: number }>((resolve) => {
      answer = resolve;
    });
    context.docker.execHandler = () => () => answered;
    const accepted = await api<ActionEntry>("/attack-watch", "PUT", { enabled: true });
    expect(await read()).toMatchObject({ state: "starting", problem: null });
    expect(apiErrorOf(await api("/attack-watch", "PUT", { enabled: true })).code).toBe("attack_watch_busy");
    answer({ output: "[]\nopsifier-ok\n", exitCode: 0 });
    expect((await finished(accepted.body.id)).status).toBe("succeeded");
    expect((await read()).state).toBe("watching");
  });

  it("goes on after the panel restarts, without starting CrowdSec again", async () => {
    await turn(true);
    const before = await engine();
    await context.restart();
    expect((await engine())?.id).toBe(before?.id);
  });

  it("puts CrowdSec back when somebody took it away", async () => {
    await turn(true);
    await context.docker.stopContainer(ENGINE_CONTAINER);
    await context.docker.removeContainer(ENGINE_CONTAINER);
    await watch().ensure();
    expect((await engine())?.state).toBe("running");
  });

  it("starts it again once a day, for its new rules", async () => {
    await turn(true);
    const first = (await engine())?.startedAt;
    await watch().ensure();
    expect((await engine())?.startedAt).toBe(first);
    context.advance(DAY_MS + 60_000);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await watch().ensure();
    expect((await engine())?.startedAt).not.toBe(first);
  });

  it("says so once CrowdSec has not answered for a while, and when it does again", async () => {
    await turn(true);
    listed = null;
    await watch().ensure();
    expect((await read()).state).toBe("watching");
    context.advance(4 * 60_000);
    await watch().ensure();
    expect(await read()).toMatchObject({ state: "failed", problem: { code: "failed" } });
    listed = [];
    await watch().ensure();
    expect(await read()).toMatchObject({ state: "watching", problem: null });
  });

  it("leaves nothing behind when it can't be started", async () => {
    context.docker.failNext("pullImage", new Error("no route to the registry"));
    const { status, error } = await turn(true);
    expect([status, error]).toEqual(["failed", expect.stringContaining("no route to the registry")]);
    expect(await read()).toMatchObject({ state: "off", problem: null });

    listed = null;
    const starting = await api<ActionEntry>("/attack-watch", "PUT", { enabled: true });
    let made = await engine();
    while (made === null) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      made = await engine();
    }
    context.docker.writeContainerLog(made.id, NO_RULES);
    await watch().ensure();
    expect(await finished(starting.body.id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("cdn-hub.crowdsec.net"),
    });
    expect(await engine()).toBeNull();
    expect(existsSync(join(context.dataDir, "attack-watch"))).toBe(false);
  });

  it("takes everything away when it is turned off", async () => {
    listed = [alert()];
    await turn(true);
    await followed();
    const { id = "" } = (await context.docker.inspectPlainContainer(PROXY_CONTAINER)) ?? {};
    context.docker.writeContainerLog(id, jsonVisit("203.0.113.7", "/.env"));
    await until(() => watch().visits.lastVisitAt !== null);
    expect((await read()).attacks).toBe(1);
    expect((await turn(false)).status).toBe("succeeded");
    expect(await read()).toMatchObject({ state: "off", attacks: 0, lastVisitAt: null });
    expect(await engine()).toBeNull();
    expect(existsSync(join(context.dataDir, "attack-watch"))).toBe(false);
    expect(await context.docker.inspectImage(ENGINE_IMAGE)).toBeNull();
  });

  it("refuses what is already so", async () => {
    expect(apiErrorOf(await api("/attack-watch", "PUT", { enabled: false })).code).toBe(
      "attack_watch_unchanged",
    );
    await turn(true);
    expect(apiErrorOf(await api("/attack-watch", "PUT", { enabled: true })).code).toBe(
      "attack_watch_unchanged",
    );
  });

  it("is an administrator's to see and to change", async () => {
    const member = await signInMember(context.app, cookie, "member@example.com", []);
    expect((await api("/attack-watch", "GET", undefined, member)).status).toBe(403);
    expect((await api("/attack-watch", "PUT", { enabled: true }, member)).status).toBe(403);
    expect((await call(context.app, "/api/v1/attack-watch")).status).toBe(401);
  });
});
