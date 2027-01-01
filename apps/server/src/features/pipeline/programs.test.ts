import type {
  ActionEntry,
  ApiKeyList,
  CallerIdentity,
  CreatedApiKey,
  DomainEntry,
  IssuedDeploymentTrigger,
  ServiceDetail,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiDocument } from "../../testing/api-surface";
import {
  apiErrorOf,
  call,
  createTestContext,
  setupAdmin,
  signInMember,
  TEST_ORIGIN,
  type TestContext,
} from "../../testing/harness";
import { changedBy, isPipelineCall, LISTS, partsOf } from "./calls";
import { Callers, domainAt, refusalOf, type Send, versionOf } from "./testing";

const WEB = "/projects/shop/services/web";
const OLD = "nginx:1.26";
const NEW = "nginx:1.27";

/**
 * What goes by a secret made for it alone, be it a trigger's, an editor's, or that of a program on somebody else's
 * server: no key opens it, whatever it is for.
 */
const HAS_ITS_OWN = /^\/api\/v1\/(deploy|ide|outside-programs)(\/|$)/;

let context: TestContext;
let panel: Callers;

const running = () => versionOf(context, "shop_web", [OLD, NEW]);

/** Every operation of the API, with something in place of each name its path takes. */
async function operations(): Promise<{ method: string; path: string; route: string }[]> {
  const { body } = await panel.person<ApiDocument>("GET", "/openapi.json");
  const names: Record<string, string> = { project: "shop", service: "web" };
  return Object.entries(body.paths).flatMap(([route, verbs]) =>
    Object.keys(verbs)
      .filter((verb) => ["get", "post", "put", "patch", "delete"].includes(verb))
      .map((verb) => ({
        method: verb.toUpperCase(),
        route: `${verb.toUpperCase()} ${route}`,
        path: route.replace(/\{([^}]+)\}/g, (_, name: string) => names[name] ?? "1"),
      })),
  );
}

beforeEach(async () => {
  context = await createTestContext();
  panel = new Callers(context.app, await setupAdmin(context.app));
  await panel.serverStages();
  await panel.must("POST", "/projects", { name: "shop" });
  await panel.deployed("web", OLD);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
});

describe("the key of a delivery pipeline", () => {
  it("makes the calls of its list, and is refused every other one of the API", async () => {
    const courier = await panel.pipelineKey();
    const opened: string[] = [];
    const wrong: unknown[] = [];
    for (const { method, path, route } of await operations()) {
      const answer = await courier(method, path.slice("/api/v1".length), method === "GET" ? undefined : {});
      const code = answer.status >= 400 ? apiErrorOf(answer)?.code : undefined;
      if (isPipelineCall(method, path)) {
        opened.push(route);
      } else if (code !== "pipeline_key" && !(HAS_ITS_OWN.test(path) && answer.status >= 400)) {
        wrong.push([route, answer.status, code]);
      }
    }
    expect(opened.sort()).toEqual([
      "GET /api/v1/actions/{id}",
      "GET /api/v1/auth/identity",
      "GET /api/v1/health",
      "GET /api/v1/images",
      "GET /api/v1/pipeline",
      "GET /api/v1/pipeline/projects",
      "GET /api/v1/projects/{project}/images/{image}",
      "GET /api/v1/projects/{project}/images/{image}/builds",
      "GET /api/v1/projects/{project}/images/{image}/builds/{number}",
      "GET /api/v1/projects/{project}/images/{image}/refs",
      "GET /api/v1/projects/{project}/pipeline",
      "GET /api/v1/projects/{project}/services/{service}/checked-deploys",
      "GET /api/v1/projects/{project}/services/{service}/checked-deploys/{id}",
      "GET /api/v1/projects/{project}/services/{service}/checked-deploys/{id}/files/{file}",
      "GET /api/v1/projects/{project}/vulnerabilities",
      "POST /api/v1/projects/{project}/images/{image}/builds",
      "POST /api/v1/projects/{project}/services/{service}/checked-deploys",
      "POST /api/v1/projects/{project}/services/{service}/checked-deploys/{id}/revert",
    ]);
    expect(wrong).toEqual([]);
  });

  it("works on the projects it names and no other, for a limited time", async () => {
    await panel.must("POST", "/projects", { name: "bank" });
    const make = (body: object) =>
      panel.person<CreatedApiKey>("POST", "/me/api-keys", { name: "courier", pipeline: true, ...body });
    expect((await make({})).status).toBe(400);
    expect((await make({ projects: ["shop"], expiresInDays: 3650 })).status).toBe(400);

    const { body } = await make({ projects: ["shop"] });
    expect(body).toMatchObject({ level: "write", pipeline: true, projects: ["shop"] });
    expect(Date.parse(body.expiresAt ?? "") - Date.parse(body.createdAt)).toBe(90 * 24 * 3_600_000);
    const courier = panel.withKey(body.token);
    expect((await courier("GET", "/projects/shop/pipeline")).status).toBe(200);
    expect((await courier("GET", "/projects/bank/pipeline")).status).toBe(404);
    const identity = (await courier<CallerIdentity>("GET", "/auth/identity")).body;
    expect(identity.credential).toMatchObject({ kind: "api_key", name: "courier", pipeline: true });

    const { keys } = await panel.must<ApiKeyList>("GET", "/me/api-keys");
    expect(keys).toMatchObject([{ name: "courier", level: "write", pipeline: true }]);
    await panel.must("DELETE", `/me/api-keys/${body.id}`);
    expect((await courier("GET", "/projects/shop/pipeline")).status).toBe(401);
  });

  it("reads nothing secret, and nothing of another project", async () => {
    await panel.must("POST", "/projects", { name: "bank" });
    await panel.must("PUT", `${WEB}/environment`, { env: "API_SECRET=correct-horse-battery" });
    const deployed = await panel.done(`${WEB}/deploy`);
    const courier = await panel.pipelineKey();
    const read: unknown[] = [];
    for (const { method, path, route } of await operations()) {
      if (method !== "GET" || !isPipelineCall(method, path)) {
        continue;
      }
      const id = route.endsWith("/actions/{id}") ? path.replace(/[^/]+$/, deployed.id) : path;
      const { status, body } = await courier("GET", id.slice("/api/v1".length));
      read.push([status, body]);
      const elsewhere = await courier("GET", id.slice("/api/v1".length).replace("/shop/", "/bank/"));
      if (path.includes("/shop/")) {
        expect([route, elsewhere.status]).toEqual([route, 404]);
      }
    }
    const all = JSON.stringify(read);
    expect(all).toContain(deployed.id);
    expect(all).not.toContain("correct-horse-battery");
    expect(all).not.toContain('"bank"');
  });

  it("finds nothing allowed in another project made since under the same name", async () => {
    await panel.turn(true);
    await panel.turnProject(true);
    await panel.declare("web", "staging");
    const courier = await panel.pipelineKey();
    await panel.ended((await panel.must<ActionEntry>("DELETE", WEB, { confirm: "web" })).id);
    await panel.ended((await panel.must<ActionEntry>("DELETE", "/projects/shop", { confirm: "shop" })).id);
    await panel.must("POST", "/projects", { name: "shop" });
    await panel.deployed("web", OLD);

    expect(await refusalOf(courier("POST", `${WEB}/checked-deploys`))).toEqual([403, "environment_not_set"]);
    expect(await panel.pipeline()).toMatchObject({
      on: false,
      services: [{ serviceName: "web", environment: null }],
    });
  });

  it("changes nothing of what it is held by: only an administrator does, at the panel", async () => {
    const member = panel.as(
      await signInMember(context.app, panel.cookie, "mia@example.com", [
        { project: "shop", role: "maintainer" },
      ]),
    );
    const callers: Record<string, Send> = {
      pipeline: await panel.pipelineKey(),
      key: await panel.newKey({ name: "admin's" }),
      member,
      commandLine: await panel.commandLine(),
    };
    const changes = [
      ["PUT", "/pipeline", { on: true, quietHours: null }],
      ["PUT", "/pipeline", { on: false, quietHours: null }],
      ["PUT", "/projects/shop/pipeline", { on: true }],
      ["PUT", "/projects/shop/pipeline", { on: false }],
      ["PUT", "/projects/shop/pipeline/services/web", { environment: "staging" }],
      ["PUT", "/projects/shop/pipeline/services/web", { environment: null }],
      ["PUT", "/sandboxes/settings", { on: true }],
      ["PUT", "/sandboxes/models/shop", {}],
      ["DELETE", "/sandboxes/models/shop", undefined],
    ] as const;
    const said: Record<string, unknown[]> = {};
    for (const [name, send] of Object.entries(callers)) {
      const codes = await Promise.all(
        changes.map(([method, path, body]) => refusalOf(send(method, path, body))),
      );
      said[name] = [...new Set(codes.map((code) => code.join(" ")))];
    }
    expect(said).toEqual({
      pipeline: ["403 pipeline_key"],
      key: ["403 session_required"],
      member: ["403 admin_required"],
      commandLine: ["403 browser_required"],
    });
    expect(await panel.pipeline()).toMatchObject({
      panelOn: false,
      on: false,
      services: [{ environment: null }],
    });
    // Reading them is for whoever sees the project.
    expect((await member("GET", "/projects/shop/pipeline")).status).toBe(200);
    expect((await member<{ projects: unknown[] }>("GET", "/pipeline")).body.projects).toEqual([]);
  });
});

describe("a service in production", () => {
  beforeEach(async () => {
    await panel.declare("web", "production");
  });

  it.each([
    ["key", ["production", "session_required", "forbidden"]],
    ["command-line", ["browser_required"]],
  ] as const)("is changed by no %s, whatever its rights, and still read by it", async (program, refusals) => {
    const send = program === "key" ? await panel.newKey() : await panel.commandLine();
    const before = JSON.stringify((await context.docker.inspectService("shop_web"))?.spec);
    const opened: string[] = [];
    const wrong: unknown[] = [];
    for (const { method, path, route } of await operations()) {
      if (method === "GET" || !path.startsWith("/api/v1/projects/shop")) {
        continue;
      }
      const answer = await send(method, path.slice("/api/v1".length), {});
      const code = answer.status >= 400 ? apiErrorOf(answer)?.code : undefined;
      if (changedBy(program, method, partsOf(path) ?? []) === null) {
        opened.push(route);
      } else if (!refusals.some((refusal) => refusal === code)) {
        wrong.push([route, answer.status, code]);
      }
    }
    expect(wrong).toEqual([]);
    // Written out, so that opening one more of them is somebody's decision.
    expect(opened.sort()).toMatchSnapshot();
    expect(JSON.stringify((await context.docker.inspectService("shop_web"))?.spec)).toBe(before);
    expect((await send("GET", WEB)).status).toBe(200);
    expect((await send("GET", `${WEB}/logs?tail=1`)).status).toBeLessThan(500);
  });

  it.each([
    ["an ordinary key", () => panel.newKey()],
    ["the key of a pipeline", () => panel.pipelineKey()],
    ["the command line", () => panel.commandLine()],
  ] as const)("is reached by %s in no other way of writing its address", async (_, caller) => {
    // It has what any of them would need, were the service not in production.
    await panel.turn(true);
    await panel.turnProject(true);
    const send = await caller();
    const done = async () =>
      (await Promise.all(["service.restart", "service.checked-deploy"].map(panel.activity))).flat().length;
    const before = await done();
    const reached: unknown[] = [];
    for (const act of ["restart", "checked-deploys"]) {
      for (const path of [
        `/projects/shop/services/we%62/${act}`,
        `/projects/sh%6Fp/services/web/${act}`,
        `/projects/shop/services/we%2562/${act}`,
        `/projects/shop/services/web/${act}/`,
        `/projects/shop//services/web/${act}`,
        `//projects/shop/services/web/${act}`,
        `/projects/shop/services/WEB/${act}`,
        `/projects/shop/services/web%2F${act}`,
        `/projects/shop/services/web%20/${act}`,
        `/projects/shop/services/web%00/${act}`,
        `/projects/shop/services/web%FF/${act}`,
        `/projects/shop/services/we%62%FF/${act}`,
        `/projects/shop/services/./web/${act}`,
        `/projects/shop/services/beta/../web/${act}`,
        `/projects/shop/services/beta/%2e%2e/web/${act}`,
        `/projects/shop/services/beta%2F..%2Fweb/${act}`,
        `/projects/shop/services/web;x/${act}`,
        `/projects/shop/servi%63es/web/${act}`,
        `/projects/shop/images/../services/web/${act}`,
        `/projects/shop/images%2F..%2Fservices/web/${act}`,
        `/projects/shop/services/web/%${act.charCodeAt(0).toString(16)}${act.slice(1)}`,
        `/projects/shop/services/web/${act}#/images`,
        `/projects/shop/services/web/${act}?/images/`,
      ]) {
        for (const method of ["POST", "PUT", "post"]) {
          const { status } = await send(method, path, {});
          if (status < 400) {
            reached.push([method, path, status]);
          }
        }
      }
    }
    expect(reached).toEqual([]);
    expect(await done()).toBe(before);
  });

  it("is named by what only exists in the API", async () => {
    const known = (await operations()).map(({ method, path }) => [method, partsOf(path) ?? []] as const);
    const lost = LISTS.filter((pattern) => {
      const [verb, path = ""] = pattern.split(" ");
      // The pages of a node are those of the panel's own server, behind its name.
      const ways = [path, path.replace(/^nodes\/\*\//, "")].map((way) => way.split("/"));
      return !ways.some((wanted) =>
        known.some(
          ([method, parts]) =>
            verb === method &&
            parts.length === wanted.length &&
            wanted.every((part, index) => part === "*" || part === parts[index]),
        ),
      );
    });
    expect(lost).toEqual([]);
  });

  it("is not deployed by the address of a trigger, and the activity says so", async () => {
    await panel.declare("web", null);
    const pull = await panel.trigger();
    const accepted = await pull();
    expect(accepted.status).toBe(202);
    await panel.ended(accepted.body.id);

    await panel.declare("web", "production");
    expect(await refusalOf(pull())).toEqual([403, "production"]);
    expect(await refusalOf(pull())).toEqual([403, "production"]);
    expect(await panel.activity("pipeline.refused")).toMatchObject([
      {
        title: "Refuse to deploy shop/web",
        status: "failed",
        origin: "trigger",
        projectName: "shop",
        serviceName: "web",
        error: expect.stringContaining("shop/web is in production"),
      },
    ]);
  });

  it("is not deployed by asking that address in another way", async () => {
    await panel.declare("web", null);
    const { token } = await panel.must<IssuedDeploymentTrigger>("POST", `${WEB}/deployments/trigger/rotate`);
    await panel.must("PUT", `${WEB}/source`, { image: NEW });
    await panel.declare("web", "production");
    for (const method of ["GET", "HEAD", "POST", "PUT"]) {
      for (const path of ["/api/v1/deploy", `/api/v1/deploy/${token}`]) {
        const answer = await context.app.request(`${TEST_ORIGIN}${path}`, {
          method,
          headers: { authorization: `Bearer ${token}` },
        });
        expect([method, path, answer.status < 400]).toEqual([method, path, false]);
      }
    }
    expect(await running()).toBe(OLD);
  });

  it("is not deployed by a push to its repository", async () => {
    await panel.declare("web", null);
    const push = await panel.repository();
    const accepted = await push();
    expect(accepted.status).toBe(202);
    await vi.waitFor(
      async () => {
        const items = (await panel.must<{ items: ActionEntry[] }>("GET", `${WEB}/deployments`)).items;
        expect(items.every(({ status }) => status !== "queued" && status !== "running")).toBe(true);
      },
      { timeout: 10_000 },
    );
    const before = await running();
    await panel.declare("web", "production");
    // Whoever sends one without its signature learns nothing of what is there.
    expect(await refusalOf(push("unsigned"))).toEqual([401, "invalid_signature"]);
    expect(await refusalOf(push())).toEqual([403, "production"]);
    expect(await running()).toBe(before);
    expect(await panel.activity("pipeline.refused")).toMatchObject([{ origin: "webhook" }]);
  });

  it("gets another version from a person at the panel or on a phone, not from the command line", async () => {
    await panel.must("PUT", `${WEB}/source`, { image: NEW });
    const terminal = await panel.commandLine();
    // Nor by a way round: under another name, it would start with the version it was set to.
    for (const [method, path, body] of [
      ["POST", "deploy", {}],
      ["POST", "checked-deploys", {}],
      ["POST", "releases/1/rollback", { confirm: "web" }],
      ["PUT", "source", { image: OLD }],
      ["POST", "stop", {}],
      ["POST", "rename", { name: "site" }],
      ["POST", "restart", {}],
    ] as const) {
      expect(await refusalOf(terminal(method, `${WEB}/${path}`, body))).toEqual([403, "browser_required"]);
    }
    expect(await panel.activity("pipeline.refused")).toMatchObject([
      {
        title: "Refuse to change shop/web",
        origin: "session",
        actorEmail: "admin@example.com",
        error: expect.stringMatching(
          /a person changes it from the panel's pages .*not from the command line/,
        ),
      },
    ]);
    expect(await running()).toBe(OLD);
    // The person it is of still reads there what they could, the secrets included.
    expect((await terminal("POST", `${WEB}/environment/reveal`, {})).status).toBe(200);

    expect((await panel.done(`${WEB}/deploy`)).status).toBe("succeeded");
    expect(await running()).toBe(NEW);
    expect((await panel.done(`${WEB}/checked-deploys`, {})).status).toBe("succeeded");
    expect((await panel.done(`${WEB}/restart`, undefined, await panel.phone())).status).toBe("succeeded");
  });

  it("keeps what is under way there from a program as well, whatever that was asked for", async () => {
    const callers = [await panel.newKey(), await panel.commandLine()];
    for (const name of ["beta", "other"]) {
      await panel.must("POST", "/projects/shop/services", { name });
    }
    await panel.declare("beta", "staging");
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const begin = (type: string, serviceName?: string, holds: string[] = []) =>
      context.deps.actions.enqueue({
        type,
        title: "Under way",
        projectName: "shop",
        serviceName,
        holds: holds.map((name) => ({ projectName: "shop", serviceName: name })),
        run: () => gate,
      }).id;
    const kept = {
      "in production": begin("service.restart", "web"),
      "not spoken for": begin("service.restart", "other"),
      "that takes one in production along": begin("service.checked-deploy", "beta", ["web"]),
      "of the whole project": begin("project.move"),
    };
    const said = await Promise.all(
      Object.entries(kept).map(async ([what, id]) => [
        what,
        ...(await Promise.all(
          callers.map(async (send) => (await refusalOf(send("POST", `/actions/${id}/cancel`)))[1]),
        )),
      ]),
    );
    expect(said).toEqual([
      ["in production", "production", "browser_required"],
      ["not spoken for", "environment_not_set", "browser_required"],
      ["that takes one in production along", "production", "browser_required"],
      ["of the whole project", "production", "browser_required"],
    ]);
    for (const send of callers) {
      const own = begin("service.scripts", "beta");
      expect((await send("POST", `/actions/${own}/cancel`)).status).toBeLessThan(300);
    }
    expect((await panel.person("POST", `/actions/${kept["in production"]}/cancel`)).status).toBeLessThan(300);
    release();
  });

  it("holds back what would change its whole project, and nothing in the others", async () => {
    const key = await panel.newKey();
    await panel.must("POST", "/projects", { name: "bank" });
    for (const [method, path, body] of [
      ["DELETE", "", { confirm: "shop" }],
      ["PUT", "/env", { env: "A=1" }],
      ["POST", "/services", { name: "beta" }],
      ["POST", "/services/definition", { name: "beta", source: { type: "image", image: NEW } }],
      ["POST", "/databases", { name: "db", engine: "postgres", databaseName: "app" }],
    ] as const) {
      expect(await refusalOf(key(method, `/projects/shop${path}`, body))).toEqual([403, "production"]);
    }
    // The nightly watch of a project is one of its settings, whatever address it is changed at.
    const watch = (send: Send, project: string) =>
      refusalOf(send("PUT", `/security/projects/${project}`, { watched: false }));
    expect(await watch(key, "shop")).toEqual([403, "production"]);
    expect(await watch(await panel.commandLine(), "shop")).toEqual([403, "browser_required"]);
    expect((await watch(key, "bank"))[0]).toBeLessThan(300);
    // Nor is it changed for all of them at once, or for what a whole server runs.
    const settings = {
      enabled: false,
      windowStart: 1,
      windowEnd: 5,
      alertSeverity: "critical",
      retentionDays: 30,
    };
    for (const [path, body] of [
      ["/security/settings", settings],
      ["/security/nodes/front", { watched: false }],
    ] as const) {
      expect(await refusalOf(key("PUT", path, body))).toEqual([403, "person_required"]);
      const terminal = await panel.commandLine();
      expect(await refusalOf(terminal("PUT", path, body))).toEqual([403, "browser_required"]);
    }
    expect((await panel.person("PUT", "/security/settings", settings)).status).toBe(200);
    expect((await key("PUT", "/projects/bank/env", { env: "A=1" })).status).toBeLessThan(300);
    expect((await key("POST", "/projects/bank/services", { name: "beta" })).status).toBe(201);
  });

  it("holds back what is beside it until somebody says that it is in staging", async () => {
    const key = await panel.newKey();
    await panel.must("POST", "/projects/shop/services", { name: "beta" });
    const { activeAction } = await panel.must<ServiceDetail>("POST", "/projects/shop/databases", {
      name: "db",
      engine: "postgres",
      databaseName: "app",
    });
    await panel.ended(activeAction?.id as string);
    const setImage = () => key("PUT", "/projects/shop/services/beta/source", { image: NEW });
    const answer = await setImage();
    expect([answer.status, apiErrorOf(answer)]).toEqual([
      403,
      expect.objectContaining({
        code: "environment_not_set",
        message: expect.stringContaining(
          "Nobody has said what shop/beta is for, and something else of shop is in production",
        ),
      }),
    ]);
    // The database that the one in production works in is the first of these.
    expect(await refusalOf(key("POST", "/projects/shop/services/db/stop"))).toEqual([
      403,
      "environment_not_set",
    ]);
    expect(await refusalOf(key("DELETE", "/projects/shop/services/db", { confirm: "db" }))).toEqual([
      403,
      "environment_not_set",
    ]);

    await panel.declare("beta", "staging");
    expect((await setImage()).status).toBe(200);
    expect((await panel.done("/projects/shop/services/beta/deploy", undefined, key)).status).toBe(
      "succeeded",
    );
    expect(await refusalOf(key("PUT", `${WEB}/source`, { image: NEW }))).toEqual([403, "production"]);
  });

  it("shares none of its address with a service beside it when a program asks", async () => {
    await panel.must("POST", `${WEB}/domains`, domainAt("www.example.com"));
    await panel.must("POST", "/projects/shop/services", { name: "beta" });
    await panel.declare("beta", "staging");
    const DOMAINS = "/projects/shop/services/beta/domains";
    for (const [send, code] of [
      [await panel.newKey({ projects: ["shop"] }), "production_address"],
      [await panel.commandLine(), "browser_required"],
    ] as const) {
      const own = await send<DomainEntry>("POST", DOMAINS, domainAt(`${code.length}.example.com`));
      expect(own.status).toBe(201);
      for (const asked of [
        domainAt("www.example.com", "/login"),
        domainAt("example.com", "/", true),
        domainAt("www.example.com", "/api/v1"),
      ]) {
        expect(await refusalOf(send("POST", DOMAINS, asked))).toEqual([403, code]);
        expect(await refusalOf(send("PUT", `${DOMAINS}/${own.body.id}`, asked))).toEqual([403, code]);
      }
    }
    // Somebody who sees both decides it.
    expect((await panel.person("POST", DOMAINS, domainAt("www.example.com", "/login"))).status).toBe(201);
  });

  it("is left as it was as soon as nobody says so any more", async () => {
    const key = await panel.newKey();
    await panel.declare("web", null);
    expect((await panel.done(`${WEB}/deploy`, undefined, key)).status).toBe("succeeded");
  });

  it("stays in production under another name, and once it is in another project", async () => {
    const key = await panel.newKey();
    await panel.must("POST", "/projects", { name: "bank" });
    await panel.done(`${WEB}/stop`);
    await panel.must("POST", `${WEB}/rename`, { projectName: "bank", name: "site" });
    expect(await panel.pipeline("bank")).toMatchObject({
      services: [{ serviceName: "site", environment: "production" }],
    });
    expect(await refusalOf(key("POST", "/projects/bank/services/site/start"))).toEqual([403, "production"]);
  });
});

it("keeps the origin of a call from standing in for a person", async () => {
  // A key sent along with a session's cookie is still a key.
  await panel.declare("web", "production");
  const { token } = await panel.must<CreatedApiKey>("POST", "/me/api-keys", { name: "both", level: "write" });
  const answer = await call(context.app, `/api/v1${WEB}/deploy`, {
    method: "POST",
    origin: TEST_ORIGIN,
    headers: { authorization: `Bearer ${token}` },
  });
  expect([answer.status, apiErrorOf(answer).code]).toEqual([403, "production"]);
});
