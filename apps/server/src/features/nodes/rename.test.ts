import type { ActionEntry, ActionPage, ProjectSummary, ServiceDetail } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodeServices } from "../../core/db/schema";
import { apiErrorOf, call, setupAdmin, signInMember, type TestContext } from "../../testing/harness";
import {
  allTold,
  as,
  joinNode,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  until,
  waitForNode,
} from "../../testing/nodes";
import { findProject } from "../projects/repo";
import { findService } from "../services/repo";
import { nodesOf } from "./manager";

let context: TestContext;
let ssh: SimulatedSsh;
let admin: string;
let engine: TestEngine;

const SHOP = "/api/v1/projects/shop";
const get = <T = unknown>(path: string, cookie = admin) => call<T>(context.app, path, as(cookie));
const send = <T = unknown>(method: string, path: string, body?: unknown, cookie = admin) =>
  call<T>(context.app, path, { ...as(cookie), method, body });
const rename = (name: string, projectName = "shop", cookie = admin) =>
  send<ServiceDetail>("POST", `${SHOP}/services/web/rename`, { name, projectName }, cookie);
const namesOf = async (project = "shop") =>
  (await get<ProjectSummary>(`/api/v1/projects/${project}`)).body.services.map(
    ({ name, node }) => `${name}@${node ?? "main"}`,
  );

/** Has the node do something with its service, and waits until it is done. */
async function run(what: string, body?: unknown): Promise<void> {
  const started = await send<ActionEntry>("POST", `${SHOP}/services/web/${what}`, body);
  expect(started.status).toBe(202);
  await until(
    async () => (await get<ActionEntry>(`/api/v1/actions/${started.body.id}`)).body,
    ({ status }) => status === "succeeded",
  );
}

async function deploy(): Promise<void> {
  await send("PUT", `${SHOP}/services/web/source`, { type: "image", image: "nginx:1.27" });
  await run("deploy", {});
}

beforeEach(async () => {
  ({ context, ssh } = await startPanel());
  admin = await setupAdmin(context.app);
  engine = await joinNode({ context, ssh }, admin, "front");
  await send("POST", "/api/v1/projects", { name: "shop" });
  await send("POST", "/api/v1/projects", { name: "blog" });
  await send("POST", `${SHOP}/services`, { name: "api" });
  await send("POST", `${SHOP}/services`, { name: "web", node: "front" });
});

afterEach(async () => {
  await context.close();
  await engine.close();
});

describe("giving a service of a node another name", () => {
  it("does it there, and its history follows it here", async () => {
    await deploy();
    await run("stop");
    const renamed = await rename("site");
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ projectName: "shop", name: "site", node: "front" });
    expect(await namesOf()).toEqual(["api@main", "site@front"]);
    expect(findService(engine.context.deps.db, "shop", "site")).toBeDefined();
    const history = await get<ActionPage>("/api/v1/actions?projectName=shop&serviceName=site");
    expect(history.body.items.map(({ type }) => type)).toEqual(
      expect.arrayContaining(["service.deploy", "service.stop"]),
    );
    // The old name can be given again, here or there.
    expect((await send("POST", `${SHOP}/services`, { name: "web" })).status).toBe(201);
  });

  it("keeps a name of this server's, or of another node's, for the service that has it", async () => {
    const taken = await rename("api");
    expect([taken.status, apiErrorOf(taken).code]).toEqual([409, "service_exists"]);
    expect(await namesOf()).toEqual(["api@main", "web@front"]);
    expect(context.deps.db.select().from(nodeServices).all()).toHaveLength(1);
  });

  it("gives the new name back when the node refuses it", async () => {
    await deploy();
    const running = await rename("site");
    expect([running.status, apiErrorOf(running).code]).toEqual([409, "service_running"]);
    expect(await namesOf()).toEqual(["api@main", "web@front"]);
    expect((await send("POST", `${SHOP}/services`, { name: "site" })).status).toBe(201);
  });

  it("says what is wrong with a name it can't read, and that nothing would change", async () => {
    const unreadable = await rename("Not A Name");
    expect([unreadable.status, apiErrorOf(unreadable).code]).toEqual([400, "validation_failed"]);
    const same = await rename("web");
    expect([same.status, apiErrorOf(same).code]).toEqual([409, "service_exists"]);
    expect(await namesOf()).toEqual(["api@main", "web@front"]);
  });

  it("holds nothing when the link is down", async () => {
    ssh.servers.delete("203.0.113.7");
    ssh.cut("203.0.113.7");
    await waitForNode(context, admin, "front", "unreachable");
    const away = await rename("site");
    expect([away.status, apiErrorOf(away).code]).toEqual([503, "node_unreachable"]);
    expect((await send("POST", `${SHOP}/services`, { name: "site" })).status).toBe(201);
  });
});

describe("moving a service of a node to another project", () => {
  it("brings that project to the node, which forgets the one it left", async () => {
    await allTold();
    const moved = await rename("web", "blog");
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ projectName: "blog", name: "web", node: "front" });
    expect([await namesOf(), await namesOf("blog")]).toEqual([["api@main"], ["web@front"]]);
    expect(findProject(engine.context.deps.db, "blog")).toBeDefined();
    await until(
      async () => findProject(engine.context.deps.db, "shop"),
      (project) => project === undefined,
    );
  });

  it("goes on to its end when whoever asked for it left, whatever the node lists meanwhile", async () => {
    await deploy();
    await run("stop");
    const { docker } = engine.context;
    const remove = docker.removeService.bind(docker);
    let begin = () => {};
    let goOn = () => {};
    const begun = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    docker.removeService = async (...args) => {
      begin();
      await gate;
      return remove(...args);
    };
    const page = new AbortController();
    const { app } = context;
    const request: typeof app.request = (path, init, env) =>
      app.request(path, { ...init, signal: page.signal }, env);
    const asked = call({ request } as typeof app, `${SHOP}/services/web/rename`, {
      ...as(admin),
      body: { name: "web", projectName: "blog" },
    });
    await begun;
    page.abort();
    expect((await asked).status).toBe(503);

    for (const remote of nodesOf(context.deps).connected()) {
      await remote.refresh();
    }
    await allTold();
    goOn();

    const there = await until(
      () => namesOf("blog"),
      (names) => names.length > 0,
    );
    expect(there).toEqual(["web@front"]);
  });

  it("takes the right to change both, and an administrator for a node the other is not on", async () => {
    const oneOnly = await signInMember(context.app, admin, "one@example.com", [
      { project: "shop", role: "operator" },
      { project: "blog", role: "viewer" },
    ]);
    expect((await rename("web", "blog", oneOnly)).status).toBe(403);
    const both = await signInMember(context.app, admin, "both@example.com", [
      { project: "shop", role: "operator" },
      { project: "blog", role: "operator" },
    ]);
    const bringing = await rename("web", "blog", both);
    expect([bringing.status, apiErrorOf(bringing).code]).toEqual([403, "node_not_allowed"]);
    expect((await rename("site", "nowhere")).status).toBe(404);
    expect(await namesOf()).toEqual(["api@main", "web@front"]);

    await send("POST", "/api/v1/projects/blog/services", { name: "news", node: "front" });
    expect((await rename("web", "blog", both)).status).toBe(200);
    expect(await namesOf("blog")).toEqual(["news@front", "web@front"]);
  });
});
