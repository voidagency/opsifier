import type { ManagedNode, ProjectSummary } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodeServices, projects } from "../../core/db/schema";
import { apiErrorOf, call, setupAdmin, signInMember, type TestContext } from "../../testing/harness";
import {
  allTold,
  as,
  joinNode,
  loseAnswers,
  nodeOf,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  until,
  waitForNode,
} from "../../testing/nodes";
import { findProject } from "../projects/repo";
import { openEnv } from "../services/env-store";
import { findNodeService, leaveNameToNode, recordServices, reserveName } from "./directory";
import { nodesOf } from "./manager";

let context: TestContext;
let ssh: SimulatedSsh;
let admin: string;
let engine: TestEngine;

const SHOP = "/api/v1/projects/shop";
const ADDRESS = "203.0.113.7";

const send = <T = unknown>(method: string, path: string, body?: unknown, cookie = admin) =>
  call<T>(context.app, path, { ...as(cookie), method, body });
const bringIn = (projects: string[], cookie = admin) =>
  send<ManagedNode>("POST", "/api/v1/nodes/front/projects", { projects }, cookie);
const straysOf = async () => (await nodeOf(context, admin, "front")).details?.strays;
const namesOf = async (project = "shop") =>
  (await call<ProjectSummary>(context.app, `/api/v1/projects/${project}`, as(admin))).body.services.map(
    ({ name, node }) => `${name}@${node ?? "main"}`,
  );
const variablesThere = () => {
  const { deps } = engine.context;
  const project = findProject(deps.db, "shop");
  return project === undefined ? undefined : openEnv(deps, project.sealedEnv);
};

/** Runs `meanwhile` while the server is away, then lets it come back to a panel that is no longer the same. */
async function whileAway(meanwhile: () => unknown): Promise<void> {
  ssh.servers.delete(ADDRESS);
  ssh.cut(ADDRESS);
  await waitForNode(context, admin, "front", "unreachable");
  await meanwhile();
  ssh.servers.set(ADDRESS, engine.server);
  await waitForNode(context, admin, "front", "connected");
}

beforeEach(async () => {
  ({ context, ssh } = await startPanel());
  admin = await setupAdmin(context.app);
  engine = await joinNode({ context, ssh }, admin, "front");
  await send("POST", "/api/v1/projects", { name: "shop" });
  await send("PUT", `${SHOP}/env`, { env: "COLOR=blue" });
  await send("POST", `${SHOP}/services`, { name: "web", node: "front" });
});

afterEach(async () => {
  await context.close();
  await engine.close();
});

describe("a server that runs what this panel does not know", () => {
  it("is said to, and is taken in once somebody says so", async () => {
    expect(await straysOf()).toEqual([]);
    expect(variablesThere()).toBe("COLOR=blue");
    await whileAway(() => context.deps.db.delete(projects).run());
    expect(await until(straysOf, (found) => found?.length === 1)).toEqual([
      { projectName: "shop", name: "web", reason: "no_project" },
    ]);

    // A project of the same name is not that server's for all that: it may be about something else.
    await send("POST", "/api/v1/projects", { name: "shop" });
    expect(await namesOf()).toEqual([]);
    await until(straysOf, (found) => found?.[0]?.reason === "not_brought");
    await allTold();
    // Nothing was touched there: what it runs is not this panel's to change yet.
    expect(variablesThere()).toBe("COLOR=blue");

    const brought = await bringIn(["shop"]);
    expect(brought.status).toBe(200);
    expect(brought.body).toMatchObject({ services: 1, details: { strays: [] } });
    expect(await namesOf()).toEqual(["web@front"]);
    await until(variablesThere, (variables) => variables === "");
  });

  it("is taken in with the project it is in when this panel has none", async () => {
    await whileAway(() => context.deps.db.delete(projects).run());
    await until(straysOf, (found) => found?.length === 1);
    const unknown = await bringIn(["shop", "blog"]);
    expect([unknown.status, apiErrorOf(unknown).code]).toEqual([409, "nothing_to_bring_in"]);
    expect(findProject(context.deps.db, "shop")).toBeUndefined();

    expect((await bringIn(["shop"])).status).toBe(200);
    expect(await namesOf()).toEqual(["web@front"]);
  });

  it("is said to when another server has the name, until that one gives it up", async () => {
    await whileAway(async () => {
      context.deps.db.delete(nodeServices).run();
      expect((await send("POST", `${SHOP}/services`, { name: "web" })).status).toBe(201);
    });
    expect(await until(straysOf, (found) => found?.length === 1)).toEqual([
      { projectName: "shop", name: "web", reason: "name_taken" },
    ]);
    expect(await namesOf()).toEqual(["web@main"]);

    const renamed = await send("POST", `${SHOP}/services/web/rename`, { name: "old", projectName: "shop" });
    expect(renamed.status).toBe(200);
    expect(await until(namesOf, (names) => names.length === 2)).toEqual(["old@main", "web@front"]);
    expect(await straysOf()).toEqual([]);
  });

  it("is taken in by itself when this panel was having it made there as the link went", async () => {
    await send("POST", "/api/v1/projects", { name: "blog" });
    const { app } = engine.context;
    const real = app.fetch.bind(app);
    app.fetch = async (request, ...rest) => {
      const answer = await real(request, ...rest);
      if (new URL(request.url).pathname === "/api/v1/projects/blog/services") {
        ssh.cut(ADDRESS);
      }
      return answer;
    };
    const lost = await send("POST", "/api/v1/projects/blog/services", { name: "news", node: "front" });
    expect(lost.status).toBe(503);
    expect(
      await until(
        () => namesOf("blog"),
        (names) => names.length > 0,
      ),
    ).toEqual(["news@front"]);
    expect(await straysOf()).toEqual([]);
  });

  it("leaves the name to others when the answer was lost and nothing was made there", async () => {
    await send("POST", "/api/v1/projects", { name: "blog" });
    loseAnswers(engine, "/api/v1/projects/blog/services");
    const create = (node?: string) => send("POST", "/api/v1/projects/blog/services", { name: "news", node });
    const { id } = await nodeOf(context, admin, "front");
    const listed = () => nodesOf(context.deps).find(id)?.refresh();
    expect((await create("front")).status).toBe(503);
    // It may still be at it, for all this panel knows.
    await listed();
    expect((await create()).status).toBe(409);

    context.advance(10 * 60_000);
    await listed();

    expect((await create()).status).toBe(201);
    expect(await namesOf("blog")).toEqual(["news@main"]);
  });

  it("holds a name for what is being made there, until nobody waits for it any more", async () => {
    const { db } = context.deps;
    const { id } = await nodeOf(context, admin, "front");
    const isHeld = () => findNodeService(db, "shop", "news") !== undefined;
    db.delete(nodeServices).run();
    reserveName(db, id, "shop", "news", new Date(Date.now() - 10 * 60_000));

    expect(recordServices(db, id, [], new Date()).changed).toBe(false);
    expect(isHeld()).toBe(true);
    leaveNameToNode(db, id, "shop", "news", new Date());
    expect(recordServices(db, id, [], new Date()).changed).toBe(false);
    expect(isHeld()).toBe(true);
    // Free again, which the other servers have to know.
    expect(recordServices(db, id, [], new Date(Date.now() + 10 * 60_000)).changed).toBe(true);
    expect(isHeld()).toBe(false);
  });

  it("says so to administrators only, and is taken in by them only", async () => {
    const projects = [{ project: "shop", role: "operator" as const }];
    const member = await signInMember(context.app, admin, "run@example.com", projects);
    expect((await nodeOf(context, member, "front")).details).toBeNull();
    expect((await bringIn(["shop"], member)).status).toBe(403);
  });
});
