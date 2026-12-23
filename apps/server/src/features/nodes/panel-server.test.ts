import type { ManagedNode, ManagedNodeList, PanelServer } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiErrorOf, call, setupAdmin, signInMember, type TestContext } from "../../testing/harness";
import { as, joinNode, startPanel, type TestEngine } from "../../testing/nodes";

let context: TestContext;
let admin: string;
let engine: TestEngine;

beforeEach(async () => {
  const panel = await startPanel();
  context = panel.context;
  admin = await setupAdmin(context.app);
  engine = await joinNode(panel, admin, "front");
  await send("POST", "/projects", { name: "shop" });
});

afterEach(async () => {
  await context.close();
  await engine.close();
});

const send = <T>(method: string, path: string, body?: unknown, cookie = admin) =>
  call<T>(context.app, `/api/v1${path}`, { ...as(cookie), method, ...(body === undefined ? {} : { body }) });
const list = async (cookie = admin) => (await send<ManagedNodeList>("GET", "/nodes", undefined, cookie)).body;
const createApp = (name: string, node?: string) =>
  send("POST", "/projects/shop/services", { name, ...(node === undefined ? {} : { node }) });

describe("what the servers are called and where they are", () => {
  it("is said by an administrator, and forgotten once emptied", async () => {
    expect((await list()).main).toEqual({ label: null, place: null, closed: false, services: 0 });

    const named = await send<PanelServer>("PATCH", "/nodes/main", {
      label: " Paris ",
      place: "Data centre 2",
    });
    expect(named).toMatchObject({ status: 200, body: { label: "Paris", place: "Data centre 2" } });
    await send("PATCH", "/nodes/main", { place: "" });
    expect((await list()).main).toMatchObject({ label: "Paris", place: null });

    const placed = await send<ManagedNode>("PATCH", "/nodes/front", { place: "Lyon" });
    expect(placed.body).toMatchObject({ name: "front", place: "Lyon", status: "connected" });
    await send("PATCH", "/nodes/front", { place: "" });
    expect((await list()).nodes[0]?.place).toBeNull();
  });

  it("can be said when a node is added", async () => {
    const { body } = await send<{ node: ManagedNode }>("POST", "/nodes", { name: "back", place: "Rabat" });
    expect(body.node).toMatchObject({ name: "back", place: "Rabat", closed: false });
  });

  it("is told with the services one may see, and changed by administrators alone", async () => {
    await createApp("site");
    const member = await signInMember(context.app, admin, "member@example.com", []);
    expect((await list()).main.services).toBe(1);
    expect((await list(member)).main.services).toBe(0);
    expect((await send("PATCH", "/nodes/main", { label: "Mine" }, member)).status).toBe(403);
    expect((await send("PATCH", "/nodes/main", {})).status).toBe(400);
  });
});

describe("a server closed to new services", () => {
  it("goes on with what it runs and takes nothing new, whichever server it is", async () => {
    await createApp("site");
    await createApp("page", "front");
    await send("PATCH", "/nodes/main", { closed: true });
    await send("PATCH", "/nodes/front", { closed: true });

    for (const node of [undefined, "main", "front"]) {
      const refused = await createApp("more", node);
      expect(refused.status).toBe(409);
      expect(apiErrorOf(refused).code).toBe("server_closed");
    }
    const database = await send("POST", "/projects/shop/databases", { name: "db", engine: "postgres" });
    expect(apiErrorOf(database).code).toBe("server_closed");
    const copy = await send("POST", "/projects/shop/duplicate", { name: "shop-copy" });
    expect(apiErrorOf(copy).code).toBe("server_closed");
    expect((await send("PUT", "/projects/shop/services/page/notes", { notes: "still here" })).status).toBe(
      200,
    );

    await send("PATCH", "/nodes/front", { closed: false });
    expect((await createApp("more", "front")).status).toBe(201);
    const { body } = await send<{ items: Array<{ title: string }> }>("GET", "/actions");
    const titles = body.items.map(({ title }) => title);
    expect(titles).toContain("Close the node front to new services");
    expect(titles).toContain("Open the node front to new services again");
  });

  it("does not hold the only server there is", async () => {
    await send("PATCH", "/nodes/main", { closed: true });
    await send("DELETE", "/nodes/front", { confirm: "front" });
    expect((await createApp("site")).status).toBe(201);
  });
});
