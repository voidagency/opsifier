import type { AllowlistState, Approval, CreatedApiKey, DirectVisitorsState } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { actions, nodes } from "../../core/db/schema";
import {
  apiErrorOf,
  call,
  listenOnLoopback,
  setupAdmin,
  splitCredentials,
  type TestContext,
} from "../../testing/harness";
import {
  as,
  joinNode,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  until,
  waitForNode,
} from "../../testing/nodes";
import { KEY, StandInDns } from "../direct-visitors/testing";
import { nodesOf } from "../nodes/manager";
import { seedProtection } from "../server-purpose/repo";
import { siteRelaysOf } from "../site-relay/panel";

const ALLOWLIST = "/api/v1/nodes/front/server-purpose/allowlist";
const FILES = { project: "shop", service: "web", kind: "path", value: "/files/*" };

let context: TestContext;
let ssh: SimulatedSsh;
let engine: TestEngine;
let admin: string;
let key: string;

const send = <T = unknown>(method: string, path: string, body?: unknown) =>
  call<T>(context.app, path, { ...as(admin), method, ...(body === undefined ? {} : { body }) });
const ask = (method: string, path: string, body?: unknown) =>
  call<Approval>(context.app, "/api/v1/approvals", {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
    body: {
      reason: "Its pictures don't show",
      calls: [{ method, path, ...(body === undefined ? {} : { body }) }],
    },
  });
const approve = async (id: string) => {
  const { revision } = (await send<Approval>("GET", `/api/v1/approvals/${id}`)).body;
  return send<Approval>("POST", `/api/v1/approvals/${id}/approve`, { revision });
};

beforeEach(async () => {
  ({ context, ssh } = await startPanel());
  admin = await setupAdmin(context.app);
  engine = await joinNode({ context, ssh }, admin, "front");
  await send("POST", "/api/v1/projects", { name: "shop" });
  const made = await send("POST", "/api/v1/projects/shop/services/definition", {
    name: "web",
    node: "front",
    source: { type: "image", image: "nginx:1" },
    domains: [{ host: "web.example.com", port: 80 }],
    deploy: false,
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  key = (await send<CreatedApiKey>("POST", "/api/v1/me/api-keys", { name: "robot", level: "write" })).body
    .token;
});

afterEach(async () => {
  await context.close();
  await engine.close();
});

describe("asking for something on another server", () => {
  it("does it there, and its activity log names the person and the key", async () => {
    await send("PUT", "/api/v1/nodes/front/server-purpose", { purpose: "staging" });

    const { status, body: asked } = await ask("POST", ALLOWLIST, FILES);
    expect(status, JSON.stringify(asked)).toBe(201);
    expect(asked.calls[0]?.what).toMatchObject({
      action: "exemption_path",
      server: "front",
      addresses: expect.arrayContaining(["web.example.com"]),
    });
    const { body: done } = await approve(asked.id);

    expect(done.status, JSON.stringify(done.calls)).toBe("done");
    expect(done.calls[0]?.outcome).toMatchObject({ status: 201, answer: FILES });
    expect((await send<AllowlistState>("GET", ALLOWLIST)).body.entries).toMatchObject([FILES]);
    // Not on the panel's own server, whose page is another one.
    expect((await send<AllowlistState>("GET", "/api/v1/server-purpose/allowlist")).body.entries).toEqual([]);

    const there = engine.context.deps.db.select().from(actions).all();
    expect(there.filter(({ type }) => type === "server.allowlist")).toMatchObject([
      { origin: "session", actorEmail: "admin@example.com", originDetail: "asked by the API key robot" },
    ]);
  });

  it("goes there the same way when it arrives over the network", async () => {
    await send("PUT", "/api/v1/nodes/front/server-purpose", { purpose: "staging" });
    const server = await listenOnLoopback(context.app);
    try {
      const { cookie, binding } = splitCredentials(admin);
      const post = async (path: string, headers: Record<string, string>, body?: unknown) =>
        (await (
          await fetch(`${server.url}/api/v1/approvals${path}`, {
            method: "POST",
            headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          })
        ).json()) as Approval;
      const person = { cookie, origin: server.url, "x-opsifier-binding": binding ?? "" };
      const add = await post(
        "",
        { authorization: `Bearer ${key}` },
        { reason: "why", calls: [{ method: "POST", path: ALLOWLIST, body: FILES }] },
      );

      const added = await post(`/${add.id}/approve`, person, { revision: add.revision });

      expect(added.status, JSON.stringify(added)).toBe("done");
      const { entries } = (await send<AllowlistState>("GET", ALLOWLIST)).body;
      expect(entries).toMatchObject([FILES]);
      // This one's call has no body, while whoever approves it sends one.
      const removal = await post(
        "",
        { authorization: `Bearer ${key}` },
        { reason: "why", calls: [{ method: "DELETE", path: `${ALLOWLIST}/${entries[0]?.id}` }] },
      );
      const { revision } = removal;
      expect((await post(`/${removal.id}/approve`, person, { revision })).status).toBe("done");
      expect((await send<AllowlistState>("GET", ALLOWLIST)).body.entries).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("restarts the proxy of that server, and of no other", async () => {
    const { body: asked } = await ask("POST", "/api/v1/nodes/front/server/proxy/restart");
    expect(asked.calls[0]?.what).toMatchObject({ title: "Restart the proxy of front", server: "front" });

    const { body: done } = await approve(asked.id);

    expect(done.calls[0]?.outcome).toMatchObject({ status: 202, answer: { type: "proxy.restart" } });
  });

  it("never takes a server that is gone for one where nothing is left to close", async () => {
    await send("PUT", "/api/v1/nodes/front/server-purpose", { purpose: "staging" });
    await send("POST", ALLOWLIST, FILES);
    const { entries } = (await send<AllowlistState>("GET", ALLOWLIST)).body;
    const { body: asked } = await ask("DELETE", `${ALLOWLIST}/${entries[0]?.id}`);
    expect(asked.calls[0]?.what).toMatchObject({ action: "exemption_removed", server: "front" });
    context.deps.db.update(nodes).set({ name: "renamed" }).where(eq(nodes.name, "front")).run();

    const { body: failed } = await approve(asked.id);

    expect(failed.status).toBe("failed");
    expect(failed.calls[0]?.outcome?.status).toBe(404);
  });

  it("says that the server has to be updated first when it runs another version", async () => {
    context.deps.db.update(nodes).set({ version: "0.1.0" }).run();

    const refused = await ask("POST", ALLOWLIST, FILES);

    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused)).toMatchObject({
      code: "node_outdated",
      params: { node: "front", version: "0.1.0", call: 1 },
    });
  });

  it("is refused at once when that server is not there, and says so when it left meanwhile", async () => {
    await send("PUT", "/api/v1/nodes/front/server-purpose", { purpose: "staging" });
    const { body: asked } = await ask("POST", ALLOWLIST, FILES);

    ssh.servers.delete("203.0.113.7");
    ssh.cut("203.0.113.7");
    await waitForNode(context, admin, "front", "unreachable");

    const refused = await ask("POST", ALLOWLIST, { ...FILES, value: "/others/*" });
    expect([refused.status, apiErrorOf(refused).code]).toEqual([503, "node_unreachable"]);
    const { body: failed } = await approve(asked.id);
    expect(failed.status).toBe("failed");
    expect(failed.calls[0]?.outcome).toMatchObject({
      status: 503,
      answer: { error: { code: "node_unreachable" } },
    });
  });
});

describe("asking for another way for visitors", () => {
  const DIRECT = "/api/v1/direct-visitors/front";
  let dns: StandInDns;
  const now = async () => (await send<DirectVisitorsState>("GET", "/api/v1/direct-visitors")).body.servers[0];

  beforeEach(async () => {
    dns = new StandInDns(context, ["203.0.113.10"]);
    expect((await send("POST", "/api/v1/dns/accounts", { name: "Domains", ...KEY })).status).toBe(201);
    await Promise.all(
      nodesOf(context.deps)
        .connected()
        .map((remote) => remote.refresh()),
    );
    await siteRelaysOf(context.deps).refresh();
    await until(now, (server) => (server?.sites.length ?? 0) > 0);
  });

  it("says which sites it is about", async () => {
    const { body: asked } = await ask("PUT", DIRECT, { on: true });
    expect(asked.calls[0]?.what).toEqual({
      action: "visitors_direct",
      title: "Send the visitors of every site of front straight to it",
      server: "front",
      project: null,
      service: null,
      values: {},
      addresses: expect.arrayContaining(["web.example.com"]),
    });

    expect((await approve(asked.id)).body.status).toBe("done");
    expect((await now())?.on).toBe(true);
    await until(
      () => dns.recordsOf("web.example.com"),
      ({ A }) => A?.[0] === "203.0.113.10",
    );
  });

  it("never opens sites by surprise, and warns whoever is asked", async () => {
    seedProtection(context.deps.db, "staging", new Date());
    expect((await now())?.password).toBe("lost");

    expect(apiErrorOf(await ask("PUT", DIRECT, { on: true })).code).toBe("direct_password_lost");
    const { body: asked } = await ask("PUT", DIRECT, { on: true, withoutPassword: true });
    expect(asked.calls[0]?.what.values).toEqual({ open: "yes" });

    const site = `${DIRECT}/names/web.example.com`;
    expect(apiErrorOf(await ask("PUT", site, { direct: true })).code).toBe("direct_password_lost");
    const { body: one } = await ask("PUT", site, { direct: true, withoutPassword: true });
    expect(one.calls[0]?.what).toMatchObject({
      action: "site_direct",
      title: "Send the visitors of web.example.com straight to front",
      values: { value: "web.example.com", open: "yes" },
    });
    expect((await now())?.on).toBe(false);
  });

  it("opens nothing that whoever approved it was not warned of", async () => {
    // Said ahead, while both servers ask for the same password.
    seedProtection(context.deps.db, "staging", new Date());
    seedProtection(engine.context.deps.db, "staging", new Date());
    const { body: asked } = await ask("PUT", DIRECT, { on: true, withoutPassword: true });
    expect(asked.calls[0]).toMatchObject({
      body: { on: true, withoutPassword: false },
      what: { values: {} },
    });

    seedProtection(engine.context.deps.db, "production", new Date());
    expect((await now())?.password).toBe("lost");
    const { body: failed } = await approve(asked.id);

    expect(failed.calls[0]?.outcome?.answer).toMatchObject({ error: { code: "direct_password_lost" } });
    expect((await now())?.on).toBe(false);
  });

  it("opens nothing, and forgets no warning, while the server can't be asked for its password", async () => {
    seedProtection(context.deps.db, "staging", new Date());
    const askBoth = async () => [
      await ask("PUT", DIRECT, { on: true, withoutPassword: true }),
      await ask("PUT", `${DIRECT}/names/web.example.com`, { direct: true, withoutPassword: true }),
    ];
    const asked = (await askBoth()).map(({ body }) => body);
    expect(asked.map((one) => one.calls[0]?.what.values.open)).toEqual(["yes", "yes"]);

    ssh.servers.delete("203.0.113.7");
    ssh.cut("203.0.113.7");
    await waitForNode(context, admin, "front", "unreachable");
    expect((await now())?.password).toBeNull();

    const refused = (await askBoth()).map((answer) => apiErrorOf(answer).code);
    expect(refused).toEqual(["direct_password_unknown", "direct_password_unknown"]);
    for (const { id } of asked) {
      const { body: failed } = await approve(id);
      expect(failed.calls[0]).toMatchObject({
        body: { withoutPassword: true },
        what: { values: { open: "yes" } },
        outcome: { status: 409, answer: { error: { code: "direct_password_unknown" } } },
      });
    }
    expect((await now())?.on).toBe(false);
  });

  it("refuses a server or a site that is not there", async () => {
    expect((await ask("PUT", "/api/v1/direct-visitors/back", { on: true })).status).toBe(404);
    expect((await ask("PUT", `${DIRECT}/names/other.example.com`, { direct: true })).status).toBe(404);
    expect((await ask("PUT", DIRECT, {})).status).toBe(400);
    expect((await ask("PUT", `${DIRECT}/names/web.example.com`, {})).status).toBe(400);
  });
});
