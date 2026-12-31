import type {
  ActionEntry,
  AllowlistEntry,
  AllowlistState,
  ConsoleInfo,
  DeploySettings,
  RetainedVolumeList,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { PANEL_PROTOCOL, SESSION_PROTOCOL_PREFIX } from "../../core/realtime";
import {
  apiErrorOf,
  createTestContext,
  listenOnLoopback,
  setupAdmin,
  type TestContext,
} from "../../testing/harness";
import { Callers, refusalOf, type Send } from "./testing";

/** What a call changes beside what its address names: another project, a server's folders, an address. */

const TOOL = "/projects/lab/services/tool";

let context: TestContext;
let panel: Callers;

beforeEach(async () => {
  context = await createTestContext({ env: { OPSIFIER_HELPER_IMAGE: "busybox:1.37" } });
  panel = new Callers(context.app, await setupAdmin(context.app));
  await panel.serverStages();
  await panel.must("POST", "/projects", { name: "shop" });
  await panel.must("PUT", "/projects/shop/env", { env: "LIVE=yes" });
  await panel.deployed("web", "nginx:1.26");
  await panel.must("POST", "/projects", { name: "lab" });
  await panel.must("POST", "/projects/lab/services", { name: "tool" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
});

/** Those who act without a person at a screen, and what each of them is told. */
const PROGRAMS = [
  ["a key", () => panel.newKey(), "production", "person_required"],
  ["the command line", () => panel.commandLine(), "browser_required", "browser_required"],
] as const;

const refusedInActivity = async () => (await panel.activity("pipeline.refused")).map(({ title }) => title);

describe("a project that has something in production", () => {
  const move = (send: Send, projectName: string, path = TOOL) =>
    send<ActionEntry>("POST", `${path}/rename`, { projectName, name: "tool" });
  const isIn = async (project: string) =>
    (await panel.person("GET", `/projects/${project}/services/tool`)).status === 200;

  it.each(PROGRAMS)("gets no service of another one from %s", async (_, caller, code) => {
    await panel.declare("web", "production");
    await panel.declare("tool", "staging", "lab");
    const send = await caller();
    // Making one there is refused, and bringing one there comes to the same thing.
    expect(await refusalOf(send("POST", "/projects/shop/services", { name: "tool" }))).toEqual([403, code]);
    expect(await refusalOf(move(send, "shop"))).toEqual([403, code]);
    expect(await isIn("shop")).toBe(false);
    expect(await refusedInActivity()).toContainEqual(expect.stringContaining("change shop"));
    // Within its own project, and for a person, all is as it was.
    expect((await send("POST", `${TOOL}/rename`, { projectName: "lab", name: "kit" })).status).toBe(200);
    expect(
      (
        await panel.person("POST", "/projects/lab/services/kit/rename", {
          projectName: "shop",
          name: "tool",
        })
      ).status,
    ).toBe(200);
    expect(await isIn("shop")).toBe(true);
  });

  it("gets none either when it was put in production while a program was being answered", async () => {
    const send = await panel.newKey();
    const { docker } = context;
    const look = docker.inspectService.bind(docker);
    let looks = 0;
    vi.spyOn(docker, "inspectService").mockImplementation(async (name) => {
      looks += 1;
      if (looks === 1) {
        await panel.declare("web", "production");
      }
      return look(name);
    });
    expect(await refusalOf(move(send, "shop"))).toEqual([403, "production"]);
    expect(looks).toBeGreaterThan(0);
    expect([await isIn("shop"), await isIn("lab")]).toEqual([false, true]);
  });

  it("takes nobody's word for what comes from elsewhere, unless it is in production too", async () => {
    await panel.declare("tool", "staging", "lab");
    const said = async (project: string) =>
      (await panel.pipeline(project)).services.find(({ serviceName }) => serviceName === "tool")?.environment;
    expect((await move(panel.person, "shop")).status).toBe(200);
    expect(await said("shop")).toBeNull();
    // It was said where it was, and it holds there.
    expect((await move(panel.person, "lab", "/projects/shop/services/tool")).status).toBe(200);
    expect(await said("lab")).toBe("staging");
    await panel.declare("tool", "production", "lab");
    expect((await move(panel.person, "shop")).status).toBe(200);
    expect(await said("shop")).toBe("production");
  });

  it.each(PROGRAMS)("keeps the volumes of a service it no longer has from %s", async (_, caller, code) => {
    await panel.must("POST", "/projects/shop/services", { name: "db" });
    await panel.must("POST", "/projects/shop/services/db/storage/mounts", {
      type: "volume",
      name: "data",
      mountPath: "/data",
    });
    await panel.must("PUT", "/projects/shop/services/db/source", { image: "postgres:18" });
    await panel.done("/projects/shop/services/db/deploy");
    const gone = await panel.person<ActionEntry>("DELETE", "/projects/shop/services/db", { confirm: "db" });
    await panel.ended(gone.body.id);
    await panel.declare("web", "production");
    const volumes = async () =>
      (await panel.must<RetainedVolumeList>("GET", "/retained-volumes")).volumes.map(({ name }) => name);
    const erase = (send: Send) =>
      send<ActionEntry>("DELETE", "/retained-volumes/shop_db_data", { confirm: "shop_db_data" });
    expect(await refusalOf(erase(await caller()))).toEqual([403, code]);
    expect(await volumes()).toEqual(["shop_db_data"]);
    expect((await panel.ended((await erase(panel.person)).body.id)).status).toBe("succeeded");
    expect(await volumes()).toEqual([]);
  });

  it.each(PROGRAMS)(
    "keeps what it left behind from %s, once nothing is in production any more",
    async (_, caller, code) => {
      const DB = "/projects/shop/services/db";
      const make = async (send: Send, name = "db") =>
        refusalOf(send("POST", "/projects/shop/services", { name }));
      await make(panel.person);
      await panel.must("POST", `${DB}/storage/mounts`, { type: "volume", name: "data", mountPath: "/data" });
      await panel.must("PUT", `${DB}/source`, { image: "postgres:18" });
      await panel.done(`${DB}/deploy`);
      await panel.declare("db", "production");
      const gone = await panel.person<ActionEntry>("DELETE", DB, { confirm: "db" });
      expect((await panel.ended(gone.body.id)).status).toBe("succeeded");

      const send = await caller();
      const erase = (by: Send) =>
        by<ActionEntry>("DELETE", "/retained-volumes/shop_db_data", { confirm: "shop_db_data" });
      expect(await refusalOf(erase(send))).toEqual([403, code]);
      // Another one of that name would find the files, and could be told to do anything with them.
      expect(await make(send)).toEqual([403, code]);
      expect(
        await refusalOf(
          send("POST", "/projects/shop/services/web/rename", { projectName: "shop", name: "db" }),
        ),
      ).toEqual([403, code]);
      expect((await make(send, "other"))[0]).toBe(201);
      expect(await refusedInActivity()).toEqual(["Refuse to touch what shop/db left behind"]);

      expect((await panel.ended((await erase(panel.person)).body.id)).status).toBe("succeeded");
      expect((await make(send))[0]).toBe(201);
    },
  );
});

describe("a service's access to the server", () => {
  const MOUNT = { type: "bind", hostPath: "/srv/tool", mountPath: "/server", acknowledgeRisk: true };
  /** Each way to give it to one, but a Compose file and a template, which ask the same question. */
  async function ways(send: Send) {
    const { deploy } = await panel.must<{ deploy: DeploySettings }>("GET", `${TOOL}/advanced`);
    return [
      send("POST", `${TOOL}/storage/mounts`, MOUNT),
      send("PUT", `${TOOL}/advanced/deploy`, { ...deploy, capAdd: ["SYS_ADMIN"] }),
      send("POST", "/projects/lab/services/definition", {
        name: "other",
        source: { type: "image", image: "busybox:1.37" },
        mounts: [MOUNT],
      }),
    ];
  }

  it.each(PROGRAMS)(
    "is given by no program once something is in production: %s",
    async (_, caller, _c, code) => {
      const send = await caller();
      await panel.declare("web", "production");
      for (const asked of await ways(send)) {
        expect(await refusalOf(asked)).toEqual([403, code]);
      }
      expect(await refusedInActivity()).toEqual(["Refuse to give a service access to the server"]);
      expect((await panel.person("POST", `${TOOL}/storage/mounts`, MOUNT)).status).toBe(201);
      // What it has already is not given again, and the rest of the service is changed as before.
      expect((await send("PUT", `${TOOL}/source`, { image: "busybox:1.37" })).status).toBe(200);
      // A copy of the project would give it to a service more.
      expect(await refusalOf(send("POST", "/projects/lab/duplicate", { name: "lab-two" }))).toEqual([
        403,
        code,
      ]);
    },
  );

  it("is given by none either as soon as pipelines may act, and by all of them until then", async () => {
    const key = await panel.newKey();
    expect((await key("POST", `${TOOL}/storage/mounts`, MOUNT)).status).toBe(201);
    await panel.turn(true);
    const second = { ...MOUNT, hostPath: "/srv/more", mountPath: "/more" };
    const answer = await key("POST", `${TOOL}/storage/mounts`, second);
    expect([answer.status, apiErrorOf(answer)]).toEqual([
      403,
      expect.objectContaining({
        code: "person_required",
        message: expect.stringContaining(
          "only a person signed in to the panel gives a service access to the server",
        ),
      }),
    ]);
    await panel.turn(false);
    expect((await key("POST", `${TOOL}/storage/mounts`, second)).status).toBe(201);
  });

  it("does not come back with an earlier version when a program asks for that one", async () => {
    await panel.must("PUT", `${TOOL}/source`, { image: "busybox:1.37" });
    const { deploy } = await panel.must<{ deploy: DeploySettings }>("GET", `${TOOL}/advanced`);
    for (const capAdd of [["SYS_ADMIN"], []]) {
      await panel.must("PUT", `${TOOL}/advanced/deploy`, { ...deploy, capAdd });
      await panel.done(`${TOOL}/deploy`);
    }
    await panel.declare("web", "production");
    const back = (send: Send) =>
      send<ActionEntry>("POST", `${TOOL}/releases/1/rollback`, { confirm: "tool" });
    expect(await refusalOf(back(await panel.commandLine()))).toEqual([403, "browser_required"]);
    expect(await refusalOf(back(await panel.newKey()))).toEqual([403, "person_required"]);
    expect((await panel.ended((await back(panel.person)).body.id)).status).toBe("succeeded");
  });

  it("doesn't open a shell over its folders to the command line, which has no console of the server", async () => {
    await panel.declare("web", "production");
    const { url, close } = await listenOnLoopback(context.app, (server) =>
      context.deps.realtime.attach(server),
    );
    const sockets: WebSocket[] = [];
    const opened = (token: string, path: string) =>
      new Promise<number>((resolve) => {
        const socket = new WebSocket(`${url.replace("http", "ws")}/api/v1/terminal/${path}`, [
          PANEL_PROTOCOL,
          `${SESSION_PROTOCOL_PREFIX}${token}`,
        ]);
        sockets.push(socket);
        socket.once("open", () => resolve(101));
        socket.once("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
        socket.on("error", () => resolve(0));
      });
    try {
      const token = await panel.sessionToken();
      const cli = panel.withSession(token);
      expect(await opened(token, "host")).toBe(403);
      await cli("PUT", `${TOOL}/source`, { image: "busybox:1.37" });
      expect(await refusalOf(cli("POST", `${TOOL}/storage/mounts`, { ...MOUNT, hostPath: "/" }))).toEqual([
        403,
        "browser_required",
      ]);
      await panel.done(`${TOOL}/deploy`, undefined, cli);
      const mounts = (await context.docker.inspectService("lab_tool"))?.spec.TaskTemplate.ContainerSpec
        .Mounts;
      expect(mounts ?? []).toEqual([]);
      // Its own console, with nothing of the server in it, is as it was.
      const { tasks } = await panel.must<ConsoleInfo>("GET", `${TOOL}/console`);
      expect(await opened(token, `lab/tool?task=${tasks[0]?.id}&program=sh`)).toBe(101);
    } finally {
      for (const socket of sockets) {
        socket.terminate();
      }
      context.deps.realtime.close();
      await close();
    }
  });
});

describe("what visitors reach of a service in production without a password", () => {
  const LIST = "/server-purpose/allowlist";
  const entry = (value: string, service = "web") => ({ project: "shop", service, kind: "path", value });
  const open = async () =>
    (await panel.must<AllowlistState>("GET", LIST)).entries
      .filter(({ service }) => service === "web")
      .map(({ value }) => value);

  it("is changed by no command line, which can ask a person for it", async () => {
    const kept = await panel.must<AllowlistEntry>("POST", LIST, entry("/hook"));
    const cli = await panel.commandLine();
    expect((await cli("POST", LIST, entry("/early"))).status).toBe(201);
    await panel.declare("web", "production");
    for (const asked of [cli("POST", LIST, entry("/admin")), cli("DELETE", `${LIST}/${kept.id}`)]) {
      const answer = await asked;
      expect([answer.status, apiErrorOf(answer)]).toEqual([
        403,
        expect.objectContaining({
          code: "browser_required",
          params: expect.objectContaining({ askable: "yes" }),
        }),
      ]);
    }
    expect(await open()).toEqual(["/hook", "/early"]);
    // Beside it too, until somebody says that a service is in staging.
    await panel.must("POST", "/projects/shop/services", { name: "beta" });
    expect(await refusalOf(cli("POST", LIST, entry("/x", "beta")))).toEqual([403, "browser_required"]);
    await panel.declare("beta", "staging");
    expect((await cli("POST", LIST, entry("/x", "beta"))).status).toBe(201);
    expect((await panel.person("DELETE", `${LIST}/${kept.id}`)).status).toBe(200);
  });
});
