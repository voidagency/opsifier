import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest, type IncomingMessage } from "node:http";
import type { HttpBindings } from "@hono/node-server";
import type {
  ActionDetail,
  ActionEntry,
  ActionPage,
  CreatedApiKey,
  IssuedBoxIdeToken,
  IssuedDeploymentTrigger,
  IssuedDeploymentWebhook,
  ProjectList,
  ProjectSummary,
  ServerBackupSaved,
  ServiceDetail,
  SourceSettings,
  TemplateInstall,
  TemplateInstallList,
} from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeServices, nodes, projects, services, users } from "../../core/db/schema";
import type { FakeTools } from "../../core/tools";
import {
  apiErrorOf,
  authPost,
  call,
  listenOnLoopback,
  setupAdmin,
  signInMember,
  TEST_PASSWORD,
  type TestContext,
} from "../../testing/harness";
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
import { tarArchive } from "../service-tabs/source/build/archive-testing";
import { requireService } from "../services/service";
import { BUILT_IN_PROVIDER_ID } from "../storage-providers/service";
import { readText } from "./client";

let context: TestContext;
let ssh: SimulatedSsh;
let admin: string;
let engine: TestEngine;

const hasBsdtar = spawnSync("bsdtar", ["--version"]).error === undefined;
const FINISHED = new Set(["succeeded", "failed", "cancelled", "uncertain"]);
const SHOP = "/api/v1/projects/shop";
const FRONT = `${SHOP}/services/web`;

const get = <T = unknown>(path: string, cookie = admin) => call<T>(context.app, path, as(cookie));
const send = <T = unknown>(method: string, path: string, body?: unknown, cookie = admin) =>
  call<T>(context.app, path, { ...as(cookie), method, body });

/** Follows an Action the way the pages do, until it has ended. */
const finished = (id: string) =>
  until(
    async () => (await get<ActionDetail>(`/api/v1/actions/${id}`)).body,
    ({ status }) => FINISHED.has(status),
  );

async function deployWeb(): Promise<ActionDetail> {
  await send("PUT", `${FRONT}/source`, { type: "image", image: "nginx:1.27" });
  const { status, body } = await send<ActionEntry>("POST", `${FRONT}/deploy`, {});
  expect(status).toBe(202);
  return finished(body.id);
}

beforeEach(async () => {
  ({ context, ssh } = await startPanel());
  admin = await setupAdmin(context.app);
  engine = await joinNode({ context, ssh }, admin, "front");
  await send("POST", "/api/v1/projects", { name: "shop" });
  await send("POST", `${SHOP}/services`, { name: "api" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
  await engine.close();
});

const keyFor = async (body: object) =>
  (await send<CreatedApiKey>("POST", "/api/v1/me/api-keys", { name: "key", ...body })).body.token;

const createWeb = (cookie = admin, body: object = {}) =>
  send<ServiceDetail>("POST", `${SHOP}/services`, { name: "web", node: "front", ...body }, cookie);

const cutOff = async () => {
  ssh.servers.delete("203.0.113.7");
  ssh.cut("203.0.113.7");
  await waitForNode(context, admin, "front", "unreachable");
};

const namesOf = async (cookie = admin) =>
  (await get<ProjectSummary>(SHOP, cookie)).body.services.map(
    ({ name, node }) => `${name}@${node ?? "main"}`,
  );

describe("creating a service on a node", () => {
  it("puts it there and shows it beside the others", async () => {
    const created = await createWeb();
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ projectName: "shop", name: "web", node: "front" });
    expect(await namesOf()).toEqual(["api@main", "web@front"]);
    const everywhere = (await get<ProjectList>("/api/v1/projects")).body.projects;
    expect(everywhere[0]?.services.map(({ name }) => name)).toEqual(["api", "web"]);

    expect(context.deps.db.select({ name: services.name }).from(services).all()).toEqual([{ name: "api" }]);
    const there = engine.context.deps.db.select({ name: services.name }).from(services).all();
    expect(there).toEqual([{ name: "web" }]);
  });

  it("takes the panel's own server for main, and for nothing said", async () => {
    await send("POST", `${SHOP}/services`, { name: "web", node: "main" });
    await send("POST", `${SHOP}/services`, { name: "jobs" });
    expect(await namesOf()).toEqual(["api@main", "jobs@main", "web@main"]);
  });

  it("never gives one name twice in a project, wherever the other is", async () => {
    await createWeb();
    expect(apiErrorOf(await createWeb()).code).toBe("service_exists");
    expect(apiErrorOf(await send("POST", `${SHOP}/services`, { name: "web" })).code).toBe("address_taken");
    expect(apiErrorOf(await createWeb(admin, { name: "api" })).code).toBe("service_exists");
    // Another project is another matter.
    await send("POST", "/api/v1/projects", { name: "blog" });
    expect((await send("POST", "/api/v1/projects/blog/services", { name: "web" })).status).toBe(201);
  });

  it("gives the name back when the node refuses", async () => {
    const refused = await send("POST", `${SHOP}/services/definition`, {
      name: "web",
      node: "front",
      source: { type: "image", image: "nginx:1.27" },
      domains: [
        { host: "a.example.com", port: 80 },
        { host: "a.example.com", port: 80 },
      ],
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(context.deps.db.select().from(nodeServices).all()).toEqual([]);
    expect((await createWeb()).status).toBe(201);
  });

  it("takes the project away again from a node that has nothing of it", async () => {
    await createWeb();
    const known = () => engine.context.deps.db.select({ name: projects.name }).from(projects).all();
    expect(known()).toEqual([{ name: "shop" }]);
    await allTold();
    const { body } = await send<ActionEntry>("DELETE", FRONT, { confirm: "web" });
    expect((await finished(body.id)).status).toBe("succeeded");
    await until(known, (found) => found.length === 0);
    expect(await namesOf()).toEqual(["api@main"]);
  });

  it("creates a box and its database, and what a template holds, in one place", async () => {
    const box = await send<ServiceDetail>("POST", `${SHOP}/box`, {
      name: "site",
      node: "front",
      database: { engine: "mariadb", name: "db" },
    });
    expect(box.status).toBe(201);
    expect(await namesOf()).toEqual(["api@main", "db@front", "site@front"]);
  });

  it("installs a template there, and finds it again from here", async () => {
    const installed = await send<TemplateInstall>("POST", `${SHOP}/templates`, {
      source: { type: "catalogue", id: "miniflux" },
      services: { app: { name: "blog" }, db: { name: "blog-db" } },
      node: "front",
    });
    expect(installed.status).toBe(201);
    expect(installed.body.components.map(({ service }) => service.node)).toEqual(["front", "front"]);
    expect(await namesOf()).toEqual(["api@main", "blog@front", "blog-db@front"]);

    const listed = (await get<TemplateInstallList>(`${SHOP}/templates`)).body.installs;
    expect(listed.map(({ id }) => id)).toEqual([installed.body.id]);
    const INSTALL = `${SHOP}/templates/${installed.body.id}`;
    const { body: found } = await get<TemplateInstall>(INSTALL);
    expect(found.components.map(({ service }) => service.node)).toEqual(["front", "front"]);
    const deploying = await send<ActionEntry>("POST", `${INSTALL}/deploy`, {});
    expect(deploying).toMatchObject({ status: 202, body: { node: "front" } });
    await finished(deploying.body.id);
    const removing = await send<ActionEntry>("DELETE", INSTALL, { confirm: found.templateName });
    expect(removing.status).toBe(202);
    expect((await finished(removing.body.id)).status).toBe("succeeded");
    expect(await namesOf()).toEqual(["api@main"]);
    expect((await get(INSTALL)).status).toBe(404);
  });

  it("says which node it does not know, or has not reached", async () => {
    expect(apiErrorOf(await createWeb(admin, { node: "back" })).code).toBe("node_not_found");
    await cutOff();
    expect(apiErrorOf(await createWeb()).code).toBe("node_unreachable");
    expect(context.deps.db.select().from(nodeServices).all()).toEqual([]);
  });

  it("lets a project's people use the nodes it is on, and an administrator any", async () => {
    const operator = await signInMember(context.app, admin, "op@example.com", [
      { project: "shop", role: "operator" },
    ]);
    // It has no part in this node yet, so there is none.
    expect(apiErrorOf(await createWeb(operator)).code).toBe("node_not_found");
    await createWeb();
    expect((await createWeb(operator, { name: "jobs" })).status).toBe(201);
    const viewer = await signInMember(context.app, admin, "view@example.com", [
      { project: "shop", role: "viewer" },
    ]);
    expect((await createWeb(viewer, { name: "more" })).status).toBe(403);
    expect(await namesOf(viewer)).toEqual(["api@main", "jobs@front", "web@front"]);
  });
});

describe("working with a service on a node", () => {
  beforeEach(async () => {
    await createWeb();
  });

  it("deploys it there, and shows its log and state here", async () => {
    const deployed = await deployWeb();
    expect(deployed).toMatchObject({
      status: "succeeded",
      projectName: "shop",
      serviceName: "web",
      node: "front",
    });
    const lines = deployed.log.split("\n");
    expect(lines.length).toBeGreaterThan(3);
    const end = await get<ActionDetail>(`/api/v1/actions/${deployed.id}?lines=2`);
    expect(end.body).toMatchObject({ node: "front", log: lines.slice(-3).join("\n"), logTruncated: true });
    expect((await get(`/api/v1/actions/${deployed.id}?lines=none`)).status).toBe(400);
    const { body } = await get<ServiceDetail>(FRONT);
    expect(body).toMatchObject({ status: "running", node: "front" });
    const listed = (await get<ProjectSummary>(SHOP)).body.services.find(({ name }) => name === "web");
    expect(listed).toMatchObject({ status: "running", staleSince: null, activeAction: null });
    const activity = (await get<ActionPage>("/api/v1/actions?projectName=shop&serviceName=web")).body.items;
    expect(activity.map(({ type, node }) => [type, node])).toContainEqual(["service.deploy", "front"]);
    expect(activity.every(({ actorEmail }) => actorEmail === "admin@example.com")).toBe(true);
  });

  it("lists what was done on one server or on the other", async () => {
    await deployWeb();
    const nodesIn = async (node: string) =>
      (await get<ActionPage>(`/api/v1/actions?node=${node}&limit=100`)).body.items.map((item) => item.node);

    const there = await nodesIn("front");
    expect(there.length).toBeGreaterThan(0);
    expect(new Set(there)).toEqual(new Set(["front"]));
    const here = await nodesIn("main");
    expect(here.length).toBeGreaterThan(0);
    expect(new Set(here)).toEqual(new Set([null]));
    expect(await nodesIn("elsewhere")).toEqual([]);
  });

  it("answers an address of the panel's own server for what is not on a node", async () => {
    expect((await get(`${SHOP}/services/api`)).status).toBe(200);
    expect((await get(`${SHOP}/services/none`)).status).toBe(404);
  });

  it("says where a service is to what only works on the panel's own server", async () => {
    const error = apiErrorOf(await send("POST", `${FRONT}/studio/remove`, {}));
    expect(error).toMatchObject({ code: "studio_on_main", params: { service: "web", node: "front" } });
  });

  it("holds people to their rights here, and there again", async () => {
    const viewer = await signInMember(context.app, admin, "view@example.com", [
      { project: "shop", role: "viewer" },
    ]);
    expect((await get(FRONT, viewer)).status).toBe(200);
    expect((await send("POST", `${FRONT}/deploy`, {}, viewer)).status).toBe(403);
    const stranger = await signInMember(context.app, admin, "no@example.com", []);
    expect((await get(FRONT, stranger)).status).toBe(404);

    // Rights that end here have ended there by the next request.
    const [member] = context.deps.db.select().from(users).where(eq(users.email, "view@example.com")).all();
    await send("PUT", `/api/v1/projects/shop/members/${member?.id}`, { role: null });
    const again = await authPost(context.app, "login", {
      email: "view@example.com",
      password: TEST_PASSWORD,
    });
    expect((await get(FRONT, again.cookie)).status).toBe(404);
  });

  it("keeps a key to what it was given", async () => {
    const withKey = (token: string, method: string, path: string, body?: unknown) =>
      call(context.app, path, { method, body, headers: { authorization: `Bearer ${token}` } });
    const reading = await keyFor({ level: "read" });
    expect((await withKey(reading, "GET", FRONT)).status).toBe(200);
    expect(apiErrorOf(await withKey(reading, "POST", `${FRONT}/stop`)).code).toBe("read_only_key");
    await send("POST", "/api/v1/projects", { name: "blog" });
    const elsewhere = await keyFor({ level: "write", projects: ["blog"] });
    expect((await withKey(elsewhere, "GET", FRONT)).status).toBe(404);
    const writing = await keyFor({ level: "write", projects: ["shop"] });
    expect((await withKey(writing, "PUT", `${FRONT}/environment`, { env: "A=1" })).status).toBe(200);
  });

  it("believes nobody but itself about who is asking", async () => {
    const viewer = await signInMember(context.app, admin, "view@example.com", [
      { project: "shop", role: "viewer" },
    ]);
    const [owner] = context.deps.db.select().from(users).where(eq(users.email, "admin@example.com")).all();
    const forged = Buffer.from(
      JSON.stringify({ kind: "session", user: owner?.id, session: "x" }),
      "utf8",
    ).toString("base64url");
    const { status } = await call(context.app, `${FRONT}/environment`, {
      ...as(viewer),
      headers: { "x-opsifier-actor": forged },
    });
    expect(status).toBe(403);
  });

  it("reads a path written another way as it does for its own services", async () => {
    const spellings = [
      (name: string) => `${SHOP}/services/x/../${name}`,
      (name: string) => `${SHOP}/services/%${name.charCodeAt(0).toString(16)}${name.slice(1)}`,
      (name: string) => `${SHOP}/services/${name}%2Fdeployments`,
      (name: string) => `${SHOP}/services/${name}/`,
      (name: string) => `${SHOP}/services//${name}`,
      (name: string) => `${SHOP}/services/${name}%252Fdeployments`,
    ];
    for (const spell of spellings) {
      expect([spell("web"), (await get(spell("web"))).status]).toEqual([
        spell("web"),
        (await get(spell("api"))).status,
      ]);
    }
  });

  it("keeps showing it while its node is out of reach, and changes nothing there", async () => {
    await deployWeb();
    await cutOff();
    const listed = (await get<ProjectSummary>(SHOP)).body.services.find(({ name }) => name === "web");
    expect(listed).toMatchObject({ status: "running", node: "front", activeAction: null });
    expect(listed?.staleSince).toMatch(/^\d{4}-/);
    const refused = await send("POST", `${FRONT}/stop`);
    expect(refused.status).toBe(503);
    expect(apiErrorOf(refused)).toMatchObject({ code: "node_unreachable", params: { node: "front" } });
    // Its name stays taken, and what it did can still be looked at.
    expect(apiErrorOf(await send("POST", `${SHOP}/services`, { name: "web" })).code).toBe("address_taken");
    const [last] = (await get<ActionPage>("/api/v1/actions?serviceName=web")).body.items;
    expect((await get<ActionDetail>(`/api/v1/actions/${last?.id}`)).body).toMatchObject({
      log: "",
      node: "front",
    });
  });

  it("leaves the project standing for as long as a node has something of it", async () => {
    const { body } = await send<ActionEntry>("DELETE", `${SHOP}/services/api`, { confirm: "api" });
    await finished(body.id);
    expect(apiErrorOf(await send("DELETE", SHOP, { confirm: "shop" })).code).toBe("project_not_empty");
  });

  it("takes a trigger and a delivery to the service they are for", async () => {
    await deployWeb();
    const { body: trigger } = await send<IssuedDeploymentTrigger>(
      "POST",
      `${FRONT}/deployments/trigger/rotate`,
    );
    const started = await call<ActionEntry>(context.app, "/api/v1/deploy", {
      method: "POST",
      headers: { authorization: `Bearer ${trigger.token}` },
    });
    expect(started.status).toBe(202);
    expect(started.body).toMatchObject({ serviceName: "web", origin: "trigger", node: "front" });
    expect((await finished(started.body.id)).status).toBe("succeeded");
    const wrong = await call(context.app, "/api/v1/deploy", {
      method: "POST",
      headers: { authorization: `Bearer ${"0".repeat(48)}` },
    });
    expect(wrong.status).toBe(401);
  });

  it("takes a push to the service on the node, which checks its signature", async () => {
    const repository = "https://git.example.com/acme/shop.git";
    await send("PUT", `${FRONT}/source`, { type: "git", url: repository, ref: "main", path: "/" });
    const { body: issued } = await send<IssuedDeploymentWebhook>(
      "POST",
      `${FRONT}/deployments/webhook/rotate`,
    );
    const push = JSON.stringify({
      ref: "refs/heads/main",
      after: "0123456789abcdef0123456789abcdef01234567",
      repository: { clone_url: repository },
      sender: { login: "octocat" },
    });
    const deliver = (secret: string, id: string) =>
      call<ActionEntry>(context.app, issued.webhook.path, {
        method: "POST",
        rawBody: push,
        headers: {
          "content-type": "application/json",
          "x-github-event": "push",
          "x-github-delivery": id,
          "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(push).digest("hex")}`,
        },
      });
    expect((await deliver("0".repeat(64), "one")).status).toBe(401);
    const accepted = await deliver(issued.secret ?? "", "two");
    expect(accepted.status).toBe(202);
    expect(accepted.body).toMatchObject({ serviceName: "web", origin: "webhook", node: "front" });
    await finished(accepted.body.id);
  });

  it("opens the editor of a box with its own token, and names no node to a stranger", async () => {
    await send("POST", `${SHOP}/box`, { name: "site", node: "front" });
    await send("PUT", `${SHOP}/services/site/box/ide`, { enabled: true });
    const { body: issued } = await send<IssuedBoxIdeToken>("POST", `${SHOP}/services/site/box/ide/token`, {
      expiresInHours: 1,
    });
    const open = (token: string) =>
      call(context.app, "/api/v1/ide/shop/site/session", { headers: { authorization: `Bearer ${token}` } });
    expect((await open(issued.token)).body).toMatchObject({ project: "shop", service: "site" });
    const wrong = await open("x".repeat(64));
    expect(wrong.status).toBe(401);
    // The panel's own session is worth nothing there: only the box's token is.
    expect((await get("/api/v1/ide/shop/site/session")).status).toBe(401);

    await cutOff();
    const away = await open(issued.token);
    expect(away.status).toBe(503);
    expect(JSON.stringify(away.body)).not.toContain("front");
  });

  it("shows what came of work everywhere by the time it says that it has ended", async () => {
    await createWeb();
    const { app } = engine.context;
    const serve = app.fetch;
    // Over a slow link, what a node has is known here a while after it was true.
    vi.spyOn(app, "fetch").mockImplementation(async (request, ...rest) => {
      const answer = await serve(request, ...rest);
      if (new URL(request.url).pathname.endsWith("/link/services")) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return answer;
    });
    const removed = await send<ActionEntry>("DELETE", FRONT, { confirm: "web" });
    await finished(removed.body.id);
    expect(await namesOf()).toEqual(["api@main"]);
  });

  it("stops work under way there for whoever may stop it here", async () => {
    const url = "https://git.example.com/acme/shop.git";
    await send("PUT", `${FRONT}/source`, { type: "git", url, ref: "main", path: "/" });
    (engine.context.deps.tools as FakeTools).handler = ({ command, signal }) =>
      command === "git"
        ? new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)))
        : undefined;
    const { body: started } = await send<ActionEntry>("POST", `${FRONT}/deploy`, {});
    const viewer = await signInMember(context.app, admin, "view@example.com", [
      { project: "shop", role: "viewer" },
    ]);
    const stop = (cookie = admin) => send("POST", `/api/v1/actions/${started.id}/cancel`, {}, cookie);
    expect((await stop(viewer)).status).toBe(403);
    const stranger = await signInMember(context.app, admin, "no@example.com", []);
    expect((await stop(stranger)).status).toBe(404);
    expect((await get(`/api/v1/actions/${started.id}`, stranger)).status).toBe(404);
    expect((await stop()).status).toBeLessThan(300);
    expect((await finished(started.id)).status).toBe("cancelled");
  });

  it("asks an administrator for what gives a service the run of its server", async () => {
    const maintainer = await signInMember(context.app, admin, "keep@example.com", [
      { project: "shop", role: "maintainer" },
    ]);
    const mount = { type: "bind", hostPath: "/srv/shared", mountPath: "/mnt/shared" };
    expect((await send("POST", `${FRONT}/storage/mounts`, mount, maintainer)).status).toBe(403);
    expect((await send("PUT", `${SHOP}/env`, { env: "A=1" }, maintainer)).status).toBe(200);
    expect((await send("POST", `${FRONT}/storage/mounts`, mount)).status).toBe(201);
    // What it reads of the project's variables could now be a way in to that server.
    expect((await send("PUT", `${SHOP}/env`, { env: "A=2" }, maintainer)).status).toBe(403);
    expect((await send("PUT", `${SHOP}/env`, { env: "A=2" })).status).toBe(200);
  });

  it("says that a service is elsewhere to what looks for it here", async () => {
    const seek = (where: TestContext, serviceName: string) => () =>
      requireService(where.deps, { projectName: "shop", serviceName });
    expect(seek(context, "web")).toThrow(expect.objectContaining({ code: "service_on_node" }));
    expect(seek(engine.context, "api")).toThrow(expect.objectContaining({ code: "service_on_other_server" }));
    expect(seek(context, "none")).toThrow(expect.objectContaining({ code: "not_found" }));
  });

  it("counts them all towards what a project holds", async () => {
    const [node] = context.deps.db.select().from(nodes).all();
    const now = new Date();
    context.deps.db
      .insert(nodeServices)
      .values(
        Array.from({ length: 98 }, (_, index) => ({
          projectName: "shop",
          name: `filler-${index}`,
          nodeId: node?.id ?? "",
          reservedAt: now,
          updatedAt: now,
        })),
      )
      .run();
    expect(apiErrorOf(await send("POST", `${SHOP}/services`, { name: "more" })).code).toBe(
      "too_many_services",
    );
    expect(apiErrorOf(await createWeb(admin, { name: "more" })).code).toBe("too_many_services");
  });

  it("only runs services on a node of another version", async () => {
    await deployWeb();
    context.deps.db.update(nodes).set({ version: "0.1.0" }).run();
    const refused = apiErrorOf(await send("PUT", `${FRONT}/environment`, { env: "A=1" }));
    expect(refused).toMatchObject({ code: "node_outdated", params: { node: "front", version: "0.1.0" } });
    expect((await get(FRONT)).status).toBe(200);
    expect((await send("POST", `${FRONT}/restart`)).status).toBe(202);
    expect(apiErrorOf(await createWeb(admin, { name: "more" })).code).toBe("node_outdated");
  });
});

describe("the pages of a node", () => {
  it("shows an administrator what this panel shows of its own server", async () => {
    const { status, body } = await get<Record<string, unknown>>("/api/v1/nodes/front/monitor/system");
    expect(status).toBe(200);
    expect(body).toHaveProperty("cpu");
    expect((await get("/api/v1/nodes/front/server/overview")).status).toBe(200);
    expect((await get("/api/v1/nodes/back/monitor/system")).status).toBe(404);
    for (const page of ["users", "server/panel-domain", "system/address", "projects", "link/state"]) {
      expect((await get(`/api/v1/nodes/front/${page}`)).status).toBe(404);
    }
  });

  it("asks people itself who they are, where a page wants that proved, and says nothing of it there", async () => {
    const page = "/api/v1/nodes/front/server/backup";
    (engine.context.deps.tools as FakeTools).handler = async () => ({ exitCode: 0, tail: [] });
    const saved = await send<ServerBackupSaved>("PUT", page, {
      enabled: true,
      providerId: BUILT_IN_PROVIDER_ID,
      time: "03:00",
      keepDaily: 1,
      keepWeekly: 1,
      keepMonthly: 1,
    });
    expect(saved.body.recoveryKey).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const reveal = (body: unknown) => send<{ recoveryKey: string }>("POST", `${page}/key`, body);
    const received: string[] = [];
    const { app } = engine.context;
    const serve = app.fetch;
    vi.spyOn(app, "fetch").mockImplementation(async (request, ...rest) => {
      received.push(await request.clone().text());
      return serve(request, ...rest);
    });
    expect(apiErrorOf(await reveal({})).code).toBe("current_password_required");
    expect(apiErrorOf(await reveal({ currentPassword: "not the one" })).code).toBe(
      "invalid_current_password",
    );
    expect(apiErrorOf(await reveal({ password: TEST_PASSWORD })).code).toBe("validation_failed");
    expect(received.filter(Boolean)).toEqual([]);

    const shown = await reveal({ currentPassword: TEST_PASSWORD });
    expect(shown.body.recoveryKey).toBe(saved.body.recoveryKey);
    expect(received.filter(Boolean)).toEqual(["{}"]);
  });

  it("asks for the rights those pages ask for", async () => {
    await createWeb();
    const operator = await signInMember(context.app, admin, "op@example.com", [
      { project: "shop", role: "operator" },
    ]);
    expect((await get("/api/v1/nodes/front/monitor/system", operator)).status).toBe(403);
    expect((await get("/api/v1/nodes/front/system/info", operator)).status).toBe(200);
    const stranger = await signInMember(context.app, admin, "no@example.com", []);
    expect((await get("/api/v1/nodes/front/system/info", stranger)).status).toBe(404);
  });
});

describe("between the two machines", () => {
  let key: string;
  let server: { url: string; close: () => Promise<void> };

  beforeEach(async () => {
    await createWeb();
    key = await keyFor({ level: "write" });
    server = await listenOnLoopback(context.app);
  });

  afterEach(() => server.close());

  /** A request as a client of its own writes it, down to how it says where its body ends. */
  const raw = async (
    method: string,
    path: string,
    headers: Record<string, string | number> = {},
    body?: string | Buffer,
  ): Promise<{ status: number; text: string }> => {
    const outgoing = httpRequest(`${server.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...headers },
    });
    outgoing.end(body);
    const [answer] = (await once(outgoing, "response")) as [IncomingMessage];
    return { status: answer.statusCode ?? 0, text: await readText(answer) };
  };

  it("never lets what one request says of its body run into the next", async () => {
    const fetched = vi.spyOn(engine.context.app, "fetch");
    for (const length of [4, 40, 400]) {
      const read = await raw("GET", FRONT, { "content-length": length }, "x".repeat(length));
      expect(read.status).toBe(200);
      const next = await Promise.all([
        raw("GET", FRONT),
        raw("GET", `${FRONT}/deployments`),
        raw("GET", FRONT),
      ]);
      expect(next.map(({ status }) => status)).toEqual([200, 200, 200]);
      expect(JSON.parse(next[0]?.text ?? "")).toMatchObject({ name: "web" });
    }
    const reads = fetched.mock.calls.map(([request]) => request).filter(({ method }) => method === "GET");
    expect(reads.length).toBeGreaterThan(11);
    expect(reads.filter(({ headers }) => headers.has("content-length"))).toEqual([]);
  });

  it("keeps the body of a request that does not say how long it is", async () => {
    const body = JSON.stringify({ confirm: "web" });
    const removed = await raw(
      "DELETE",
      FRONT,
      { "content-type": "application/json", "transfer-encoding": "chunked" },
      body,
    );
    expect(removed.status).toBe(202);
    await finished((JSON.parse(removed.text) as ActionEntry).id);
    expect(await namesOf()).toEqual(["api@main"]);
  });

  it.skipIf(!hasBsdtar)("passes on an archive larger than any other request may be", async () => {
    const archive = tarArchive([
      { name: "Dockerfile", content: "FROM scratch\n" },
      { name: "photos.bin", content: "x".repeat(3 * 1024 * 1024) },
    ]);
    const lengths: Array<Record<string, string | number>> = [
      { "content-length": archive.length },
      { "transfer-encoding": "chunked" },
    ];
    for (const length of lengths) {
      const headers = { "content-type": "application/octet-stream", ...length };
      const sent = await raw("PUT", `${FRONT}/source/upload?fileName=app.tar`, headers, archive);
      expect(sent.status).toBe(200);
      expect(JSON.parse(sent.text)).toMatchObject({ type: "upload", fileName: "app.tar" });
    }
    const { body } = await get<SourceSettings>(`${FRONT}/source`);
    expect(body.source).toMatchObject({ type: "upload", fileName: "app.tar" });
    const there = requireService(engine.context.deps, { projectName: "shop", serviceName: "web" });
    expect(there.spec.source).toMatchObject({ type: "upload" });
  });

  it("asks there for the path the rights were checked on, however it was written", async () => {
    const fetched = vi.spyOn(engine.context.app, "fetch");
    const { hostname, port } = new URL(server.url);
    const roundabout = `${SHOP}/services/api/../web`;
    for (const path of [roundabout, roundabout.replace("..", "%2e%2e"), roundabout.replace("..", ".%2E")]) {
      const outgoing = httpRequest({ hostname, port, path, headers: { authorization: `Bearer ${key}` } });
      outgoing.end();
      const [answer] = (await once(outgoing, "response")) as [IncomingMessage];
      expect(JSON.parse(await readText(answer))).toMatchObject({ name: "web", node: "front" });
    }
    const asked = fetched.mock.calls.map(([, env]) => (env as HttpBindings).incoming.url ?? "");
    expect(asked.filter((path) => path.startsWith(SHOP))).toEqual([FRONT, FRONT, FRONT]);
  });

  it("gives up there when whoever asked has hung up", async () => {
    const real = engine.context.app.fetch.bind(engine.context.app);
    let dropped: AbortSignal | undefined;
    vi.spyOn(engine.context.app, "fetch").mockImplementation((request, ...rest) => {
      if (new URL(request.url).pathname !== FRONT) {
        return real(request, ...rest);
      }
      dropped = request.signal;
      return new Promise(() => {});
    });
    const failed = vi.spyOn(context.deps.logger, "error");
    const noted = vi.spyOn(context.deps.logger, "debug");
    const outgoing = httpRequest(`${server.url}${FRONT}`, { headers: { authorization: `Bearer ${key}` } });
    outgoing.on("error", () => {});
    outgoing.end();
    await until(
      () => dropped,
      (signal) => signal !== undefined,
    );
    outgoing.destroy();
    await until(
      () => dropped?.aborted,
      (aborted) => aborted === true,
    );

    // The server is as well as before: nothing of this is a failure to look into.
    await until(
      () => noted.mock.calls.some(([entry]) => (entry as { path?: string }).path === FRONT),
      (isNoted) => isNoted,
    );
    expect(failed).not.toHaveBeenCalled();
  });

  it("answers for a node that goes while it is being asked", async () => {
    const real = engine.context.app.fetch.bind(engine.context.app);
    vi.spyOn(engine.context.app, "fetch").mockImplementation((request, ...rest) => {
      if (new URL(request.url).pathname !== FRONT) {
        return real(request, ...rest);
      }
      ssh.servers.delete("203.0.113.7");
      ssh.cut("203.0.113.7");
      return new Promise(() => {});
    });
    const { status, text } = await raw("GET", FRONT);
    expect(status).toBe(503);
    expect(JSON.parse(text)).toMatchObject({
      error: { code: "node_unreachable", params: { node: "front" } },
    });
  });
});
