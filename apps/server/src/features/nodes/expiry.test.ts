import type { ProjectSummary } from "@opsifier/contract";
import { inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { actions } from "../../core/db/schema";
import { apiErrorOf, call, setupAdmin, type TestContext } from "../../testing/harness";
import {
  as,
  joinNode,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  until,
  waitForNode,
} from "../../testing/nodes";
import { noteCapacityReading } from "../project-expiry/capacity";
import { saveExpiry } from "../project-expiry/repo";
import { sweepExpiries } from "../project-expiry/service";
import { findProject } from "../projects/repo";
import { findRetainedVolume, saveRetainedVolume } from "../retained-volumes/repo";
import { listServiceRecords } from "../services/repo";
import { nodesOf } from "./manager";
import { listNodeRows, updateNodeRow } from "./repo";

let context: TestContext;
let ssh: SimulatedSsh;
let admin: string;
let engine: TestEngine;

const HOUR = 60 * 60_000;
const SHOP = "/api/v1/projects/shop";
const send = <T = unknown>(method: string, path: string, body?: unknown) =>
  call<T>(context.app, path, { ...as(admin), method, body });

beforeEach(async () => {
  ({ context, ssh } = await startPanel());
  admin = await setupAdmin(context.app);
  engine = await joinNode({ context, ssh }, admin, "front");
  await send("POST", "/api/v1/projects", { name: "shop" });
  await send("POST", `${SHOP}/services`, { name: "api" });
  await send("POST", `${SHOP}/services`, { name: "web", node: "front" });
});

afterEach(async () => {
  await context.close();
  await engine.close();
});

function expire(deleteVolumes: boolean): void {
  const now = context.deps.now();
  saveExpiry(context.deps.db, "shop", { expiresAt: new Date(now - HOUR), deleteVolumes }, new Date(now));
}

const working = (deps: TestContext["deps"]) =>
  deps.db
    .select({ id: actions.id })
    .from(actions)
    .where(inArray(actions.status, ["queued", "running"]))
    .all().length > 0;

/** One pass, and everything it started on both servers. */
async function pass(): Promise<void> {
  await sweepExpiries(context.deps);
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (!working(context.deps) && !working(engine.context.deps)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Actions did not finish");
}

const cutOff = async () => {
  const server = ssh.servers.get("203.0.113.7");
  ssh.servers.delete("203.0.113.7");
  ssh.cut("203.0.113.7");
  await waitForNode(context, admin, "front", "unreachable");
  return async () => {
    if (server !== undefined) {
      ssh.servers.set("203.0.113.7", server);
    }
    await waitForNode(context, admin, "front", "connected");
  };
};

const keep = (name: string, retainedAt = context.deps.now()) =>
  saveRetainedVolume(engine.context.deps, {
    name,
    projectName: "shop",
    serviceName: "old",
    kind: "app",
    retainedAt: new Date(retainedAt),
  });
const isKept = (name: string) => findRetainedVolume(engine.context.deps.db, name) !== undefined;

describe("a project whose date has come, with services on a node", () => {
  it("goes from the node first, then from here", async () => {
    keep("shop_old_data");
    keep("shop_older_data", context.deps.now() - 48 * HOUR);
    expire(true);
    for (let count = 0; count < 6; count += 1) {
      await pass();
    }
    expect(listServiceRecords(engine.context.deps.db, "shop")).toEqual([]);
    expect(findProject(context.deps.db, "shop")).toBeUndefined();
    // Only what this project kept, not an earlier one of the same name.
    expect([isKept("shop_old_data"), isKept("shop_older_data")]).toEqual([false, true]);
  });

  it("leaves the volumes its services kept when that is what was asked", async () => {
    keep("shop_old_data");
    expire(false);
    for (let count = 0; count < 5; count += 1) {
      await pass();
    }
    expect(findProject(context.deps.db, "shop")).toBeUndefined();
    expect(isKept("shop_old_data")).toBe(true);
  });

  it("stays while the node can't be asked, says why, and goes once it is back", async () => {
    expire(false);
    const comeBack = await cutOff();
    for (let count = 0; count < 3; count += 1) {
      await pass();
    }
    expect(findProject(context.deps.db, "shop")?.expiryBlocked).toBe("front can't be reached.");
    // What is here goes meanwhile.
    expect(listServiceRecords(context.deps.db, "shop")).toEqual([]);
    expect(listServiceRecords(engine.context.deps.db, "shop")).toHaveLength(1);

    await comeBack();
    for (let count = 0; count < 4; count += 1) {
      await pass();
    }
    expect(findProject(context.deps.db, "shop")).toBeUndefined();
  });

  it("waits for no node it never was on", async () => {
    await send("DELETE", `${SHOP}/services/web`, { confirm: "web" });
    // Until this panel has learned that nothing is left there, it is right to wait.
    await until(
      async () => (await send<ProjectSummary>("GET", SHOP)).body.services.map(({ name }) => name),
      (names) => !names.includes("web"),
    );
    await cutOff();
    expire(false);
    for (let count = 0; count < 4; count += 1) {
      await pass();
    }
    expect(findProject(context.deps.db, "shop")).toBeUndefined();
  });

  it("is held back by the room of the server each service runs on", async () => {
    const full = (deps: TestContext["deps"], diskPercent: number) =>
      noteCapacityReading(deps, { at: deps.now(), memoryPercent: 10, cpuPercent: 10, diskPercent });
    const create = (name: string) =>
      send("POST", "/api/v1/projects", {
        name,
        expiry: { expiresAt: new Date(context.deps.now() + 48 * HOUR).toISOString() },
      });
    const image = { image: "nginx:1.27" };
    const deploy = (service: string) => send("POST", `/api/v1/projects/trial/services/${service}/deploy`);

    // The panel's own server is full, and the other one is open: the project can go there.
    full(context.deps, 97);
    expect((await create("trial")).status).toBe(201);
    await send("POST", "/api/v1/projects/trial/services", { name: "here" });
    await send("POST", "/api/v1/projects/trial/services", { name: "there", node: "front" });
    for (const service of ["here", "there"]) {
      expect(
        (await send("PUT", `/api/v1/projects/trial/services/${service}/source`, image)).status,
      ).toBeLessThan(300);
    }
    expect(apiErrorOf(await deploy("here")).code).toBe("capacity_exceeded");
    // A server that was added holds nothing back until somebody asks it to.
    full(engine.context.deps, 97);
    expect((await deploy("there")).status).toBe(202);
    await until(
      async () => working(engine.context.deps),
      (busy) => !busy,
    );
    const limits = { memoryPercent: 80, cpuPercent: 80, diskPercent: 80 };
    const gate = "/api/v1/nodes/front/server/capacity-gate";
    expect((await send("GET", gate)).body).toMatchObject({ settings: { enabled: false, ...limits } });
    expect((await send("PUT", gate, { enabled: true, ...limits })).status).toBe(200);
    expect(apiErrorOf(await deploy("there")).code).toBe("capacity_exceeded");

    // With no other server to go to, there is nothing it could hold.
    const [node] = listNodeRows(context.deps.db);
    updateNodeRow(context.deps.db, node?.id ?? "", { closed: true });
    expect(apiErrorOf(await create("other")).code).toBe("capacity_exceeded");
  });

  it("is no business of the node's own clock", async () => {
    const later = new Date(context.deps.now() + HOUR).toISOString();
    const dated = await send<ProjectSummary>("PUT", `${SHOP}/expiry`, { expiresAt: later });
    expect(dated.status).toBe(200);
    await nodesOf(context.deps).connected()[0]?.sync();
    expect(findProject(engine.context.deps.db, "shop")?.expiresAt).toBeNull();
    engine.context.advance(2 * HOUR);
    await sweepExpiries(engine.context.deps);
    expect(listServiceRecords(engine.context.deps.db, "shop")).toHaveLength(1);
  });
});
