import { createHash } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AllowlistEntry,
  type AllowlistState,
  type CreatedApiKey,
  type ProtectionUserList,
  type ProtectionUserResult,
  type ServerPurposeState,
  type SetServerPurposeResult,
  serviceType,
} from "@opsifier/contract";
import bcrypt from "bcryptjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { apiErrorOf, call, signInMember, TEST_ORIGIN, type TestContext } from "../../testing/harness";
import { requirementFor } from "../access/policy";
import { type DatabaseTestContext, setupDatabaseTests } from "../databases/testing";
import { PANEL_DOMAIN_KEY } from "../server/panel-host";
import {
  ENTRY_ROUTER_PREFIX,
  GATE_CHECK_MIDDLEWARE,
  GATE_COOKIE,
  GATE_MIDDLEWARE,
  GATE_PASS_PATH,
  GATE_STRIP_MIDDLEWARE,
  NOINDEX_MIDDLEWARE,
  PASS_BASIC_ROUTER_PREFIX,
  PASS_ROUTER_PREFIX,
  ROBOTS_ROUTER_PREFIX,
} from "../services/compile/protection";
import { findService } from "../services/repo";
import { writeProxyConfig } from "../services/service";
import { getSetting, putSetting } from "../system/repo";
import { readProtection, saveProtection, seedProtection } from "./repo";
import { refreshGateCookies } from "./service";

let suite: DatabaseTestContext;
let context: TestContext;

const SERVER_IP = "203.0.113.10";

beforeEach(async () => {
  vi.stubEnv("OPSIFIER_SERVER_IP", SERVER_IP);
  suite = await setupDatabaseTests();
  context = suite.context;
  await suite.api("/projects", "POST", { name: "shop" });
});

afterEach(async () => {
  await suite.close();
  vi.unstubAllEnvs();
});

interface Router {
  rule: string;
  middlewares?: string[];
  service: string;
  entryPoints?: string[];
}

const dynamicDir = () => context.deps.config.traefikDynamicDir;

function routingFiles(): Array<{
  file: string;
  http: { routers?: Record<string, Router>; middlewares?: Record<string, unknown> };
}> {
  return readdirSync(dynamicDir())
    .filter((file) => file.endsWith(".yaml"))
    .sort()
    .map((file) => ({
      file,
      http: (parse(readFileSync(join(dynamicDir(), file), "utf8")) as { http?: unknown }).http as never,
    }));
}

const allRouters = () =>
  routingFiles().flatMap(({ file, http }) =>
    Object.entries(http.routers ?? {}).map(([name, router]) => ({ file, name, router })),
  );

/** Behind the gate: Traefik's own, a route's own, or the panel's check that remembers a browser. */
const gated = (router: Router) =>
  (router.middlewares ?? []).some(
    (name) =>
      name === GATE_MIDDLEWARE || name.startsWith(`${GATE_MIDDLEWARE}-`) || name === GATE_CHECK_MIDDLEWARE,
  );

/** Every route of every kind, however it was produced, has the protection on it. */
function expectEveryRouterProtected(): void {
  const routers = allRouters();
  expect(routers.length).toBeGreaterThan(0);

  for (const { file, name, router } of routers) {
    const where = `${file}: ${name}`;
    expect(router.middlewares?.[0], where).toBe(NOINDEX_MIDDLEWARE);
    if (name.startsWith(ROBOTS_ROUTER_PREFIX)) {
      expect(router.rule, where).toContain("Path(`/robots.txt`)");
      expect(gated(router), where).toBe(false);
      continue;
    }
    if (name.startsWith(ENTRY_ROUTER_PREFIX)) {
      // Where a pass becomes the gate's cookie: the panel answers it, and nothing of the site's own.
      expect(router.rule, where).toMatch(/^Host\(`[^`]+`\) && Path\(`\/__opsifier\/gate-pass`\)$/);
      expect(router.service, where).toBe("opsifier-panel");
      expect(router.middlewares, where).toEqual([NOINDEX_MIDDLEWARE, "opsifier-protect-entry-path"]);
      continue;
    }
    if (file === "_base.yaml") {
      expect(gated(router), `${where} keeps the panel's own login only`).toBe(false);
      continue;
    }
    if (name.startsWith(PASS_ROUTER_PREFIX) || name.startsWith(PASS_BASIC_ROUTER_PREFIX)) {
      // A remembered browser's way in: only with the gate's cookie, and the gate's password taken off.
      const withPassword = name.startsWith(PASS_BASIC_ROUTER_PREFIX);
      expect(router.rule, where).toMatch(
        new RegExp(
          `HeaderRegexp\\(\`Cookie\`, .*${GATE_COOKIE}=\\(\\?:[0-9a-f]{64}(?:\\|[0-9a-f]{64}){2}\\)`,
        ),
      );
      expect(
        router.rule.endsWith(
          `${withPassword ? "&& " : "&& !"}HeaderRegexp(\`Authorization\`, \`(?i)^basic\\b\`)`,
        ),
        where,
      ).toBe(true);
      expect(router.middlewares?.includes(GATE_STRIP_MIDDLEWARE), where).toBe(withPassword);
      continue;
    }
    expect(gated(router), `${where} has no gate`).toBe(true);
    expect(
      routers.some(
        (other) =>
          other.file === file &&
          other.name.startsWith(ROBOTS_ROUTER_PREFIX) &&
          other.router.entryPoints?.join() === router.entryPoints?.join() &&
          other.router.rule.includes(
            /(?:HostRegexp|Host)\(`[^`]*`\)/.exec(router.rule)?.[0] ?? "Path(`/robots.txt`)",
          ),
      ),
      `${where} has no robots.txt route`,
    ).toBe(true);
  }
  // Every gate and tag those routers name is really defined.
  const base = routingFiles().find(({ file }) => file === "_base.yaml")?.http.middlewares ?? {};
  expect(base[NOINDEX_MIDDLEWARE]).toBeDefined();
  expect(base[GATE_MIDDLEWARE]).toBeDefined();
  // Every shared middleware of the protection a route names, the gate that remembers included.
  for (const name of new Set(routers.flatMap(({ router }) => router.middlewares ?? []))) {
    if (name.startsWith("opsifier-protect-") && !name.startsWith(`${GATE_MIDDLEWARE}-`)) {
      expect(base[name], name).toBeDefined();
    }
  }
}

/** One of every kind of thing that produces a route today. */
async function produceEveryKindOfRoute(): Promise<void> {
  // Each service type the contract offers, through the same API the panel uses.
  for (const type of serviceType.options) {
    expect((await suite.api(`/projects/shop/services`, "POST", { name: `made-${type}`, type })).status).toBe(
      201,
    );
  }

  // A service with a default domain, a path, an HTTP-only host and a wildcard.
  await suite.api("/projects/shop/services", "POST", { name: "web" });
  const web = "/projects/shop/services/web";
  await suite.api(`${web}/domains`, "POST", { host: "app.example.test" });
  await suite.api(`${web}/domains`, "POST", { host: "app.example.test", path: "/api", port: 8080 });
  await suite.api(`${web}/domains`, "POST", { host: "plain.example.test", https: false });
  await suite.api(`${web}/domains`, "POST", {
    host: "wild.example.test",
    wildcard: true,
    certificateResolver: "dns",
  });

  // A service with its own basic auth, redirects and a named middleware on a domain.
  await suite.api("/projects/shop/services", "POST", { name: "locked" });
  const locked = "/projects/shop/services/locked";
  await suite.api(`${locked}/basic-auth`, "POST", { username: "owner", password: "a long enough secret" });
  await suite.api(`${locked}/domains`, "POST", {
    host: "locked.example.test",
    middlewares: ["forward@file"],
  });

  // A service whose own basic auth lets a method, and one of its domains, through.
  await suite.api("/projects/shop/services", "POST", { name: "excepted" });
  const excepted = "/projects/shop/services/excepted";
  await suite.api(`${excepted}/basic-auth`, "POST", { username: "owner", password: "a long enough secret" });
  await suite.api(`${excepted}/domains`, "POST", { host: "back.example.test" });
  const front = await suite.api<{ id: string }>(`${excepted}/domains`, "POST", {
    host: "front.example.test",
  });
  for (const exception of [
    { kind: "method", value: "POST", path: "/webform/*" },
    { kind: "domain", value: front.body.id },
  ]) {
    expect((await suite.api(`${excepted}/basic-auth-exceptions`, "POST", exception)).status).toBe(201);
  }
  expect(
    allRouters().some(
      ({ file, name }) => file === "shop__excepted.yaml" && name.startsWith("opsifier-except-"),
    ),
  ).toBe(true);

  // A service in maintenance, and one that is stopped.
  await suite.api("/projects/shop/services", "POST", { name: "paused" });
  const paused = "/projects/shop/services/paused";
  await suite.api(`${paused}/maintenance`, "PUT", { enabled: true, title: "Back soon", body: "" });
  await suite.api("/projects/shop/services", "POST", { name: "halted" });
  const target = { projectName: "shop", serviceName: "halted" };
  const record = readRecord("halted");
  await writeProxyConfig(context.deps, target, { ...record, stopped: true });

  // A database's web tool, and the panel's own files.
  await suite.deployed({ engine: "postgres" });
  expect((await suite.run(`${suite.service()}/companions/pgweb`)).status).toBe("succeeded");
  await context.deps.proxy.writeOwnFile("_extra.yaml", {
    http: {
      routers: {
        extra: { rule: "Host(`extra.example.test`)", service: "api@internal", entryPoints: ["web"] },
      },
    },
  });

  // Something nobody has written yet.
  await context.deps.proxy.writeService("shop", "future", {
    http: {
      routers: {
        "new-kind-of-route": {
          rule: "Host(`new.example.test`) && Path(`/thing`)",
          service: "someone",
          entryPoints: ["websecure"],
          tls: { certResolver: "letsencrypt" },
        },
      },
      services: { someone: { loadBalancer: { servers: [{ url: "http://x:1/" }] } } },
    },
  });
}

const readRecord = (name: string) => {
  const record = findService(context.deps.db, "shop", name);
  if (record === undefined) {
    throw new Error("No such service");
  }
  return record.spec;
};

const setPurpose = (purpose: string, confirm?: string) =>
  suite.api<SetServerPurposeResult>("/server-purpose", "PUT", { purpose, confirm });

const stateNow = async () => (await suite.api<ServerPurposeState>("/server-purpose")).body;

describe("SRV-02: every route on a non-production server", () => {
  it("is protected, for each kind of route, created while the server is already protected", async () => {
    expect((await setPurpose("staging")).status).toBe(200);

    await produceEveryKindOfRoute();

    expectEveryRouterProtected();
  });

  it("is protected, for each kind of route, created before the server stopped being production", async () => {
    await produceEveryKindOfRoute();

    await setPurpose("development");

    expectEveryRouterProtected();
  });

  it("is protected when the purpose has never been set, with no redeploy and no user action", async () => {
    await produceEveryKindOfRoute();

    seedProtection(context.deps.db, null, new Date());
    await context.runtime.boot();

    expectEveryRouterProtected();
    expect((await stateNow()).purpose).toBeNull();
    expect((await stateNow()).protection).toBe(true);
  });

  it("carries nothing on production", async () => {
    await produceEveryKindOfRoute();

    for (const { name, router } of allRouters()) {
      expect(name.startsWith("opsifier-protect-")).toBe(false);
      expect(router.middlewares ?? []).not.toContain(NOINDEX_MIDDLEWARE);
    }
    const base = routingFiles().find(({ file }) => file === "_base.yaml")?.http.middlewares ?? {};
    expect(base[GATE_MIDDLEWARE]).toBeUndefined();
  });

  it("publishes a newly created service protected, at the moment it is created", async () => {
    await setPurpose("staging");

    await suite.api("/projects/shop/services", "POST", { name: "fresh" });

    const fresh = parse(readFileSync(join(dynamicDir(), "shop__fresh.yaml"), "utf8")) as {
      http: { routers: Record<string, Router> };
    };
    expect(fresh.http.routers["https-shop_fresh-0"]?.middlewares).toContain(GATE_CHECK_MIDDLEWARE);
    expect(await stateNow()).toMatchObject({ totalCount: 1, protectedCount: 1, problems: [] });
  });

  it("never lets a route through when the credentials are gone: the gate locks instead", async () => {
    await setPurpose("staging");
    await suite.api("/projects/shop/services", "POST", { name: "web" });

    saveProtection(context.deps.db, { ...readProtection(context.deps.db), users: [] }, new Date());
    await context.runtime.boot();

    const base = routingFiles().find(({ file }) => file === "_base.yaml")?.http.middlewares as Record<
      string,
      { basicAuth: { users: string[] } }
    >;
    expect(base[GATE_MIDDLEWARE]?.basicAuth.users).toEqual([expect.stringMatching(/^locked:/)]);
    expect((await stateNow()).problems).toEqual([{ code: "no_credentials" }]);
    expect((await stateNow()).domains.every((domain) => domain.status === "protected")).toBe(true);
  });

  it("answers robots.txt from the panel, with the header on the panel's own responses", async () => {
    await setPurpose("staging");

    const page = await suite.api<string>("/../proxy-pages/robots.txt");
    const robots = await context.app.request("/robots.txt");

    expect(page.status).toBe(200);
    expect(page.body).toBe("User-agent: *\nDisallow: /\n");
    expect(robots.status).toBe(200);
    expect(await robots.text()).toBe("User-agent: *\nDisallow: /\n");
    expect(robots.headers.get("x-robots-tag")).toBe("noindex, nofollow, noarchive, nosnippet, noimageindex");
  });

  it("removes the panel's robots.txt and header on production", async () => {
    const page = await context.app.request("/api/v1/system/info");
    const robots = await context.app.request("/robots.txt");

    expect(page.headers.get("x-robots-tag")).toBeNull();
    expect(robots.status).toBe(404);
  });
});

describe("the pages the proxy asks the panel for", () => {
  it("are served whatever host the visitor named, even when the panel answers only on its own names", async () => {
    await setPurpose("staging");
    putSetting(
      context.deps.db,
      PANEL_DOMAIN_KEY,
      { customDomain: "panel.example.test", serveOnIp: false },
      new Date(),
    );

    const robots = await call(context.app, "/api/proxy-pages/robots.txt", {
      headers: { host: "shop-web.example.test" },
    });
    const elsewhere = await call(context.app, "/api/v1/system/info", {
      headers: { host: "shop-web.example.test" },
    });

    expect(robots.status).toBe(200);
    expect(robots.body).toBe("User-agent: *\nDisallow: /\n");
    expect(elsewhere.status).toBe(404);
  });
});

describe("SRV-04: changing the purpose", () => {
  it("makes moving to production type a confirmation stating how many domains open up", async () => {
    await setPurpose("staging");
    await suite.api("/projects/shop/services", "POST", { name: "web" });
    await suite.api("/projects/shop/services/web/domains", "POST", { host: "a.example.test" });

    expect((await stateNow()).confirmation).toBe("PUBLIC 2");
    const refused = await setPurpose("production", "PUBLIC 1");

    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("confirmation_mismatch");
    expect((await stateNow()).purpose).toBe("staging");

    const accepted = await setPurpose("production", "PUBLIC 2");

    expect(accepted.status).toBe(200);
    expect(accepted.body.state).toMatchObject({ purpose: "production", protection: false });
    expect(accepted.body.state.domains.every((domain) => domain.status === "public")).toBe(true);
    expect(allRouters().some(({ router }) => (router.middlewares ?? []).includes(NOINDEX_MIDDLEWARE))).toBe(
      false,
    );
  });

  it("asks for no confirmation to leave production, and applies protection straight away", async () => {
    await suite.api("/projects/shop/services", "POST", { name: "web" });

    const result = await setPurpose("development");

    expect(result.status).toBe(200);
    expect(result.body.state).toMatchObject({ purpose: "development", protection: true, protectedCount: 1 });
    expectEveryRouterProtected();
  });

  it("generates the first credentials on the first protected purpose and shows them once", async () => {
    const first = await setPurpose("staging");

    expect(first.body.credentials).toMatchObject({ username: "opsifier" });
    const password = first.body.credentials?.password ?? "";
    expect(password).toMatch(/^[a-z2-9]{32}$/);

    const again = await setPurpose("development");
    expect(again.body.credentials).toBeNull();

    const users = (await suite.api<ProtectionUserList>("/server-purpose/users")).body;
    expect(JSON.stringify(users)).not.toContain("passwordHash");
    expect(JSON.stringify(users)).not.toContain(password);

    const stored = readProtection(context.deps.db).users[0];
    expect(stored?.passwordHash).toMatch(/^\$2[aby]\$/);
    expect(await bcrypt.compare(password, stored?.passwordHash ?? "")).toBe(true);
    const base = readFileSync(join(dynamicDir(), "_base.yaml"), "utf8");
    expect(base).toContain(stored?.passwordHash);
    expect(base).not.toContain(password);
  });

  it("records each change, and a failed one, in the Activity log", async () => {
    await setPurpose("staging");

    const { items } = (
      await suite.api<{ items: Array<{ type: string; title: string; status: string; actorEmail?: string }> }>(
        "/actions?limit=50",
      )
    ).body;
    expect(items.find((item) => item.type === "server.purpose")).toMatchObject({
      title: "Set the server's purpose to staging",
      status: "succeeded",
    });
  });

  it("does nothing, and asks for nothing, when the purpose is already the one requested", async () => {
    await setPurpose("staging");

    const { status, body } = await setPurpose("staging");

    expect(status).toBe(200);
    expect(body.credentials).toBeNull();
    const { items } = (await suite.api<{ items: Array<{ type: string }> }>("/actions?limit=50")).body;
    expect(items.filter((item) => item.type === "server.purpose")).toHaveLength(1);
  });

  it("is readable by anyone signed in, but only an administrator at a browser can change it", async () => {
    expect((await suite.api("/server-purpose")).status).toBe(200);
    expect((await context.app.request("/api/v1/server-purpose")).status).toBe(401);
    expect(requirementFor("GET", "/api/v1/server-purpose")).toEqual({ kind: "open" });
    expect(requirementFor("PUT", "/api/v1/server-purpose")).toEqual({ kind: "admin", session: true });
    expect(requirementFor("GET", "/api/v1/server-purpose/users")).toEqual({ kind: "admin", session: true });
    expect(requirementFor("POST", "/api/v1/server-purpose/allowlist")).toEqual({
      kind: "admin",
      session: true,
    });
  });

  it("keeps the previous files and the previous state when a file on disk can't be processed", async () => {
    await setPurpose("staging");
    await suite.api("/projects/shop/services", "POST", { name: "web" });
    const before = readFileSync(join(dynamicDir(), "shop__web.yaml"), "utf8");
    writeFileSync(join(dynamicDir(), "shop__broken.yaml"), "http: [not: valid");

    const result = await setPurpose("production", "PUBLIC 1");

    // The confirmation counts the readable domains: the failure is the file, not the text.
    expect(result.status).toBe(500);
    expect(apiErrorOf(result).code).toBe("protection_not_applied");
    expect((await stateNow()).purpose).toBe("staging");
    expect(readFileSync(join(dynamicDir(), "shop__web.yaml"), "utf8")).toBe(before);
    const { items } = (
      await suite.api<{ items: Array<{ type: string; status: string }> }>("/actions?limit=50")
    ).body;
    expect(items.find((item) => item.type === "server.purpose" && item.status === "failed")).toBeDefined();
  });

  it("keeps the previous state when the directory can't be written, and stays protected", async () => {
    await setPurpose("staging");
    await suite.api("/projects/shop/services", "POST", { name: "web" });
    const before = readFileSync(join(dynamicDir(), "shop__web.yaml"), "utf8");
    chmodSync(dynamicDir(), 0o555);

    try {
      const result = await setPurpose("production", "PUBLIC 1");

      expect(result.status).toBe(500);
      expect(apiErrorOf(result).code).toBe("protection_not_applied");
      expect((await stateNow()).purpose).toBe("staging");
      expect(readFileSync(join(dynamicDir(), "shop__web.yaml"), "utf8")).toBe(before);
    } finally {
      chmodSync(dynamicDir(), 0o755);
    }
  });
});

/** Thirty-odd password checks: seconds alone, longer while the whole suite runs beside them. */
const SLOW_HASHES = 20_000;

describe("the gate remembering a browser", () => {
  const CHECK = "/api/proxy-pages/gate";
  const TRAEFIK = "10.0.0.2";
  const WEEK = 7 * 24 * 60 * 60 * 1000;
  const basic = (username: string, password: string) =>
    `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

  beforeEach(() => {
    // Traefik reaches the panel from the overlay network, which the installer tells the panel to trust.
    context.deps.config.trustedProxies.addSubnet("10.0.0.0", 8, "ipv4");
  });

  /** What Traefik asks the panel about a request for a site that carries no cookie of the gate. */
  const asked = ({
    site = "shop.example.test",
    authorization,
    peer = TRAEFIK,
    forwardedFor = "198.51.100.7",
  }: {
    site?: string;
    authorization?: string;
    peer?: string;
    forwardedFor?: string;
  } = {}) =>
    call(context.app, CHECK, {
      peer,
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": site,
        "x-forwarded-for": forwardedFor,
        ...(authorization === undefined ? {} : { authorization }),
      },
    });
  /** Every twin route, with the one host it is for and the values of the cookie it lets through. */
  const twins = () =>
    allRouters()
      .filter(({ name }) => name.startsWith(PASS_ROUTER_PREFIX) || name.startsWith(PASS_BASIC_ROUTER_PREFIX))
      .map(({ router }) => ({
        host: /Host\(`([^`]*)`\)/.exec(router.rule)?.[1] ?? "",
        tokens: new RegExp(`${GATE_COOKIE}=\\(\\?:([0-9a-f|]+)\\)`).exec(router.rule)?.[1]?.split("|") ?? [],
      }));
  const tokensOf = (host: string) => twins().find((twin) => twin.host === host)?.tokens ?? [];
  const cookieValue = (result: { cookie?: string }) => result.cookie?.split("=")[1] ?? "";

  async function staging(): Promise<{ username: string; password: string }> {
    const set = await setPurpose("staging");
    return set.body.credentials ?? { username: "", password: "" };
  }

  it("lets the right password through once, and the browser in on that site with its cookie after", async () => {
    const { username, password } = await staging();
    await suite.api("/projects/shop/services", "POST", { name: "web" });
    await suite.api("/projects/shop/services", "POST", { name: "api" });
    const hosts = [...new Set(twins().map((twin) => twin.host))];
    expect(hosts.length).toBeGreaterThanOrEqual(2);
    const site = hosts[0] as string;

    const none = await asked({ site });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toBe('Basic realm="Protected server"');
    expect((await asked({ site, authorization: basic(username, "wrong") })).status).toBe(401);
    expect((await asked({ site, authorization: basic("nobody", password) })).status).toBe(401);

    const right = await asked({ site, authorization: basic(username, password) });
    expect(right.status).toBe(200);
    expect(right.setCookie).toMatch(new RegExp(`^${GATE_COOKIE}=[0-9a-f]{64};`));
    expect(right.setCookie).toContain("Max-Age=604800");
    expect(right.setCookie).toContain("HttpOnly");
    expect(right.setCookie).toContain("Secure");
    expect(right.setCookie).toContain("SameSite=Lax");
    // Both twins of every route of that site let the cookie through, and no other site's.
    const value = cookieValue(right);
    for (const twin of twins()) {
      expect(twin.tokens.includes(value), twin.host).toBe(twin.host === site);
    }
    // The same password on another site gives that site's own value.
    const other = await asked({ site: hosts[1], authorization: basic(username, password) });
    expect(cookieValue(other)).not.toBe(value);
    expect(tokensOf(hosts[1] as string)).toContain(cookieValue(other));
  });

  it("changes the cookie every week, and keeps last week's good until it runs out", async () => {
    const { username, password } = await staging();
    await suite.api("/projects/shop/services", "POST", { name: "web" });
    const site = twins()[0]?.host ?? "";
    const authorization = basic(username, password);

    const first = cookieValue(await asked({ site, authorization }));
    expect(tokensOf(site)[1]).toBe(first);

    context.advance(WEEK);
    await refreshGateCookies(context.deps);
    const second = cookieValue(await asked({ site, authorization }));
    expect(second).not.toBe(first);
    expect(tokensOf(site).slice(0, 2)).toEqual([first, second]);

    context.advance(WEEK);
    await refreshGateCookies(context.deps);
    expect(tokensOf(site)).not.toContain(first);
    expect(tokensOf(site)).toContain(second);
  });

  it("forgets every browser when the gate's users change", async () => {
    await staging();
    await suite.api("/projects/shop/services", "POST", { name: "web" });
    const site = twins()[0]?.host ?? "";
    const before = tokensOf(site);

    await suite.api("/server-purpose/users", "POST", { username: "alice" });

    const after = tokensOf(site);
    expect(before).toHaveLength(3);
    expect(after).toHaveLength(3);
    expect(after.some((token) => before.includes(token))).toBe(false);
  });

  it(
    "counts wrong passwords by the address the proxy saw",
    async () => {
      const { username, password } = await staging();
      const wrong = (attempt: number) => basic(username, `wrong-${attempt}`);
      for (let attempt = 0; attempt < 30; attempt += 1) {
        expect((await asked({ authorization: wrong(attempt) })).status).toBe(401);
      }
      // The same wrong password again is not one more guess.
      expect((await asked({ authorization: wrong(0) })).status).toBe(401);
      expect((await asked({ authorization: wrong(30) })).status).toBe(429);
      // Someone else behind the same proxy is not held back.
      const someoneElse = { authorization: basic(username, password), forwardedFor: "198.51.100.8" };
      expect((await asked(someoneElse)).status).toBe(200);
    },
    SLOW_HASHES,
  );

  it(
    "counts a client that asks the panel directly by its own address, whatever it says it is",
    async () => {
      const { username } = await staging();
      const direct = (attempt: number) => ({
        peer: "198.51.100.9",
        forwardedFor: `198.51.100.${100 + attempt}`,
        authorization: basic(username, `wrong-${attempt}`),
      });
      for (let attempt = 0; attempt < 30; attempt += 1) {
        expect((await asked(direct(attempt))).status).toBe(401);
      }
      expect((await asked(direct(30))).status).toBe(429);
    },
    SLOW_HASHES,
  );

  it(
    "counts an IPv6 /64 as one address, since one subscriber holds it whole",
    async () => {
      const { username, password } = await staging();
      const from = (forwardedFor: string, attempt: number) => ({
        forwardedFor,
        authorization: basic(username, `wrong-${attempt}`),
      });
      for (let attempt = 0; attempt < 30; attempt += 1) {
        expect((await asked(from(`2001:db8:1:2::${(attempt + 1).toString(16)}`, attempt))).status).toBe(401);
      }
      expect((await asked(from("2001:db8:1:2:ffff::1", 30))).status).toBe(429);
      const next = { forwardedFor: "2001:db8:1:3::1", authorization: basic(username, password) };
      expect((await asked(next)).status).toBe(200);
    },
    SLOW_HASHES,
  );

  it("asks a client to come back when too many passwords are being checked at once", async () => {
    await staging();
    const answers = await Promise.all(
      Array.from({ length: 12 }, (_, attempt) =>
        asked({
          authorization: basic("nobody", `busy-${attempt}`),
          forwardedFor: `198.51.100.${20 + attempt}`,
        }),
      ),
    );

    const busy = answers.filter((answer) => answer.status === 503);
    expect(busy.length).toBeGreaterThan(0);
    expect(busy[0]?.headers.get("retry-after")).toBe("1");
    expect(answers.every((answer) => answer.status === 401 || answer.status === 503)).toBe(true);
  });

  it("lets nobody in on production, nor for a site it can't name", async () => {
    const { username, password } = await staging();
    expect((await asked({ site: "not a host", authorization: basic(username, password) })).status).toBe(401);

    await setPurpose("production", "PUBLIC 0");
    expect((await asked({ authorization: basic(username, password) })).status).toBe(401);
  });

  describe("opened from the panel", () => {
    /** Through the panel's hop, as a browser follows a link of the panel to the site. */
    const hop = (url: string, cookie = suite.cookie, headers: Record<string, string> = {}) =>
      call<string>(context.app, `/api/v1/server-purpose/open?${new URLSearchParams({ url })}`, {
        cookie,
        headers,
      });
    const unescapeHtml = (value: string) =>
      value
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&quot;", '"')
        .replaceAll("&#39;", "'")
        .replaceAll("&amp;", "&");
    /** What the hop's page sends at once: where, the pass, and the path to land on. */
    const formOf = (page: { body: unknown }) => {
      const html = String(page.body);
      const field = (name: string) =>
        unescapeHtml(new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "");
      return {
        action: unescapeHtml(/<form method="post" action="([^"]*)"/.exec(html)?.[1] ?? ""),
        pass: field("pass"),
        to: field("to"),
      };
    };
    /** The site's address for passes, which the proxy brings to the panel, as the form sends it. */
    const entry = (host: string, form: Record<string, string>) =>
      call(context.app, "/api/proxy-pages/gate-pass", {
        method: "POST",
        rawBody: new URLSearchParams(form).toString(),
        headers: {
          host,
          "x-forwarded-host": host,
          "x-forwarded-proto": "https",
          "content-type": "application/x-www-form-urlencoded",
        },
      });
    const location = (result: { headers: Headers }) => result.headers.get("location") ?? "";

    async function site(): Promise<string> {
      await staging();
      await suite.api("/projects/shop/services", "POST", { name: "web" });
      const host = twins()[0]?.host;
      if (host === undefined) {
        throw new Error("No route of the site");
      }
      return host;
    }

    it("has an address for passes on every host, which the panel answers", async () => {
      const host = await site();

      const entries = allRouters().filter(({ name }) => name.startsWith(ENTRY_ROUTER_PREFIX));
      expect(entries.map(({ router }) => router.rule)).toContain(
        `Host(\`${host}\`) && Path(\`${GATE_PASS_PATH}\`)`,
      );
      const base = routingFiles().find(({ file }) => file === "_base.yaml")?.http.middlewares ?? {};
      expect(base["opsifier-protect-entry-path"]).toEqual({
        replacePath: { path: "/api/proxy-pages/gate-pass" },
      });

      await setPurpose("production", "PUBLIC 1");
      expect(allRouters().some(({ name }) => name.startsWith(ENTRY_ROUTER_PREFIX))).toBe(false);
    });

    it("lets an administrator in without the password, once, on the page the link was for", async () => {
      const host = await site();

      const page = await hop(`https://${host}/reports?week=3&sort=a#top`);
      expect(page.status).toBe(200);
      const form = formOf(page);
      expect(form.action).toBe(`https://${host}${GATE_PASS_PATH}`);
      expect(form.to).toBe("/reports?week=3&sort=a#top");
      expect(form.pass).toMatch(/^[A-Za-z0-9_-]{43}$/);
      // The page may send its one form to that site and nowhere else, and run its one script only.
      const policy = page.headers.get("content-security-policy") ?? "";
      expect(policy).toContain(`form-action https://${host};`);
      for (const [directive, element] of [
        ["script-src", "script"],
        ["style-src", "style"],
      ]) {
        const all = [...String(page.body).matchAll(new RegExp(`<${element}>([^]*?)</${element}>`, "g"))];
        expect(all).toHaveLength(1);
        const digest = createHash("sha256")
          .update(all[0]?.[1] ?? "")
          .digest("base64");
        expect(policy).toContain(`${directive} 'sha256-${digest}';`);
      }
      expect(policy).toContain("default-src 'none'");
      expect(page.headers.get("x-opsifier-page-policy")).toBeNull();

      const landed = await entry(host, { pass: form.pass, to: form.to });
      expect(landed.status).toBe(303);
      expect(location(landed)).toBe(`https://${host}/reports?week=3&sort=a#top`);
      expect(landed.setCookie).toContain("HttpOnly");
      expect(landed.setCookie).toContain("Secure");
      expect(landed.setCookie).toContain("SameSite=Lax");
      expect(landed.setCookie).toContain("Max-Age=604800");
      // The very cookie the right password gives, which the site's routes let through.
      expect(tokensOf(host)[1]).toBe(cookieValue(landed));

      const again = await entry(host, { pass: form.pass, to: form.to });
      expect(again.status).toBe(303);
      expect(again.setCookie).toBeNull();
    });

    it("takes a pass on its own host only, within a minute, and only from a form", async () => {
      const host = await site();
      await suite.api("/projects/shop/services", "POST", { name: "api" });
      const other = twins().find((twin) => twin.host !== host)?.host ?? "";
      const pass = async () => formOf(await hop(`https://${host}/`)).pass;

      expect((await entry(other, { pass: await pass() })).setCookie).toBeNull();

      const late = await pass();
      context.advance(61_000);
      expect((await entry(host, { pass: late })).setCookie).toBeNull();

      // In an address, a pass is refused and left alone: anyone may have read it there.
      const read = await pass();
      const inAddress = await call(
        context.app,
        `/api/proxy-pages/gate-pass?${new URLSearchParams({ pass: read })}`,
        {
          headers: { host, "x-forwarded-host": host, "x-forwarded-proto": "https" },
        },
      );
      expect(inAddress.status).toBe(303);
      expect(location(inAddress)).toBe(`https://${host}/`);
      expect(inAddress.setCookie).toBeNull();
      expect(cookieValue(await entry(host, { pass: read }))).toBe(tokensOf(host)[1]);
    });

    it("gives a member a pass for a site of their projects, and sends them straight to any other", async () => {
      const host = await site();
      await suite.api("/projects", "POST", { name: "other" });
      const viewer = await signInMember(context.app, suite.cookie, "viewer@example.com", [
        { project: "shop", role: "viewer" },
      ]);
      const outsider = await signInMember(context.app, suite.cookie, "outsider@example.com", [
        { project: "other", role: "maintainer" },
      ]);

      expect(formOf(await hop(`https://${host}/`, viewer)).pass).not.toBe("");
      const straight = await hop(`https://${host}/`, outsider);
      expect(straight.status).toBe(302);
      expect(location(straight)).toBe(`https://${host}/`);
    });

    it("sends an API key, a signed-out browser and every site of a server in production straight there", async () => {
      const host = await site();
      const key = await call<CreatedApiKey>(context.app, "/api/v1/me/api-keys", {
        method: "POST",
        body: { name: "automation" },
        cookie: suite.cookie,
        origin: TEST_ORIGIN,
      });

      expect(location(await hop(`https://${host}/a`, ""))).toBe(`https://${host}/a`);
      expect(
        location(await hop(`https://${host}/a`, "", { authorization: `Bearer ${key.body.token}` })),
      ).toBe(`https://${host}/a`);

      await setPurpose("production", "PUBLIC 1");
      expect(location(await hop(`https://${host}/a`))).toBe(`https://${host}/a`);
    });

    it("sends nobody to an address that is not one of this server's sites, nor off the site after", async () => {
      const host = await site();

      for (const url of [
        "https://elsewhere.example/",
        "javascript:alert(1)",
        "not a link",
        `ftp://${host}/`,
      ]) {
        expect((await hop(url)).status, url).toBe(404);
      }
      expect(formOf(await hop(`https://${host}//elsewhere.example/x`)).to).toBe("/");

      for (const to of [
        "//elsewhere.example/",
        "https://elsewhere.example/",
        "/\\elsewhere.example",
        "/\t/elsewhere.example",
        "/\n/elsewhere.example",
      ]) {
        const { pass } = formOf(await hop(`https://${host}/`));
        expect(location(await entry(host, { pass, to })), JSON.stringify(to)).toBe(`https://${host}/`);
      }
    });
  });
});

describe("the credentials", () => {
  it("adds a user with a generated password, shown once, and rotates it", async () => {
    await setPurpose("staging");

    const added = await suite.api<ProtectionUserResult>("/server-purpose/users", "POST", {
      username: "alice",
    });
    expect(added.status).toBe(201);
    const first = added.body.credentials?.password ?? "";
    expect(first).toMatch(/^[a-z2-9]{32}$/);

    const rotated = await suite.api<ProtectionUserResult>(
      `/server-purpose/users/${added.body.user.id}`,
      "PUT",
      {},
    );
    expect(rotated.status).toBe(200);
    expect(rotated.body.credentials?.password).toMatch(/^[a-z2-9]{32}$/);
    expect(rotated.body.credentials?.password).not.toBe(first);

    const stored = readProtection(context.deps.db).users.find((user) => user.username === "alice");
    expect(await bcrypt.compare(first, stored?.passwordHash ?? "")).toBe(false);
    expect(await bcrypt.compare(rotated.body.credentials?.password ?? "", stored?.passwordHash ?? "")).toBe(
      true,
    );
    expect(readFileSync(join(dynamicDir(), "_base.yaml"), "utf8")).toContain(stored?.passwordHash);
  });

  it("takes a password the owner typed and never returns it", async () => {
    await setPurpose("staging");

    const added = await suite.api<ProtectionUserResult>("/server-purpose/users", "POST", {
      username: "bob",
      password: "twelve chars here",
    });

    expect(added.body.credentials).toBeNull();
  });

  it("refuses a short password and a username the proxy could not hold", async () => {
    await setPurpose("staging");

    const short = await suite.api("/server-purpose/users", "POST", { username: "bob", password: "short" });
    const badName = await suite.api("/server-purpose/users", "POST", { username: "a:b" });

    expect(short.status).toBe(400);
    expect(apiErrorOf(short).fields?.password).toBeDefined();
    expect(badName.status).toBe(400);
    expect(apiErrorOf(badName).fields?.username).toBeDefined();
  });

  it("refuses a duplicate username and removing the last user of a protected server", async () => {
    await setPurpose("staging");
    const { users } = (await suite.api<ProtectionUserList>("/server-purpose/users")).body;

    const duplicate = await suite.api("/server-purpose/users", "POST", { username: "opsifier" });
    expect(duplicate.status).toBe(409);

    const last = await suite.api(`/server-purpose/users/${users[0]?.id}`, "DELETE");
    expect(last.status).toBe(409);
    expect(apiErrorOf(last).code).toBe("protection_last_user");
  });

  it("removes a user and applies it", async () => {
    await setPurpose("staging");
    const added = await suite.api<ProtectionUserResult>("/server-purpose/users", "POST", {
      username: "alice",
    });
    const hash =
      readProtection(context.deps.db).users.find((user) => user.username === "alice")?.passwordHash ?? "";

    const removed = await suite.api(`/server-purpose/users/${added.body.user.id}`, "DELETE");

    expect(removed.status).toBe(200);
    expect(readFileSync(join(dynamicDir(), "_base.yaml"), "utf8")).not.toContain(hash);
  });

  it("is refused on a missing user", async () => {
    expect((await suite.api("/server-purpose/users/nope", "PUT", {})).status).toBe(404);
    expect((await suite.api("/server-purpose/users/nope", "DELETE")).status).toBe(404);
  });

  it("lets a service keep its own users behind the gate", async () => {
    await setPurpose("staging");
    await suite.api("/projects/shop/services", "POST", { name: "web" });
    await suite.api("/projects/shop/services/web/basic-auth", "POST", {
      username: "owner",
      password: "a long enough secret",
    });

    const web = routingFiles().find(({ file }) => file === "shop__web.yaml");
    const gate = `${GATE_MIDDLEWARE}-https-shop_web-0`;
    expect(web?.http.routers?.["https-shop_web-0"]?.middlewares).toContain(gate);
    const users =
      (web?.http.middlewares?.[gate] as { basicAuth: { users: string[] } } | undefined)?.basicAuth.users ??
      [];
    expect(users.some((user) => user.startsWith("opsifier:"))).toBe(true);
    expect(users.some((user) => user.startsWith("owner:"))).toBe(true);
    expect(web?.http.routers?.["https-shop_web-0"]?.middlewares).toContain("opsifier-auth-shop_web");
  });

  it("re-renders every file when the credentials change", async () => {
    await setPurpose("staging");
    await suite.api("/projects/shop/services", "POST", { name: "web" });
    await suite.api("/projects/shop/services/web/basic-auth", "POST", {
      username: "owner",
      password: "a long enough secret",
    });
    const { users } = (await suite.api<ProtectionUserList>("/server-purpose/users")).body;

    await suite.api(`/server-purpose/users/${users[0]?.id}`, "PUT", { password: "another long secret" });

    const hash = readProtection(context.deps.db).users[0]?.passwordHash ?? "";
    expect(readFileSync(join(dynamicDir(), "shop__web.yaml"), "utf8")).toContain(hash);
    expect(readFileSync(join(dynamicDir(), "_base.yaml"), "utf8")).toContain(hash);
  });
});

describe("the allowlist", () => {
  beforeEach(async () => {
    await setPurpose("staging");
    await suite.api("/projects/shop/services", "POST", { name: "web" });
  });

  const add = (body: Record<string, unknown>) =>
    suite.api<AllowlistEntry>("/server-purpose/allowlist", "POST", {
      project: "shop",
      service: "web",
      ...body,
    });

  it("adds a route that skips the gate but keeps the header, and records it", async () => {
    const created = await add({ kind: "path", value: "/healthz" });

    expect(created.status).toBe(201);
    const web = routingFiles().find(({ file }) => file === "shop__web.yaml");
    const exempt = Object.entries(web?.http.routers ?? {}).find(([name]) =>
      name.startsWith("opsifier-protect-exempt-https"),
    )?.[1];
    expect(exempt?.rule).toContain("Path(`/healthz`)");
    expect(exempt?.middlewares?.[0]).toBe(NOINDEX_MIDDLEWARE);
    expect(gated(exempt as Router)).toBe(false);

    const { items } = (
      await suite.api<{ items: Array<{ type: string; title: string }> }>("/actions?limit=50")
    ).body;
    expect(items.find((item) => item.type === "server.allowlist")?.title).toBe(
      "Exempt /healthz on shop/web from the server's protection",
    );
  });

  it("lists entries and what they can be added to", async () => {
    await add({ kind: "ip", value: "203.0.113.0/24" });

    const { body } = await suite.api<AllowlistState>("/server-purpose/allowlist");
    expect(body.entries).toMatchObject([
      { kind: "ip", value: "203.0.113.0/24", project: "shop", service: "web" },
    ]);
    expect(body.services).toContainEqual({ project: "shop", service: "web" });
  });

  it("removes an entry and the route with it", async () => {
    const created = await add({ kind: "path", value: "/healthz" });

    const removed = await suite.api(`/server-purpose/allowlist/${created.body.id}`, "DELETE");

    expect(removed.status).toBe(200);
    expect(allRouters().some(({ name }) => name.startsWith("opsifier-protect-exempt-"))).toBe(false);
  });

  it.each([
    ["path", "/"],
    ["path", "/*"],
    ["path", "healthz"],
    ["path", "/a/../b"],
    ["path", "/a//b"],
    ["path", "/a`)||Host(`b"],
    ["path", "/a b"],
    ["path", "/a%2fb"],
    ["path", "/robots.txt"],
    ["ip", "0.0.0.0/0"],
    ["ip", "::/0"],
    ["ip", "10.1.2.3/8"],
    ["ip", "203.0.113.0/33"],
    ["ip", "1.2.3.4/7"],
    ["ip", "999.1.1.1"],
    ["ip", "01.2.3.4"],
    ["ip", "1.2.3.4/08"],
    ["ip", "::ffff:1.2.3.4"],
    ["ip", "2001:db8::/20"],
    ["ip", "2001:db8::1/64"],
    ["ip", "not-an-ip"],
    ["ip", ""],
    ["method", "CONNECT"],
    ["method", "post"],
    ["method", "POST`) || Host(`evil"],
    ["method", ""],
  ])("refuses the %s entry %s", async (kind, value) => {
    const result = await add({ kind, value });

    expect(result.status).toBe(400);
    expect(apiErrorOf(result).fields?.value).toBeDefined();
    expect(allRouters().some(({ name }) => name.startsWith("opsifier-protect-exempt-"))).toBe(false);
  });

  it.each([
    ["path", "/healthz"],
    ["path", "/hooks/*"],
    ["path", "/.well-known/thing"],
    ["ip", "203.0.113.7"],
    ["ip", "203.0.113.0/24"],
    ["ip", "10.0.0.0/8"],
    ["ip", "2001:db8::/32"],
    ["ip", "2001:db8::1"],
  ])("accepts the %s entry %s", async (kind, value) => {
    expect((await add({ kind, value })).status).toBe(201);
  });

  it.each([
    ["POST", "/webform/*"],
    ["OPTIONS", "/api/submit"],
  ])("accepts the method %s on %s", async (value, path) => {
    const created = await add({ kind: "method", value, path });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ kind: "method", value, path });
  });

  it.each([[undefined], ["/"], ["/*"], ["webform"], ["/a`) || Host(`evil"]])(
    "refuses a method on the path %j: alone, it would open every page",
    async (path) => {
      const result = await add({ kind: "method", value: "POST", ...(path === undefined ? {} : { path }) });

      expect(result.status).toBe(400);
      expect(apiErrorOf(result).fields?.path).toBeDefined();
      expect(allRouters().some(({ name }) => name.startsWith("opsifier-protect-exempt-"))).toBe(false);
    },
  );

  it("lets a method past the gate on every route of the service", async () => {
    await suite.api("/projects/shop/services/web/domains", "POST", {
      host: "web.example.test",
      https: false,
    });

    expect((await add({ kind: "method", value: "POST", path: "/webform/*" })).status).toBe(201);

    const exempt = allRouters().filter(({ name }) => name.startsWith("opsifier-protect-exempt-"));
    expect(exempt.length).toBeGreaterThan(0);
    for (const { router } of exempt) {
      expect(router.rule).toMatch(
        /\) && \(Method\(`POST`\) && \(PathPrefix\(`\/webform\/`\) && !PathRegexp\(`[^`]+`\)\)\)$/,
      );
      expect(gated(router)).toBe(false);
    }
  });

  it("closes at its next start the folders an earlier version left a way out of", async () => {
    const web = "/projects/shop/services/web";
    await suite.api(`${web}/domains`, "POST", { host: "app.example.test" });
    await suite.api(`${web}/basic-auth`, "POST", { username: "owner", password: "a long enough secret" });
    await suite.api(`${web}/basic-auth-exceptions`, "POST", { kind: "path", value: "/api/*" });
    await add({ kind: "path", value: "/hooks/*" });
    await add({ kind: "method", value: "POST", path: "/webform/*" });
    const file = join(dynamicDir(), "shop__web.yaml");
    const now = readFileSync(file, "utf8");
    const exposed = async () =>
      (await stateNow()).domains.flatMap(({ host, status }) => (status === "exposed" ? [host] : []));
    expect(await exposed()).toEqual([]);

    // The file as versions up to 0.45.0 wrote it.
    const config = parse(now) as { http: { routers: Record<string, Router> } };
    let changed = 0;
    for (const router of Object.values(config.http.routers)) {
      const rule = router.rule.replace(/\((PathPrefix\(`[^`]*`\)) && !PathRegexp\(`[^`]*`\)\)/g, "$1");
      changed += rule === router.rule ? 0 : 1;
      router.rule = rule;
    }
    expect(changed).toBeGreaterThan(3);
    writeFileSync(file, stringify(config));
    expect(await exposed()).toContain("app.example.test");

    await context.runtime.boot();

    expect(readFileSync(file, "utf8")).toBe(now);
    expect(await exposed()).toEqual([]);
  });

  it("stores a method where a panel rolled back to 0.25.0 still reads everything else", async () => {
    await add({ kind: "method", value: "OPTIONS", path: "/api/*" });
    await add({ kind: "path", value: "/hooks/*" });
    await add({ kind: "method", value: "POST", path: "/webform/*" });
    await add({ kind: "ip", value: "203.0.113.7" });

    // What 0.25.0 parses: a kind it doesn't know makes the whole row unreadable, a key it doesn't know is dropped.
    const earlier = z.object({
      purpose: z.enum(["development", "staging", "production"]).nullable(),
      users: z.array(
        z.object({
          id: z.string(),
          username: z.string(),
          passwordHash: z.string(),
          createdAt: z.iso.datetime(),
        }),
      ),
      allowlist: z.array(
        z.object({
          id: z.string(),
          project: z.string(),
          service: z.string(),
          kind: z.enum(["path", "ip"]),
          value: z.string(),
          createdAt: z.iso.datetime(),
        }),
      ),
    });
    const before = earlier.safeParse(getSetting(context.deps.db, "server_protection"));

    expect(before.success).toBe(true);
    expect(before.data?.allowlist.map(({ value }) => value)).toEqual(["/hooks/*", "203.0.113.7"]);
    expect(readProtection(context.deps.db).allowlist.map(({ kind, value }) => `${kind} ${value}`)).toEqual([
      "method OPTIONS",
      "path /hooks/*",
      "method POST",
      "ip 203.0.113.7",
    ]);
  });

  it("reads each exemption on its own, so one of a later kind leaves the others and the purpose alone", async () => {
    await add({ kind: "path", value: "/hooks/*" });
    const stored = getSetting(context.deps.db, "server_protection") as Record<string, unknown>;
    const later = (kind: string, position: number) => ({
      id: `later-${kind}`,
      project: "shop",
      service: "web",
      kind,
      value: "x",
      createdAt: new Date(0).toISOString(),
      position,
    });
    putSetting(
      context.deps.db,
      "server_protection",
      { ...stored, laterAllowlist: [later("header", 0), "damaged", later("ip", 1)] },
      new Date(),
    );

    const state = readProtection(context.deps.db);
    expect(state.purpose).toBe("staging");
    expect(state.allowlist.map(({ kind, value }) => `${kind} ${value}`)).toEqual(["path /hooks/*", "ip x"]);
  });

  it("refuses an entry for a service that does not exist", async () => {
    const result = await suite.api("/server-purpose/allowlist", "POST", {
      project: "shop",
      service: "ghost",
      kind: "path",
      value: "/x",
    });

    expect(result.status).toBe(404);
  });

  it("refuses the same entry twice", async () => {
    await add({ kind: "path", value: "/x" });

    expect((await add({ kind: "path", value: "/x" })).status).toBe(409);
  });

  it("drops a service's exemptions when the service goes away", async () => {
    await add({ kind: "path", value: "/x" });

    await context.deps.proxy.removeService("shop", "web");

    expect(readProtection(context.deps.db).allowlist).toEqual([]);
  });
});

describe("the protection report", () => {
  it("reports a route whose file was changed by hand as exposed, ahead of the others", async () => {
    await setPurpose("staging");
    await suite.api("/projects/shop/services", "POST", { name: "web" });
    await suite.api("/projects/shop/services", "POST", { name: "api" });
    const file = join(dynamicDir(), "shop__web.yaml");
    const edited = parse(readFileSync(file, "utf8")) as { http: { routers: Record<string, Router> } };
    for (const router of Object.values(edited.http.routers)) {
      router.middlewares = [];
    }
    writeFileSync(file, JSON.stringify(edited));

    const state = await stateNow();

    expect(state.protectedCount).toBe(1);
    expect(state.totalCount).toBe(2);
    expect(state.domains[0]?.status).toBe("exposed");
    expect(state.domains[0]?.service).toBe("web");
    expect(state.domains[1]?.status).toBe("protected");
  });

  it("treats every domain as public on production", async () => {
    await suite.api("/projects/shop/services", "POST", { name: "web" });

    expect(await stateNow()).toMatchObject({
      protection: false,
      protectedCount: 0,
      totalCount: 1,
      problems: [],
    });
  });
});

describe("the guard", () => {
  it("is the only thing in the code that writes into the proxy's directory", async () => {
    const root = join(__dirname, "..", "..");
    const nodeFs = await import("node:fs");
    const offenders: string[] = [];
    const walk = (directory: string): void => {
      for (const entry of nodeFs.readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          walk(path);
        } else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) {
          const text = nodeFs.readFileSync(path, "utf8");
          if (
            /traefikDynamicDir|traefik\/dynamic/.test(text) &&
            !path.endsWith(join("core", "config", "index.ts")) &&
            !path.endsWith("runtime.ts") &&
            !path.endsWith(join("testing", "harness.ts"))
          ) {
            offenders.push(path.replace(root, ""));
          }
        }
      }
    };
    walk(root);

    expect(offenders).toEqual([]);
  });

  it("passes every write through the guard even for a route the compilers never saw", async () => {
    await setPurpose("staging");

    await context.deps.proxy.writeOwnFile("_added.yaml", {
      http: {
        routers: { added: { rule: "Host(`added.example.test`)", service: "s", entryPoints: ["web"] } },
      },
    });

    expect(existsSync(join(dynamicDir(), "_added.yaml"))).toBe(true);
    const added = parse(readFileSync(join(dynamicDir(), "_added.yaml"), "utf8")) as {
      http: { routers: Record<string, Router> };
    };
    expect(gated(added.http.routers.added as Router)).toBe(true);
  });
});
