import type { DirectVisitorsState } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { nodes } from "../../core/db/schema";
import { until } from "../../testing/nodes";
import { nodesOf } from "../nodes/manager";
import { findNodeByName } from "../nodes/repo";
import { useShop } from "../project-move/shop-testing";
import { siteRelaysOf } from "../site-relay/panel";
import { putSetting } from "../system/repo";
import { SERVER_IP_KEY } from "../system/service";
import { KEY, StandInDns } from "./testing";
import { directVisitorsOf } from "./visitors";

const SOUTH = "203.0.113.7";
const WEST = "203.0.113.8";

const shop = useShop();
let dns: StandInDns;
/** How long the moves waited for resolvers, and where the name led by then. */
let waits: Array<{ ms: number; records: Record<string, string[]>; isUp: boolean }>;

beforeEach(async () => {
  const { context } = shop.servers;
  dns = new StandInDns(context, [SOUTH, WEST]);
  for (const [name, address] of [
    ["south", SOUTH],
    ["west", WEST],
  ] as const) {
    putSetting(shop.servers.on(name).deps.db, SERVER_IP_KEY, address, new Date());
    const row = findNodeByName(context.deps.db, name);
    if (row?.system == null) {
      throw new Error(`Nobody knows ${name}.`);
    }
    // It says so when the link opens, which it did before this.
    const system = { ...row.system, serverIp: address };
    context.deps.db.update(nodes).set({ system }).where(eq(nodes.id, row.id)).run();
  }
  waits = [];
  directVisitorsOf(context.deps).rest = async (ms) => {
    waits.push({ ms, records: dns.recordsOf("web.example.com"), isUp: await shop.isUp("south", "web") });
    context.advance(ms);
  };
  await shop.servers.ask("POST", "/dns/accounts", { name: "Domains", ...KEY });
  await shop.makeApp("web", "TITLE=Shop", "south");
  await Promise.all(
    nodesOf(context.deps)
      .connected()
      .map((remote) => remote.refresh()),
  );
  await siteRelaysOf(context.deps).refresh();
});

const turn = (node: string, on: boolean) =>
  shop.servers.ask<DirectVisitorsState>("PUT", `/direct-visitors/${node}`, { on });

/** Once nothing is left to do about what was decided. */
async function settled(): Promise<DirectVisitorsState> {
  const { deps } = shop.servers.context;
  for (;;) {
    await directVisitorsOf(deps).refresh();
    const state = await shop.servers.ask<DirectVisitorsState>("GET", "/direct-visitors");
    const actions = state.servers.flatMap(({ actionId }) => actionId ?? []);
    if (actions.length === 0) {
      return state;
    }
    await Promise.all(actions.map((id) => shop.servers.finished(id)));
  }
}

describe("moving a site whose visitors go straight to its server", () => {
  it("has them come through the panel's before anything stops", async () => {
    await turn("south", true);
    await settled();
    expect(dns.recordsOf("web.example.com")).toEqual({ A: [SOUTH] });

    const codes = (await shop.plan("web", "main")).warnings.map(({ code }) => code);
    expect(codes).toContain("name_returns");
    expect(codes).not.toContain("name_leads_away");

    shop.succeeded(await shop.move("web", "main"));
    expect(waits).toEqual([{ ms: expect.any(Number), records: {}, isUp: true }]);
    expect(waits[0]?.ms).toBeGreaterThan(60_000);
    await settled();
    expect(dns.recordsOf("web.example.com")).toEqual({});
    expect(await shop.isUp("main", "web")).toBe(true);
  });

  it("sends them to the server it went to, when its visitors go straight there too", async () => {
    await turn("south", true);
    await turn("west", true);
    await settled();
    shop.succeeded(await shop.move("web", "west"));
    await settled();
    expect(dns.recordsOf("web.example.com")).toEqual({ A: [WEST] });
    await turn("west", false);
    await settled();
    expect(dns.recordsOf("web.example.com")).toEqual({});
  });

  it("sends them there as soon as the move is over, without anybody looking", async () => {
    await turn("west", true);
    await settled();
    shop.succeeded(await shop.move("web", "west"));
    await until(
      async () => dns.recordsOf("web.example.com"),
      ({ A }) => A?.[0] === WEST,
    );
    await settled();
  });

  it("asks nothing of one that comes through the panel's server already", async () => {
    shop.succeeded(await shop.move("web", "west"));
    expect(waits).toEqual([]);
    expect(dns.recordsOf("web.example.com")).toEqual({});
  });

  it("stays where it is, still reached, when its name can't be brought back", async () => {
    await turn("south", true);
    await settled();
    dns.aws.instead.push(...Array.from({ length: 50 }, () => () => null));
    const { status, error } = await shop.move("web", "main");
    expect(status).toBe("failed");
    expect(error).toContain("web.example.com");
    expect(waits).toEqual([]);
    expect(await shop.isUp("south", "web")).toBe(true);
    expect(shop.namesOn("south")).toContain("web");
  });
});
