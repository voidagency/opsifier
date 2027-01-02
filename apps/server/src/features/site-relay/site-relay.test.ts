import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { BasicAuthEntry, DomainsOverview, SetServerPurposeResult } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RELAY_FILE } from "../../core/proxy";
import { apiErrorOf, call, setupAdmin, type TestContext } from "../../testing/harness";
import { as, impersonate, joinNode, startPanel, type TestEngine, until } from "../../testing/nodes";
import { makeCertificate } from "../certificates/testing";
import { listLinkServices } from "../nodes/engine";
import { nodesOf } from "../nodes/manager";
import { seedProtection } from "../server-purpose/repo";
import { putSetting } from "../system/repo";
import { SERVER_IP_KEY } from "../system/service";
import type { Answer } from "./dns";
import { siteRelaysOf } from "./panel";

const HERE = "192.0.2.1";
const NODE = "203.0.113.7";

let context: TestContext;
let admin: string;
let engine: TestEngine;
/** Where each name leads. A name that isn't there leads nowhere, and `null` is a DNS that doesn't answer. */
let dns: Record<string, string[] | Answer | null>;

beforeEach(async () => {
  dns = {};
  const panel = await startPanel();
  context = panel.context;
  putSetting(context.deps.db, SERVER_IP_KEY, HERE, new Date());
  siteRelaysOf(context.deps).resolve = async (host) => {
    const found = (host in dns ? dns[host] : host === NODE ? [NODE] : []) ?? null;
    return Array.isArray(found) ? { addresses: found, complete: true } : found;
  };
  admin = await setupAdmin(context.app);
  engine = await joinNode(panel, admin, "front", NODE);
  await send("POST", "/projects", { name: "shop" });
});

afterEach(async () => {
  await context.close();
  await engine.close();
});

const send = <T>(method: string, path: string, body?: unknown) =>
  call<T>(context.app, `/api/v1${path}`, { ...as(admin), method, ...(body === undefined ? {} : { body }) });

interface Routing {
  http?: {
    routers?: Record<string, { rule: string; entryPoints: string[]; middlewares?: string[]; tls?: unknown }>;
    services?: Record<
      string,
      { loadBalancer: { servers: Array<{ url: string }>; serversTransport?: string } }
    >;
    serversTransports?: Record<string, { serverName: string }>;
    middlewares?: Record<string, { basicAuth?: { users: string[]; removeHeader?: boolean } }>;
  };
  tcp?: unknown;
}

const filesOf = async ({ deps }: TestContext): Promise<Record<string, Routing>> =>
  Object.fromEntries((await deps.proxy.readAll()).map(({ file, config }) => [file, config as Routing]));
const here = (file: string) => filesOf(context).then((files) => files[file]);
const there = (file: string) => filesOf(engine.context).then((files) => files[file]);

const addDomain = (service: string, host: string, more: object = {}) =>
  send("POST", `/projects/shop/services/${service}/domains`, { host, port: 80, https: true, ...more });

/** Once the panel has heard of the node's services and looked at where their names lead. */
async function settled(): Promise<void> {
  await Promise.all(
    nodesOf(context.deps)
      .connected()
      .map((remote) => remote.refresh()),
  );
  await siteRelaysOf(context.deps).refresh();
}

describe("a site of a node whose name leads to the panel's server", () => {
  beforeEach(async () => {
    await send("POST", "/projects/shop/services", { name: "site", node: "front" });
  });

  it("is passed on to the node by the panel's own proxy", async () => {
    dns["shop.example.com"] = [HERE];
    expect((await addDomain("site", "shop.example.com")).status).toBe(201);
    await settled();

    const relay = await here("shop__site.yaml");
    const routers = Object.values(relay?.http?.routers ?? {});
    expect(routers.map(({ entryPoints }) => entryPoints)).toEqual([["web"], ["websecure"]]);
    expect(routers.every(({ rule }) => rule.includes("Host(`shop.example.com`)"))).toBe(true);
    expect(routers[1]?.tls).toMatchObject({ domains: [{ main: "shop.example.com" }] });
    const [service] = Object.values(relay?.http?.services ?? {});
    expect(service?.loadBalancer.servers).toEqual([{ url: `https://${NODE}:443` }]);
    const transports = (await here("_relays.yaml"))?.http?.serversTransports ?? {};
    expect(Object.keys(transports)).toEqual([service?.loadBalancer.serversTransport]);

    const routes = (await there("shop__site.yaml"))?.http?.routers ?? {};
    const passedOn = Object.entries(routes).filter(([name]) => name.startsWith("relayed-"));
    expect(passedOn).toHaveLength(1);
    expect(passedOn[0]?.[1]).toMatchObject({ entryPoints: ["relayed"] });
    // The panel's server holds the certificate of that name: the node asks for none.
    expect(
      JSON.stringify(Object.values(routes).filter(({ rule }) => rule.includes("shop.example.com"))),
    ).not.toContain("certResolver");
    expect(await there(RELAY_FILE)).toHaveProperty("tcp");
  });

  it("has the certificate of the server its visitors reach", async () => {
    const issued = async (at: TestContext, host: string) => {
      const { certificate } = makeCertificate({ names: [host] });
      mkdirSync(join(at.dataDir, "traefik"), { recursive: true });
      writeFileSync(
        join(at.dataDir, "traefik", "acme.json"),
        JSON.stringify({
          letsencrypt: {
            Certificates: [
              { domain: { main: host }, certificate: Buffer.from(certificate).toString("base64"), key: "" },
            ],
          },
        }),
      );
    };
    const states = async () => {
      const { body } = await send<DomainsOverview>("GET", "/domains");
      return Object.fromEntries(body.domains.map(({ host, tls }) => [host, tls]));
    };
    dns["shop.example.com"] = [HERE];
    dns["direct.example.com"] = [NODE];
    await addDomain("site", "shop.example.com");
    await addDomain("site", "direct.example.com");
    await settled();
    expect(await states()).toMatchObject({
      "shop.example.com": "pending",
      "direct.example.com": "pending",
    });

    await issued(context, "shop.example.com");
    await issued(engine.context, "direct.example.com");
    expect(await states()).toMatchObject({ "shop.example.com": "issued", "direct.example.com": "issued" });

    // What this server holds for a name that leads to the node is of no use to anybody.
    await issued(context, "direct.example.com");
    await issued(engine.context, "shop.example.com");
    expect(await states()).toMatchObject({ "shop.example.com": "pending", "direct.example.com": "pending" });
  });

  it("stops being passed on once its name leads elsewhere, and not because DNS doesn't answer", async () => {
    dns["shop.example.com"] = [HERE];
    await addDomain("site", "shop.example.com");
    await settled();
    dns["shop.example.com"] = null;
    await settled();
    expect(await here("shop__site.yaml")).toBeDefined();

    dns["shop.example.com"] = [NODE];
    await settled();
    expect(await here("shop__site.yaml")).toBeUndefined();
    const routes = (await there("shop__site.yaml"))?.http?.routers ?? {};
    expect(Object.keys(routes).some((name) => name.startsWith("relayed-"))).toBe(false);
    expect(JSON.stringify(routes)).toContain("certResolver");
  });

  it("keeps being passed on when DNS only answers for half of its name", async () => {
    dns["shop.example.com"] = [HERE, "2001:db8::1"];
    await addDomain("site", "shop.example.com");
    await settled();

    // Its IPv6 address alone says nothing of the other one, which nobody answered for.
    dns["shop.example.com"] = { addresses: ["2001:db8::1"], complete: false };
    await settled();
    expect(await here("shop__site.yaml")).toBeDefined();
    const kept = Object.values((await there("shop__site.yaml"))?.http?.routers ?? {}).filter(({ rule }) =>
      rule.includes("shop.example.com"),
    );
    expect(kept.some(({ entryPoints }) => entryPoints.includes("relayed"))).toBe(true);
    expect(JSON.stringify(kept)).not.toContain("certResolver");

    // The one that leads here is enough by itself, for a name nobody knew yet too.
    dns["new.example.com"] = { addresses: [HERE], complete: false };
    await addDomain("site", "new.example.com");
    await settled();
    expect(JSON.stringify(await here("shop__site.yaml"))).toContain("new.example.com");

    dns["shop.example.com"] = ["2001:db8::1"];
    await settled();
    expect(JSON.stringify(await here("shop__site.yaml"))).not.toContain("shop.example.com");
  });

  describe("with a DNS that had no answer the first time", () => {
    beforeEach(async () => {
      dns["shop.example.com"] = null;
      await addDomain("site", "shop.example.com");
    });

    it("is looked up again soon, rather than at the next round", async () => {
      // Counted from the first time it had no answer, which a slow machine has left behind by now.
      siteRelaysOf(context.deps).againAtMs = [30, 60, 500, 2_000, 5_000];
      await settled();
      expect(await here("shop__site.yaml")).toBeUndefined();

      dns["shop.example.com"] = [HERE];
      await until(
        () => here("shop__site.yaml"),
        (relay) => relay !== undefined,
      );
    });

    it("is left to the rounds when it never answers", async () => {
      const relays = siteRelaysOf(context.deps);
      relays.againAtMs = [20, 40];
      let asked = 0;
      const { resolve } = relays;
      relays.resolve = (host) => {
        asked += host === "shop.example.com" ? 1 : 0;
        return resolve(host);
      };
      await settled();
      await sleep(200);
      const once = asked;
      expect(once).toBeGreaterThan(1);
      await sleep(200);
      expect(asked).toBe(once);
    });
  });

  it("goes with its service", async () => {
    dns["shop.example.com"] = [HERE];
    await addDomain("site", "shop.example.com");
    await settled();
    await send("DELETE", "/projects/shop/services/site", { confirm: "site" });
    await until(
      () => here("shop__site.yaml"),
      (file) => file === undefined,
    );
  });

  it("never takes a name this server answers itself, and nobody here takes its own", async () => {
    dns["shop.example.com"] = [HERE];
    dns["news.example.com"] = [HERE];
    await send("POST", "/projects", { name: "press" });
    await send("POST", "/projects/press/services", { name: "news" });
    await send("POST", "/projects/press/services/news/domains", {
      host: "news.example.com",
      port: 80,
      https: true,
    });
    await addDomain("site", "news.example.com");
    await addDomain("site", "shop.example.com");
    await settled();
    expect(JSON.stringify(await here("shop__site.yaml"))).not.toContain("news.example.com");

    const refused = await send("POST", "/projects/press/services/news/domains", {
      host: "shop.example.com",
      port: 80,
      https: true,
    });
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("domain_taken");
  });

  it("is sent on to its new name from here, before the password", async () => {
    dns["old.example.com"] = [HERE];
    await send("PUT", "/server-purpose", { purpose: "staging" });
    await addDomain("site", "new.example.com");
    const old = await addDomain("site", "old.example.com", { redirectTo: "new.example.com" });
    await settled();

    const visitors = async () => {
      const { http } = (await here("shop__site.yaml")) ?? {};
      const [name = ""] = Object.keys(http?.routers ?? {}).filter((one) => one.startsWith("https-"));
      return { chain: http?.routers?.[name]?.middlewares ?? [], file: JSON.stringify(http) };
    };
    const { chain, file } = await visitors();
    expect(chain.findIndex((name) => name.startsWith("opsifier-send-on-"))).toBe(1);
    expect(chain[2]).toBe("opsifier-protect-gate");
    expect(file).toContain("https://new.example.com$");

    // It leads to the site again, and asks again.
    const { id } = old.body as { id: string };
    const path = `/projects/shop/services/site/domains/${id}`;
    await send("PUT", path, { host: "old.example.com", port: 80, redirectTo: null });
    await settled();
    const after = await visitors();
    expect(after.chain[1]).toMatch(/^opsifier-protect-/);
    expect(after.file).not.toContain("send-on");
  });

  it("asks for the password of the panel's server, once", async () => {
    dns["shop.example.com"] = [HERE];
    await addDomain("site", "shop.example.com");
    seedProtection(engine.context.deps.db, "staging", new Date());
    await send("PUT", "/server-purpose", { purpose: "staging" });
    await settled();
    const isGated = (file: Routing | undefined, entry: string) =>
      Object.values(file?.http?.routers ?? {})
        .filter(({ rule, entryPoints }) => rule.includes("shop.example.com") && entryPoints.includes(entry))
        .some(
          ({ middlewares }) => middlewares?.some((name) => name.startsWith("opsifier-protect-")) === true,
        );
    expect(isGated(await here("shop__site.yaml"), "websecure")).toBe(true);
    // Another change is what has the node write its routes again, under a purpose this test gave it.
    await engine.context.deps.proxy.discard(RELAY_FILE);
    await addDomain("site", "shop2.example.com");
    dns["shop2.example.com"] = [HERE];
    await settled();
    expect(isGated(await there("shop__site.yaml"), "websecure")).toBe(true);
    expect(isGated(await there("shop__site.yaml"), "relayed")).toBe(false);

    const { confirmation } = (await send<{ confirmation: string }>("GET", "/server-purpose")).body;
    expect(confirmation).toBe("PUBLIC 2");
    const exempted = { project: "shop", service: "site", kind: "path", value: "/hook" };
    expect((await send("POST", "/server-purpose/allowlist", exempted)).status).toBe(201);

    // Once the panel's server asks for nothing, the node's own password holds for them as well.
    await send("PUT", "/server-purpose", { purpose: "production", confirm: confirmation });
    await until(
      async () => isGated(await there("shop__site.yaml"), "relayed"),
      (gated) => gated,
    );
    expect(isGated(await here("shop__site.yaml"), "websecure")).toBe(false);
  });

  it("is opened by an address only to who comes straight to it", async () => {
    dns["shop.example.com"] = [HERE];
    await addDomain("site", "shop.example.com");
    await send("PUT", "/nodes/front/server-purpose", { purpose: "staging" });
    await settled();
    // Every visitor passed on comes from the node's own loopback, whoever they are.
    for (const value of ["127.0.0.1", "203.0.113.0/24"]) {
      const exempted = { project: "shop", service: "site", kind: "ip", value };
      expect((await send("POST", "/nodes/front/server-purpose/allowlist", exempted)).status).toBe(201);
    }

    const routers = Object.values((await there("shop__site.yaml"))?.http?.routers ?? {});
    const opened = (entry: string) =>
      routers
        .filter(({ rule, entryPoints }) => entryPoints.includes(entry) && rule.includes("ClientIP("))
        .map(({ rule }) => /ClientIP\(`(.*?)`\)/.exec(rule)?.[1]);
    expect(opened("websecure")).toEqual(expect.arrayContaining(["127.0.0.1", "203.0.113.0/24"]));
    expect(opened("relayed")).toEqual([]);
    expect(routers.some(({ entryPoints }) => entryPoints.includes("relayed"))).toBe(true);
  });

  describe("and that has users of its own", () => {
    const SITE = "/projects/shop/services/site";
    const ROUTE = "https-shop_site-0";
    /** The gate of one route here: whom it lets through, and whether it takes their password off. */
    const gateOf = async (route = ROUTE, file = "shop__site.yaml") => {
      const { http } = (await here(file)) ?? {};
      const own = http?.middlewares?.[`opsifier-protect-gate-${route}`]?.basicAuth;
      return {
        chain: http?.routers?.[route]?.middlewares ?? [],
        users: own?.users.map((user) => user.split(":")[0]),
        removeHeader: own?.removeHeader,
      };
    };
    const hashOf = async () =>
      (await there("shop__site.yaml"))?.http?.middlewares?.["opsifier-auth-shop_site"]?.basicAuth?.users;
    let shared: string;

    beforeEach(async () => {
      dns["shop.example.com"] = [HERE];
      await addDomain("site", "shop.example.com");
      seedProtection(engine.context.deps.db, "staging", new Date());
      const chosen = await send<SetServerPurposeResult>("PUT", "/server-purpose", { purpose: "staging" });
      shared = chosen.body.credentials?.username ?? "";
      expect(shared).not.toBe("");
    });

    const addUser = async (username = "client") => {
      const added = await send<BasicAuthEntry>("POST", `${SITE}/basic-auth`, {
        username,
        password: "one-of-its-own",
      });
      expect(added.status).toBe(201);
      await settled();
      return added.body.id;
    };

    it("lets them through to it, and it asks them itself", async () => {
      const id = await addUser();

      expect(await gateOf()).toEqual({
        chain: ["opsifier-protect-noindex", `opsifier-protect-gate-${ROUTE}`, "opsifier-error-bad-gateway"],
        users: ["client"],
        removeHeader: false,
      });
      const { http } = (await there("shop__site.yaml")) ?? {};
      const passedOn = Object.values(http?.routers ?? {}).filter(({ entryPoints }) =>
        entryPoints.includes("relayed"),
      );
      expect(passedOn).toHaveLength(1);
      const asked = passedOn[0]?.middlewares ?? [];
      expect(asked).toContain("opsifier-auth-shop_site");
      expect(asked.filter((name) => name.startsWith("opsifier-protect-gate"))).toEqual([]);
      expect(await hashOf()).toEqual(
        (await here("shop__site.yaml"))?.http?.middlewares?.[`opsifier-protect-gate-${ROUTE}`]?.basicAuth
          ?.users,
      );

      // Without any, the server's own password is the one again.
      expect((await send("DELETE", `${SITE}/basic-auth/${id}`)).status).toBe(200);
      await settled();
      const after = await gateOf();
      expect(after.users).toBeUndefined();
      expect(after.chain).toContain("opsifier-protect-remember-check");
      expect(JSON.stringify(await here("shop__site.yaml"))).not.toContain("asked-there");
    });

    it("takes either password where it asks for none", async () => {
      dns["open.example.com"] = [HERE];
      const spared = (await addDomain("site", "open.example.com")).body as { id: string };
      await addUser();
      const refusals = await Promise.all(
        [
          { kind: "path", value: "/hook" },
          { kind: "method", value: "POST", path: "/form/*" },
          { kind: "ip", value: "198.51.100.7" },
          { kind: "domain", value: spared.id },
        ].map((exception) => send("POST", `${SITE}/basic-auth-exceptions`, exception)),
      );
      expect(refusals.map(({ status }) => status)).toEqual([201, 201, 201, 201]);
      await settled();

      const { http } = (await here("shop__site.yaml")) ?? {};
      const twin = http?.routers?.[`opsifier-except-${ROUTE}`]?.rule ?? "";
      expect(twin).toContain("Path(`/hook`)");
      expect(twin).toContain("Method(`POST`)");
      // The node only ever sees an address of its own there, so it asks all the same.
      expect(twin).not.toContain("ClientIP");
      const spares = Object.entries((await there("shop__site.yaml"))?.http?.routers ?? {}).filter(
        ([name, { rule }]) => name.startsWith("opsifier-except-") && rule.includes("shop.example.com"),
      );
      const ruleAt = (entry: string) =>
        spares.find(([, { entryPoints }]) => entryPoints.includes(entry))?.[1].rule ?? "";
      expect(ruleAt("websecure")).toContain("ClientIP(`198.51.100.7`)");
      expect(ruleAt("relayed")).toBe(twin);
      const either = { users: [shared, "client"], removeHeader: true };
      expect(await gateOf(`opsifier-except-${ROUTE}`)).toMatchObject(either);
      expect(await gateOf("https-shop_site-1")).toMatchObject(either);
      expect(await gateOf()).toMatchObject({ users: ["client"], removeHeader: false });
    });

    it("tells nobody else who they are", async () => {
      await addUser();
      const [hash = ""] = (await hashOf()) ?? [];
      expect(hash).toMatch(/^client:\$2/);

      for (const path of ["/domains", "/nodes", "/projects", "/projects/shop", SITE, "/server-purpose"]) {
        const answer = await send("GET", path);
        expect(answer.status).toBe(200);
        expect(JSON.stringify(answer.body)).not.toContain(hash.split(":")[1]);
      }
    });

    it("opens the web tools of a node's databases too", async () => {
      const made = await send("POST", "/projects/shop/databases", {
        name: "db",
        engine: "postgres",
        node: "front",
      });
      expect(made.status).toBe(201);
      await until(
        async () => (await send<{ status: string }>("GET", "/projects/shop/services/db")).body.status,
        (status) => status === "running",
      );
      expect((await send("POST", "/projects/shop/services/db/companions/pgweb")).status).toBe(202);
      const host = await until(
        async () => {
          const { body } = await send<{ companions: Array<{ tool: string; url: string | null }> }>(
            "GET",
            "/projects/shop/services/db/companions",
          );
          return body.companions.find(({ tool }) => tool === "pgweb")?.url ?? "";
        },
        (url) => url !== "",
      );
      dns[new URL(host).hostname] = [HERE];
      await settled();

      expect(await gateOf("https-shop_db-0", "shop__db.yaml")).toMatchObject({
        users: ["opsifier"],
        removeHeader: false,
      });
    });

    it("believes nothing it can't read of what a node says", async () => {
      await addUser();
      const [own] = await listLinkServices(engine.context.deps);
      const route = own?.routes.find(({ host }) => host === "shop.example.com");
      const sound = `$2b$10$${"a".repeat(53)}`;
      let basicAuth: unknown;
      impersonate(engine, (path) =>
        path.endsWith("/link/services")
          ? Response.json({ services: [{ ...own, routes: [{ ...route, basicAuth }] }] })
          : undefined,
      );
      const said = async (value: unknown) => {
        basicAuth = value;
        await settled();
        return gateOf();
      };

      // One that would keep this server busy for hours, one that is no hash, and one cut in two.
      const wrong = [`slow:$2b$31$${"a".repeat(53)}`, "plain:text", `two words:${sound}`, "alone"];
      expect((await said({ users: [...wrong, `client:${sound}`] })).users).toEqual(["client"]);
      for (const nothing of [{ users: wrong }, { users: "client" }, "client", 7, null]) {
        const { users, chain } = await said(nothing);
        expect(users).toBeUndefined();
        expect(chain).toContain("opsifier-protect-remember-check");
      }
      const unknown = { kind: "phase-of-the-moon", value: "full" };
      await said({ users: [`client:${sound}`], exceptions: [unknown, { kind: "path", value: "/`) || (`" }] });
      expect((await gateOf()).users).toEqual(["client"]);
      expect(JSON.stringify(await here("shop__site.yaml"))).not.toContain("opsifier-except-");
    });
  });
});
