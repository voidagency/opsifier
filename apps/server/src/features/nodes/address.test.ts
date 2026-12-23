import type { ActionPage, DomainList, ManagedNode, NodeCommand } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call, setupAdmin, type TestContext } from "../../testing/harness";
import {
  as,
  type EngineOptions,
  Joining,
  joinNode,
  nodeOf,
  type SimulatedSsh,
  startEngine,
  startPanel,
  type TestEngine,
  until,
  waitForNode,
} from "../../testing/nodes";
import { getSetting, putSetting } from "../system/repo";
import { SERVER_IP_KEY } from "../system/service";

const lookup = vi.hoisted(() => vi.fn());
vi.mock(import("node:dns/promises"), async (original) => ({ ...(await original()), lookup }));

const PUBLIC = "34.240.101.95";
const PRIVATE = "172.31.5.9";
const HOME = "/api/v1/projects/shop";

let context: TestContext;
let ssh: SimulatedSsh;
let admin: string;
let engine: TestEngine;

/** A server that sees one address on its own network card. */
const seeing = (ip: string, env: Record<string, string> = {}): EngineOptions => ({
  env,
  prepare: async ({ deps }) => putSetting(deps.db, SERVER_IP_KEY, ip, new Date()),
});
const known = () => getSetting(engine.context.deps.db, SERVER_IP_KEY);
const shown = async (): Promise<ManagedNode["details"]> => (await nodeOf(context, admin, "front")).details;

beforeEach(async () => {
  lookup.mockReset();
  ({ context, ssh } = await startPanel());
  admin = await setupAdmin(context.app);
});

afterEach(async () => {
  await context.close();
  await engine.close();
});

describe("the address of a server that joins", () => {
  it("is the public one it was reached at when it only sees a private one, and names are made from it", async () => {
    engine = await joinNode({ context, ssh }, admin, "front", PUBLIC, seeing(PRIVATE));
    expect(known()).toBe(PUBLIC);
    expect((await shown())?.system?.serverIp).toBe(PUBLIC);

    const send = (path: string, body: unknown) => call(context.app, path, { ...as(admin), body });
    await send("/api/v1/projects", { name: "shop" });
    await send(`${HOME}/services`, { name: "web", node: "front" });
    const { body } = await call<DomainList>(context.app, `${HOME}/services/web/domains`, as(admin));
    expect(body.domains.map(({ host }) => host)).toEqual([`shop-web.${PUBLIC}.sslip.io`]);
    expect(JSON.stringify(await engine.context.deps.proxy.readAll())).not.toContain("opsifier-panel-http");

    const activity = await until(
      async () => (await call<ActionPage>(context.app, "/api/v1/actions", as(admin))).body.items,
      (items) => items.some(({ type }) => type === "server.set-ip"),
    );
    expect(activity.find(({ type }) => type === "server.set-ip")).toMatchObject({
      title: `Server address is now ${PUBLIC}, the address its panel reaches it at`,
      node: "front",
    });
  });

  it("stays the one it was given, the public one it sees, or a private one it was reached at", async () => {
    const given = seeing(PRIVATE, { OPSIFIER_SERVER_IP: PRIVATE });
    engine = await joinNode({ context, ssh }, admin, "front", PUBLIC, given);
    expect((await shown())?.system?.serverIp).toBe(PRIVATE);
    await engine.close();

    engine = await joinNode({ context, ssh }, admin, "second", "34.240.101.96", seeing("52.18.7.2"));
    expect(known()).toBe("52.18.7.2");
    await engine.close();

    engine = await joinNode({ context, ssh }, admin, "third", "10.0.0.4", seeing(PRIVATE));
    expect(known()).toBe(PRIVATE);
  });

  it("is what a name leads to when that is how it was reached", async () => {
    lookup.mockResolvedValue({ address: PUBLIC, family: 4 });
    const added = await call<NodeCommand>(context.app, "/api/v1/nodes", {
      ...as(admin),
      body: { name: "front", address: "front.example.com" },
    });
    const joining = new Joining(context, added.body.command, PUBLIC);
    const { node } = await joining.hello();
    engine = await startEngine(node.id, { ...seeing(PRIVATE), hostKey: joining.hostKey });
    ssh.servers.set("front.example.com", engine.server);
    await joining.ready([PRIVATE]);
    await waitForNode(context, admin, "front", "connected");
    expect(lookup).toHaveBeenCalledWith("front.example.com");
    expect(known()).toBe(PUBLIC);
  });

  it("is left as an administrator set it since, however often the link comes back", async () => {
    engine = await joinNode({ context, ssh }, admin, "front", PUBLIC, seeing(PRIVATE));
    putSetting(engine.context.deps.db, SERVER_IP_KEY, PRIVATE, new Date());
    ssh.servers.delete(PUBLIC);
    ssh.cut(PUBLIC);
    await waitForNode(context, admin, "front", "unreachable");
    ssh.servers.set(PUBLIC, engine.server);
    await waitForNode(context, admin, "front", "connected");
    expect(known()).toBe(PRIVATE);
  });
});
