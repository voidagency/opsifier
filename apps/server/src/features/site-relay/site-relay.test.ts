import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { DomainsOverview } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RELAY_FILE } from "../../core/proxy";
import { apiErrorOf, call, setupAdmin, type TestContext } from "../../testing/harness";
import { as, joinNode, startPanel, type TestEngine, until } from "../../testing/nodes";
import { makeCertificate } from "../certificates/testing";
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
      siteRelaysOf(context.deps).againAtMs = [30, 60];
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
});
