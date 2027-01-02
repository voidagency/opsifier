import type {
  ActionEntry,
  ApiKeyList,
  CallerIdentity,
  CreatedApiKey,
  ProjectList,
  Sandbox,
  SandboxList,
  SandboxModel,
  ServiceDetail,
} from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiTokens, users } from "../../core/db/schema";
import type { ApiDocument } from "../../testing/api-surface";
import { apiErrorOf, call, signInMember, TEST_ORIGIN, type TestContext } from "../../testing/harness";
import { type DatabaseTestContext, setupDatabaseTests } from "../databases/testing";
import { testLane } from "../service-tabs/site-tests/container";
import { isSandboxCall } from "./calls";
import { endless, eventually, holder, letMake, type Send, sandboxKey, sandboxOnceMade } from "./testing";

const MODEL = "shop";
const IMAGE = "traefik/whoami:v1.10";
/**
 * What goes by a secret made for it alone, be it a trigger's, an editor's, or that of a program on somebody else's
 * server: no key opens it, whatever it is for.
 */
const HAS_ITS_OWN = /^\/api\/v1\/(deploy|ide|outside-programs)(\/|$)/;

describe("the key of a program that works in sandboxes", () => {
  let suite: DatabaseTestContext;
  let context: TestContext;
  let program: Send;

  async function app(project: string, name = "web"): Promise<void> {
    expect((await suite.api(`/projects/${project}/services`, "POST", { name })).status).toBe(201);
    await suite.api(`/projects/${project}/services/${name}/source`, "PUT", { image: IMAGE });
    expect((await suite.run(`/projects/${project}/services/${name}/deploy`)).status).toBe("succeeded");
  }

  beforeEach(async () => {
    suite = await setupDatabaseTests();
    ({ context } = suite);
    await app(MODEL);
    await suite.api("/projects", "POST", { name: "bank" });
    await app("bank");
    program = await letMake(suite, MODEL);
  });

  afterEach(() => suite.close());

  /** Every operation of the API, with something in place of each name its path takes. */
  async function operations(project: string): Promise<{ method: string; path: string; route: string }[]> {
    const { body } = await suite.api<ApiDocument>("/openapi.json");
    const names: Record<string, string> = { project, service: "web" };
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

  it("makes the calls of its list, and is refused every other one of the API", async () => {
    const { project } = await sandboxOnceMade(program, { model: MODEL });
    const opened: string[] = [];
    const wrong: unknown[] = [];
    for (const { method, path, route } of await operations(project)) {
      const answer = await program(path.slice("/api/v1".length), method, method === "GET" ? undefined : {});
      const code = answer.status >= 400 ? apiErrorOf(answer)?.code : undefined;
      if (isSandboxCall(method, path)) {
        opened.push(route);
      } else if (code !== "sandbox_key" && !(HAS_ITS_OWN.test(path) && answer.status >= 400)) {
        wrong.push([route, answer.status, code]);
      }
    }
    expect(opened.sort()).toEqual([
      "DELETE /api/v1/projects/{project}/services/{service}/mailbox/messages",
      "DELETE /api/v1/sandboxes/{sandbox}",
      "GET /api/v1/actions/{id}",
      "GET /api/v1/auth/identity",
      "GET /api/v1/health",
      "GET /api/v1/projects/{project}",
      "GET /api/v1/projects/{project}/services/{service}",
      "GET /api/v1/projects/{project}/services/{service}/import",
      "GET /api/v1/projects/{project}/services/{service}/logs/search",
      "GET /api/v1/projects/{project}/services/{service}/mailbox",
      "GET /api/v1/projects/{project}/services/{service}/mailbox/messages",
      "GET /api/v1/projects/{project}/services/{service}/mailbox/messages/{message}",
      "GET /api/v1/projects/{project}/services/{service}/script-runs",
      "GET /api/v1/projects/{project}/services/{service}/script-runs/{id}",
      "GET /api/v1/projects/{project}/services/{service}/scripts",
      "GET /api/v1/projects/{project}/services/{service}/tests",
      "GET /api/v1/projects/{project}/services/{service}/tests/runs/{run}",
      "GET /api/v1/projects/{project}/services/{service}/tests/runs/{run}/files/{file}",
      "GET /api/v1/sandboxes",
      "GET /api/v1/sandboxes/{sandbox}",
      "POST /api/v1/projects/{project}/services/{service}/import/files/upload",
      "POST /api/v1/projects/{project}/services/{service}/restart",
      "POST /api/v1/projects/{project}/services/{service}/script-runs",
      "POST /api/v1/projects/{project}/services/{service}/script-runs/{id}/cancel",
      "POST /api/v1/projects/{project}/services/{service}/tests/runs",
      "POST /api/v1/sandboxes",
    ]);
    expect(wrong).toEqual([]);
  });

  it("reaches its sandboxes, and neither their model, nor another project, nor another key's", async () => {
    const mine = await sandboxOnceMade(program, { model: MODEL });
    const other = holder(context, await sandboxKey(suite.api, [MODEL], "others"));
    const theirs = await sandboxOnceMade(other, { model: MODEL });

    for (const { method, path } of await operations("PROJECT")) {
      if (!isSandboxCall(method, path) || !path.includes("/PROJECT")) {
        continue;
      }
      for (const project of [MODEL, "bank", theirs.project]) {
        const asked = path.slice("/api/v1".length).replace("PROJECT", project);
        const answer = await program(asked, method, method === "GET" ? undefined : {});
        expect([method, asked, answer.status]).toEqual([method, asked, 404]);
      }
    }
    expect((await program(`/projects/${mine.project}/services/web`)).status).toBe(200);
    expect((await program(`/sandboxes/${theirs.id}`)).status).toBe(404);
    expect((await program(`/sandboxes/${theirs.id}`, "DELETE")).status).toBe(404);
    const { body } = await program<SandboxList>("/sandboxes");
    expect(body.sandboxes.map(({ id }) => id)).toEqual([mine.id]);
    // What other keys may have copied is none of its business.
    expect((await suite.api<SandboxModel>("/sandboxes/models/bank", "PUT", {})).status).toBe(200);
    expect((await program<SandboxList>("/sandboxes")).body.models.map(({ project }) => project)).toEqual([
      MODEL,
    ]);
    expect((await suite.api<SandboxList>("/sandboxes")).body.models).toHaveLength(2);
    // It counts among those there are, all the same: that is what the next one waits for.
    expect(body.held).toBe(2);
    // What made another project is not for it to read either.
    const { body: made } = await suite.api<Sandbox>(`/sandboxes/${theirs.id}`);
    expect((await program(`/actions/${made.actionId}`)).status).toBe(404);
    expect((await program<ActionEntry>(`/actions/${mine.actionId}`)).body.projectName).toBe(mine.project);
  });

  it("restarts what runs in its sandbox, and changes nothing else of it", async () => {
    const { project } = await sandboxOnceMade(program, { model: MODEL });
    const web = `/projects/${project}/services/web`;

    const restart = await program<ActionEntry>(`${web}/restart`, "POST");
    expect(restart.status).toBe(202);
    await eventually(
      async () => (await program<ActionEntry>(`/actions/${restart.body.id}`)).body.status,
      (status) => status === "succeeded",
    );
    for (const [path, method, body] of [
      [`${web}/source`, "PUT", { image: "nginx:alpine" }],
      [`${web}/deploy`, "POST", undefined],
      [`${web}/environment`, "PUT", { env: "A=1" }],
      [`${web}/environment/reveal`, "POST", undefined],
      [`${web}/advanced/ports`, "POST", { published: 8080, target: 80, protocol: "tcp" }],
      [`${web}/domains`, "POST", { host: "away.example.com" }],
      [`${web}/scripts/run`, "PUT", { script: "echo" }],
      [`/projects/${project}/expiry`, "PUT", { expiresAt: "2099-01-01T00:00:00Z", deleteVolumes: false }],
      [`/projects/${project}/expiry`, "DELETE", undefined],
      [`/projects/${project}`, "DELETE", { confirm: project }],
      [`/projects/${project}/duplicate`, "POST", { name: "mine", data: "none" }],
      ["/projects", "POST", { name: "mine" }],
      ["/projects", "GET", undefined],
      ["/sandboxes/settings", "PUT", { limit: 20 }],
      ["/sandboxes/models/bank", "PUT", {}],
      ["/sandboxes/models/shop", "DELETE", undefined],
      ["/me/api-keys", "POST", { name: "more" }],
      ["/approvals", "GET", undefined],
    ] as const) {
      const refused = await program(path, method, body);
      expect([method, path, refused.status, apiErrorOf(refused).code]).toEqual([
        method,
        path,
        403,
        "sandbox_key",
      ]);
    }
  });

  it("says what it is, and is told what it can do", async () => {
    const before = (await program<CallerIdentity>("/auth/identity")).body;
    expect(before.credential).toMatchObject({
      kind: "api_key",
      name: "tries",
      level: "write",
      sandboxModels: [MODEL],
      projects: [],
    });
    expect(before.projects).toEqual([]);
    expect(before.operations.map(({ method, path }) => `${method} ${path}`).sort()).toEqual([
      "DELETE /api/v1/sandboxes/{sandbox}",
      "GET /api/v1/actions/{id}",
      "GET /api/v1/auth/identity",
      "GET /api/v1/health",
      "GET /api/v1/sandboxes",
      "GET /api/v1/sandboxes/{sandbox}",
      "POST /api/v1/sandboxes",
    ]);

    const { project } = await sandboxOnceMade(program, { model: MODEL });
    const after = (await program<CallerIdentity>("/auth/identity")).body;
    expect(after.projects).toEqual([{ name: project, role: "operator" }]);
    expect(after.operations.filter(({ projects }) => projects !== null)).toHaveLength(19);

    const { keys } = (await suite.api<ApiKeyList>("/me/api-keys")).body;
    expect(keys).toMatchObject([{ name: "tries", level: "write", sandboxModels: [MODEL], projects: [] }]);
  });

  it("is made by an administrator, for models there are, and for nothing else", async () => {
    const make = (body: object, api: Send = suite.api) =>
      api<CreatedApiKey>("/me/api-keys", "POST", { name: "more", ...body });
    expect(apiErrorOf(await make({ sandboxModels: ["bank"] })).fields).toEqual({
      sandboxModels: "bank is not a project that may be copied into sandboxes",
    });
    expect((await make({ sandboxModels: [] })).status).toBe(400);
    expect((await make({ sandboxModels: [MODEL], pipeline: true, projects: [MODEL] })).status).toBe(400);
    expect((await make({ sandboxModels: [MODEL], projects: [MODEL] })).status).toBe(400);
    expect((await make({ sandboxModels: [MODEL], expiresInDays: 3650 })).status).toBe(400);

    const cookie = await signInMember(context.app, suite.cookie, "dev@example.com", [
      { project: MODEL, role: "maintainer" },
    ]);
    const member: Send = (path, method, body) =>
      call(context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });
    const refused = await make({ sandboxModels: [MODEL] }, member);
    expect([refused.status, apiErrorOf(refused).code]).toEqual([403, "admin_required"]);
    expect((await member("/sandboxes", "GET")).status).toBe(403);
    expect((await member("/sandboxes", "POST", { model: MODEL })).status).toBe(403);
  });

  it("is worth nothing once its owner is no administrator any more, or it is revoked", async () => {
    const { id, project } = await sandboxOnceMade(program, { model: MODEL });
    const setRole = (role: "admin" | "member") =>
      context.deps.db.update(users).set({ role }).where(eq(users.email, "admin@example.com")).run();

    setRole("member");
    expect((await program(`/projects/${project}`)).status).toBe(404);
    expect((await program("/sandboxes", "POST", { model: MODEL })).status).toBe(403);
    expect((await program(`/sandboxes/${id}`)).status).toBe(403);

    setRole("admin");
    expect((await program(`/projects/${project}`)).status).toBe(200);
    const { keys } = (await suite.api<ApiKeyList>("/me/api-keys")).body;
    expect((await suite.api(`/me/api-keys/${keys[0]?.id}`, "DELETE")).status).toBe(200);
    expect((await program(`/projects/${project}`)).status).toBe(401);
    // What it asked for goes at its time all the same.
    expect((await suite.api<Sandbox>(`/sandboxes/${id}`)).body.state).toBe("ready");
  });

  it("opens no project to a version of the panel that knows nothing of sandboxes", async () => {
    await sandboxOnceMade(program, { model: MODEL });
    // Whatever else was asked for with it.
    const wide = { name: "wide", level: "write", sandboxModels: [MODEL] };
    expect((await suite.api("/me/api-keys", "POST", wide)).status).toBe(201);
    const rows = context.deps.db.select().from(apiTokens).all();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({ level: "read", projects: [], pipeline: false, sandboxModels: [MODEL] });
    }
  });

  it("is not given a project made under the name of one of its sandboxes", async () => {
    const { id, project } = await sandboxOnceMade(program, { model: MODEL });
    await program(`/sandboxes/${id}`, "DELETE");
    await eventually(
      async () => (await suite.api<Sandbox>(`/sandboxes/${id}`)).body.state,
      (state) => state === "ended",
    );
    expect((await suite.api("/projects", "POST", { name: project })).status).toBe(201);

    expect((await program(`/projects/${project}`)).status).toBe(404);
    const { projects } = (await suite.api<ProjectList>("/projects")).body;
    expect(projects.find(({ name }) => name === project)).not.toHaveProperty("sandboxOf");
  });

  it("has nobody wait behind the pages it checks, nor waits behind theirs", async () => {
    const { project } = await sandboxOnceMade(program, { model: MODEL });
    let release = () => {};
    // The browser of the server's own checks, taken for as long as somebody's suite likes.
    void testLane(context.deps).run(
      new AbortController().signal,
      () => {},
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    const check = { kind: "pages", paths: ["/"] };
    const started = await program<ActionEntry>(`/projects/${project}/services/web/tests/runs`, "POST", check);
    const ended = await eventually(
      async () => (await program<ActionEntry>(`/actions/${started.body.id}`)).body.status,
      (status) => status !== "queued" && status !== "running",
    );
    expect(["succeeded", "failed"]).toContain(ended);
    release();
  });

  it("never keeps the panel from being updated, as a person's work does", async () => {
    const { project } = await sandboxOnceMade(program, { model: MODEL });
    const update = () => context.deps.actions.assertCanEnqueue({ type: "panel.update" });
    const running = endless(context.deps, project);
    // Behind it, one that the program asked for itself.
    expect((await program(`/projects/${project}/services/web/restart`, "POST")).status).toBe(202);
    expect(update).not.toThrow();

    expect((await suite.api(`/projects/${project}/services/web/restart`, "POST")).status).toBe(202);
    expect(update).toThrow(/cannot restart while/);
    context.deps.actions.cancel(running.id);
  });

  it("checks pages, and has no suite of its own run beside its sandbox", async () => {
    const { project } = await sandboxOnceMade(program, { model: MODEL });
    const runs = `/projects/${project}/services/web/tests/runs`;

    const refused = await program(runs, "POST", { kind: "suite", upload: "x" });
    expect([refused.status, apiErrorOf(refused).code]).toEqual([403, "sandbox_key"]);
    const { body } = await suite.api<ServiceDetail>(`/projects/${project}/services/web`);
    expect(body.primaryUrl).toContain(project);
    const started = await program<ActionEntry>(runs, "POST", { kind: "pages", paths: ["/"] });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
  });
});
