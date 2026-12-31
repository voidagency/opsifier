import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ActionEntry,
  CheckedDeploysDocument,
  IssuedBoxIdeToken,
  ProjectSummary,
} from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ActionSource, runAs } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { nodes, pipelineRequests, projects } from "../../core/db/schema";
import { DockerDriverError } from "../../core/docker";
import { serviceUnavailable } from "../../core/errors";
import { call, setupAdmin, type TestContext } from "../../testing/harness";
import {
  joinNode,
  nodeOf,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  until,
  waitForNode,
} from "../../testing/nodes";
import { listActions } from "../actions/repo";
import { boxWorkspaceDir } from "../box/service";
import { RemoteNode } from "../nodes/remote";
import { listNodeRows } from "../nodes/repo";
import { forgetPanel } from "../nodes/state";
import { lookThere } from "../security-watch/link";
import { seedProtection } from "../server-purpose/repo";
import { refusalsOf } from "./barrier";
import { environmentOf, servicesKnown } from "./known";
import {
  busy as busyOn,
  Callers,
  heldInPlace,
  hoursAround,
  refusalOf,
  type Send,
  versionOf,
} from "./testing";

const WEB = "/projects/shop/services/web";
const CHECKED = `${WEB}/checked-deploys`;
const TARGET = { projectName: "shop", serviceName: "web" };
const OLD = "nginx:1.26";
const NEW = "nginx:1.27";
/** The simulation shows an error on every page of a site that runs it. */
const BROKEN = "nginx:broken";

let context: TestContext;
let ssh: SimulatedSsh;
let engine: TestEngine;
let panel: Callers;
let courier: Send;

const setImage = (image: string) => panel.must("PUT", `${WEB}/source`, { image });
const deployBy = (send: Send) => send<ActionEntry>("POST", CHECKED, {});
const newest = async () => (await panel.must<CheckedDeploysDocument>("GET", CHECKED)).items[0];
const there = () => engine.context;
const running = () => versionOf(there(), "shop_web", [OLD, NEW, BROKEN]);
const busy = () => busyOn(there());
/** What that server did of its own, by type. */
const doneThere = (type: string) => listActions(there().deps.db, { limit: 100, types: [type] }).rows;

/** What the panel decided is known there. */
const heardThere = (wanted: string[], serviceName = "web") =>
  until(
    () => refusalsOf(there().deps, { ...TARGET, serviceName }),
    (refusals) => refusals.join() === wanted.join(),
  );

/** As if that server had yet to follow an update of the panel. */
const setVersion = (version: string) =>
  context.deps.db.update(nodes).set({ version }).where(eq(nodes.name, "front")).run();

beforeEach(async () => {
  ({ context, ssh } = await startPanel());
  panel = new Callers(context.app, await setupAdmin(context.app));
  engine = await joinNode({ context, ssh }, panel.cookie, "front");
  await panel.must("PUT", "/nodes/front/server-purpose", { purpose: "staging" });
  await panel.must("POST", "/projects", { name: "shop" });
  await panel.deployed("web", OLD, { node: "front" });
  courier = await panel.pipelineKey();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
  await engine.close();
});

describe("a service on another server", () => {
  it("is refused to a pipeline until everything allows it, and that server knows it by itself", async () => {
    await setImage(NEW);
    await heardThere(["environment_not_set", "automation_off"]);
    expect(await refusalOf(deployBy(courier))).toEqual([403, "environment_not_set"]);
    await panel.turn(true);
    await panel.turnProject(true);
    await heardThere(["environment_not_set"]);
    expect(await refusalOf(deployBy(courier))).toEqual([403, "environment_not_set"]);

    await panel.declare("web", "production");
    await heardThere(["production"]);
    expect(await refusalOf(deployBy(courier))).toEqual([403, "production"]);
    expect(doneThere("service.checked-deploy")).toEqual([]);
    expect(await running()).toBe(OLD);

    await panel.declare("web", "staging");
    await heardThere([]);
    expect(await panel.pipeline()).toMatchObject({
      services: [{ serviceName: "web", node: "front", environment: "staging", refusals: [] }],
    });
    const { status, node, origin, originDetail } = await panel.done(CHECKED, {}, courier);
    expect({ status, node, origin, originDetail }).toEqual({
      status: "succeeded",
      node: "front",
      origin: "api_key",
      originDetail: "courier",
    });
    expect(await running()).toBe(NEW);
  });

  it.each([
    ["production", "production", "shop/web is in production"],
    ["nobody knows what any more", null, "Nobody has said what shop/web is for"],
  ] as const)("is refused there when its turn comes, once it is in %s", async (_, environment, said) => {
    await panel.turn(true);
    await panel.turnProject(true);
    await panel.declare("web", "staging");
    await setImage(NEW);
    const release = busy();
    const asked = await deployBy(courier);
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);

    await panel.declare("web", environment);
    await heardThere([environment === null ? "environment_not_set" : "production"]);
    release();

    const { status, error, node } = await panel.ended(asked.body.id);
    expect({ status, error, node }).toEqual({
      status: "failed",
      error: expect.stringContaining(said),
      node: "front",
    });
    expect(await running()).toBe(OLD);
    expect(await newest()).toBeUndefined();
    expect((await panel.pipeline()).stop).toBeNull();
  });

  it("is refused there what waits, once pipelines are off or people are at work", async () => {
    await panel.turn(true);
    await panel.turnProject(true);
    await panel.declare("web", "staging");
    await setImage(NEW);
    for (const [change, code, said] of [
      [() => panel.turn(false), "automation_off", "Delivery pipelines are off in shop"],
      [
        () => panel.turn(true, hoursAround(context.deps.now())),
        "quiet_hours",
        "People may be at work on shop/web now",
      ],
    ] as const) {
      await panel.turn(true);
      await heardThere([]);
      const release = busy();
      const asked = await deployBy(courier);
      expect(asked.status).toBe(202);
      await change();
      await heardThere([code]);
      release();
      expect((await panel.ended(asked.body.id)).error).toContain(said);
    }
    expect(await running()).toBe(OLD);
  });

  it("is out of reach on a server in production, which only that server knows", async () => {
    await panel.turn(true);
    await panel.turnProject(true);
    await panel.declare("web", "staging");
    seedProtection(there().deps.db, "production", new Date());
    expect(await panel.refusals("web")).toEqual(["server_in_production"]);
    expect(await refusalOf(deployBy(courier))).toEqual([403, "server_in_production"]);
    const refused = await until(
      () => panel.activity("pipeline.refused"),
      (items) => items.length > 0,
    );
    expect(refused).toMatchObject([{ node: "front", origin: "api_key", originDetail: "courier" }]);
  });

  it("is changed by no program in production, whatever version its server runs", async () => {
    const pull = await panel.trigger();
    const key = await panel.newKey();
    const terminal = await panel.commandLine();
    await panel.declare("web", "production");
    for (const version of [null, "0.1.0"]) {
      if (version !== null) {
        setVersion(version);
      }
      for (const [send, code] of [
        [key, "production"],
        [terminal, "browser_required"],
      ] as const) {
        expect(await refusalOf(send("POST", `${WEB}/deploy`))).toEqual([403, code]);
        expect(await refusalOf(send("POST", `${WEB}/stop`))).toEqual([403, code]);
        expect(await refusalOf(send("PUT", `${WEB}/source`, { image: NEW }))).toEqual([403, code]);
        expect(await refusalOf(send("DELETE", WEB, { confirm: "web" }))).toEqual([403, code]);
      }
      expect(await refusalOf(pull())).toEqual([403, "production"]);
    }
    expect(doneThere("service.deploy")).toHaveLength(1);
    expect(await running()).toBe(OLD);
  });

  it.each([
    ["by a key", () => panel.newKey()],
    ["from the command line", () => panel.commandLine()],
    ["by the address of a trigger", () => panel.trigger()],
  ] as const)("is not deployed there once it is in production, asked for before %s", async (_, caller) => {
    const send = (await caller()) as Send;
    await setImage(NEW);
    const release = busy();
    const asked = await until(
      () => send<ActionEntry>("POST", `${WEB}/deploy`),
      ({ status }) => status === 202,
    );
    await panel.declare("web", "production");
    await heardThere(["production", "automation_off"]);
    release();
    const { status, error } = await panel.ended(asked.body.id);
    expect([status, error]).toEqual(["failed", expect.stringContaining("shop/web is in production")]);
    expect(await running()).toBe(OLD);
  });

  it("is deployed there for a person who asked for it before it was put in production", async () => {
    await setImage(NEW);
    const release = busy();
    const { body } = await panel.person<ActionEntry>("POST", `${WEB}/deploy`);
    await panel.declare("web", "production");
    await heardThere(["production", "automation_off"]);
    release();
    expect((await panel.ended(body.id)).status).toBe("succeeded");
    expect(await running()).toBe(NEW);
  });

  it("is deployed by no push once in production, and who sends one unsigned learns nothing of it", async () => {
    const push = await panel.repository();
    await until(push, ({ status }) => status !== 404);
    await panel.declare("web", "production");
    await heardThere(["production", "automation_off"]);
    const unsigned = await push("unsigned");
    expect(unsigned.status).toBe(401);
    expect(JSON.stringify(unsigned.body)).not.toContain("shop/web");
    expect(await refusalOf(push())).toEqual([403, "production"]);
    // An earlier version would deploy it: nothing is sent there, signed or not.
    setVersion("0.1.0");
    for (const signed of ["unsigned", "signed"] as const) {
      const answer = await push(signed);
      expect([answer.status, JSON.stringify(answer.body)]).toEqual([
        503,
        expect.not.stringContaining("shop/web"),
      ]);
    }
  });

  it("is written by no editor of a box once in production", async () => {
    await panel.must("POST", "/projects/shop/box", { name: "dev", preset: "static-site", node: "front" });
    await panel.must("PUT", "/projects/shop/services/dev/box/ide", { enabled: true });
    const { token } = await panel.must<IssuedBoxIdeToken>(
      "POST",
      "/projects/shop/services/dev/box/ide/token",
      { expiresInHours: 24 },
    );
    const file = join(
      boxWorkspaceDir(there().deps, { projectName: "shop", serviceName: "dev" }),
      "notes.txt",
    );
    writeFileSync(file, "What visitors see");
    const editor: Send = (method, path, body) =>
      call(context.app, `/api/v1/ide/shop/dev${path}`, {
        method,
        body,
        headers: { authorization: `Bearer ${token}` },
      });
    const { body } = await editor<{ version: string }>("GET", "/file?path=notes.txt");
    const write = () =>
      editor("PUT", "/file", { path: "notes.txt", content: "By a program", version: body.version });
    await panel.declare("dev", "production");
    await heardThere(["production", "automation_off"], "dev");
    expect(await refusalOf(write())).toEqual([403, "production"]);
    setVersion("0.1.0");
    expect(await refusalOf(write())).toEqual([503, "ide_unreachable"]);
    expect(readFileSync(file, "utf8")).toBe("What visitors see");
  });

  it("is not worked in for a program that the panel goes on for by itself", async () => {
    await panel.must("POST", "/projects/shop/box", { name: "dev", preset: "static-site", node: "front" });
    const repository = { url: "https://git.example.com/acme/shop.git", folder: "." };
    await panel.must("PUT", "/projects/shop/services/dev/box/repository", repository);
    expect((await panel.done("/projects/shop/services/dev/deploy")).status).toBe("succeeded");
    await panel.declare("dev", "production");
    await heardThere(["production", "automation_off"], "dev");
    const [node] = listNodeRows(context.deps.db);
    if (node === undefined) {
      throw new Error("There is no node.");
    }
    const ctx = { signal: AbortSignal.timeout(10_000), log: () => {} };
    /** What a survey is told when it has the packages of the box looked at there. */
    const look = async (by: ActionSource) =>
      (await runAs(by, () => lookThere(context.deps, node, { ...TARGET, serviceName: "dev" }, ctx))).reason;
    const key: ActionSource = { origin: "api_key", actorEmail: "admin@example.com", detail: "robot" };
    const terminal: ActionSource = {
      origin: "session",
      actorEmail: "admin@example.com",
      commandLine: true,
    };
    for (const program of [key, terminal]) {
      expect(await look(program)).toContain("shop/dev is in production");
      expect(await look({ origin: "system", onBehalfOf: program })).toContain("shop/dev is in production");
    }
    // What the watch does every night, for nobody, goes on there.
    expect(await look({ origin: "system" })).toBeNull();
  });

  it("is joined by none of another project, nor given its server, when a program asks for one there", async () => {
    await panel.must("POST", "/projects", { name: "lab" });
    await panel.must("POST", "/projects/lab/services/definition", {
      name: "tool",
      node: "front",
      source: { type: "image", image: OLD },
      deploy: false,
    });
    const TOOL = "/projects/lab/services/tool";
    const mount = { type: "bind", hostPath: "/srv/tool", mountPath: "/server", acknowledgeRisk: true };
    const programs = [
      [await panel.newKey(), "production", "person_required"],
      [await panel.commandLine(), "browser_required", "browser_required"],
    ] as const;
    await panel.declare("web", "production");
    await heardThere(["production", "automation_off"]);
    for (const [send, inProject, onServer] of programs) {
      expect(await refusalOf(send("POST", `${TOOL}/rename`, { projectName: "shop", name: "tool" }))).toEqual([
        403,
        inProject,
      ]);
      expect(await refusalOf(send("POST", `${TOOL}/storage/mounts`, mount))).toEqual([403, onServer]);
    }
    expect((await panel.person("POST", `${TOOL}/storage/mounts`, mount)).status).toBe(201);
    const moved = await panel.person("POST", `${TOOL}/rename`, { projectName: "shop", name: "tool" });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  });

  it("leaves behind there, once deleted, what no program erases nor takes up again", async () => {
    const DB = "/projects/shop/services/db";
    const make = (send: Send) =>
      refusalOf(send("POST", "/projects/shop/services", { name: "db", node: "front" }));
    await make(panel.person);
    await panel.must("POST", `${DB}/storage/mounts`, { type: "volume", name: "data", mountPath: "/data" });
    await panel.must("PUT", `${DB}/source`, { image: "postgres:18" });
    expect((await panel.done(`${DB}/deploy`)).status).toBe("succeeded");
    await panel.declare("db", "production");
    await heardThere(["production", "automation_off"], "db");
    const gone = await panel.person<ActionEntry>("DELETE", DB, { confirm: "db" });
    expect((await panel.ended(gone.body.id)).status).toBe("succeeded");

    const erase = (send: Send) =>
      send<ActionEntry>("DELETE", "/nodes/front/retained-volumes/shop_db_data", { confirm: "shop_db_data" });
    for (const [send, code] of [
      [await panel.newKey(), "production"],
      [await panel.commandLine(), "browser_required"],
    ] as const) {
      expect(await refusalOf(erase(send))).toEqual([403, code]);
      expect(await make(send)).toEqual([403, code]);
    }
    expect((await panel.ended((await erase(panel.person)).body.id)).status).toBe("succeeded");
    expect((await make(await panel.newKey()))[0]).toBe(201);
  });

  it("leaves its name there to no copy of a project that a program asks for", async () => {
    const withFiles = async (project: string) => {
      const files = `/projects/${project}/services/files`;
      await panel.must("POST", `/projects/${project}/services`, { name: "files", node: "front" });
      await panel.must("POST", `${files}/storage/mounts`, {
        type: "volume",
        name: "data",
        mountPath: "/data",
      });
      await panel.must("PUT", `${files}/source`, { image: OLD });
      expect((await panel.done(`${files}/deploy`)).status).toBe("succeeded");
      return files;
    };
    await withFiles("shop");
    await panel.must("POST", "/projects", { name: "live" });
    const files = await withFiles("live");
    await panel.declare("files", "production", "live");
    const gone = await panel.person<ActionEntry>("DELETE", files, { confirm: "files" });
    expect((await panel.ended(gone.body.id)).status).toBe("succeeded");
    const emptied = await panel.person<ActionEntry>("DELETE", "/projects/live", { confirm: "live" });
    expect((await panel.ended(emptied.body.id)).status).toBe("succeeded");

    const copy = (send: Send) =>
      send<ActionEntry>("POST", "/projects/shop/duplicate", { name: "live", data: "none", deploy: false });
    expect(await refusalOf(copy(await panel.newKey()))).toEqual([403, "production"]);
    expect(await refusalOf(copy(await panel.commandLine()))).toEqual([403, "browser_required"]);
    const made = await copy(panel.person);
    expect(made.status).toBe(202);
    expect((await panel.ended(made.body.id)).status).toBe("succeeded");
  });

  it("is not brought into a project that has something in production by the command line", async () => {
    await panel.must("POST", "/projects", { name: "lab" });
    await panel.must("POST", "/projects/lab/services", { name: "tool", node: "front" });
    // The panel has lost what it knew of that project, whose name is one in production now.
    context.deps.db.delete(projects).where(eq(projects.name, "lab")).run();
    await until(
      async () => (await nodeOf(context, panel.cookie, "front")).details?.strays,
      (strays) => strays?.length === 1,
    );
    await panel.must("POST", "/projects", { name: "lab" });
    await panel.must("POST", "/projects/lab/services", { name: "live" });
    await panel.declare("live", "production", "lab");
    const bring = (send: Send) => refusalOf(send("POST", "/nodes/front/projects", { projects: ["lab"] }));
    expect(await bring(await panel.commandLine())).toEqual([403, "browser_required"]);
    expect((await bring(panel.person))[0]).toBe(200);
  });

  it("stays in production when its server leaves the panel", async () => {
    await panel.declare("web", "production");
    await heardThere(["production", "automation_off"]);
    const { deps } = there();
    const alone = { ...deps, config: { ...deps.config, link: null } } as AppDeps;
    forgetPanel(alone);
    const id = servicesKnown(deps.db, "shop").find(({ name }) => name === "web")?.id ?? null;
    expect(environmentOf(alone, "shop", id)).toBe("production");
  });

  it("is not deployed by a pipeline while its server is of an earlier version", async () => {
    await panel.turn(true);
    await panel.turnProject(true);
    await panel.declare("web", "staging");
    setVersion("0.1.0");
    expect(await refusalOf(deployBy(courier))).toEqual([409, "node_outdated"]);
    expect(context.deps.db.select().from(pipelineRequests).all()).toEqual([]);
    expect(await panel.refusals("web")).toEqual(["server_unreachable"]);
  });
});

describe("a version that a pipeline had put in place on another server", () => {
  beforeEach(async () => {
    await panel.serverStages();
    await panel.deployed("api", OLD);
    await panel.turn(true);
    await panel.turnProject(true);
    await panel.declare("web", "staging");
    await panel.declare("api", "staging");
    await setImage(BROKEN);
  });

  it("stops the pipelines of the project when it is taken back there", async () => {
    const { id, status } = await panel.done(CHECKED, {}, courier);
    expect(status).toBe("failed");
    const { stop } = await until(
      () => panel.pipeline(),
      (pipeline) => pipeline.stop !== null,
    );
    expect(stop).toMatchObject({ reason: "reverted", serviceName: "web", actionId: id });
    await heardThere(["automation_off"]);
    expect(await refusalOf(deployBy(courier))).toEqual([409, "automation_off"]);
  });

  it("stops them once the panel hears of it, when the link was cut meanwhile", async () => {
    const release = busy();
    const asked = await deployBy(courier);
    expect(asked.status).toBe(202);
    await engine.stop();
    await waitForNode(context, panel.cookie, "front", "unreachable");
    release();
    await until(
      () => doneThere("service.checked-deploy")[0]?.status,
      (status) => status === "failed",
    );
    // It may not go on from there, whatever it asks for: nobody answers for that server.
    expect((await panel.pipeline()).stop).toBeNull();
    expect(await refusalOf(deployBy(courier))).toEqual([409, "deployment_under_way"]);
    expect(await refusalOf(courier("POST", "/projects/shop/services/api/checked-deploys", {}))).toEqual([
      409,
      "deployment_under_way",
    ]);

    await engine.restart();
    await waitForNode(context, panel.cookie, "front", "connected");
    const { stop } = await until(
      () => panel.pipeline(),
      (pipeline) => pipeline.stop !== null,
    );
    expect(stop).toMatchObject({ reason: "reverted", actionId: asked.body.id });
  });

  it("stops them for a way back they ask for whose answer is lost, and that fails", async () => {
    await setImage(NEW);
    const { id } = await panel.done(CHECKED, {}, courier);
    vi.spyOn(there().docker, "updateService").mockRejectedValue(
      new DockerDriverError("no space left on device", 500),
    );
    const send = RemoteNode.prototype.send;
    vi.spyOn(RemoteNode.prototype, "send").mockImplementationOnce(async function (this: RemoteNode, request) {
      (await send.call(this, request)).resume();
      throw serviceUnavailable("node_unreachable", "The link went.");
    });
    expect(await refusalOf(courier("POST", `${CHECKED}/${id}/revert`, { confirm: "web" }))).toEqual([
      503,
      "node_unreachable",
    ]);
    expect((await panel.pipeline()).stop).toMatchObject({ reason: "asked", serviceName: "web" });
    // Whoever turns them on again before its end is told of that.
    context.advance(1000);
    await panel.turnProject(true);
    const { stop } = await until(
      () => panel.pipeline(),
      (pipeline) => pipeline.stop !== null,
    );
    expect(stop).toMatchObject({ reason: "stuck", serviceName: "web" });
  });

  it("stops them when that server is taken off the panel before anybody knows", async () => {
    const held = heldInPlace(there());
    const asked = await deployBy(courier);
    expect(asked.status).toBe(202);
    await held.inPlace();
    await engine.stop();
    await waitForNode(context, panel.cookie, "front", "unreachable");
    held.release();
    await panel.must("DELETE", "/nodes/front", { confirm: "front" });
    const { stop } = await until(
      () => panel.pipeline(),
      (pipeline) => pipeline.stop !== null,
    );
    expect(stop).toMatchObject({ reason: "interrupted", serviceName: "web", actionId: asked.body.id });
    expect(context.deps.db.select().from(pipelineRequests).all()).toMatchObject([{ outcome: "interrupted" }]);
  });
});

it("says what holds each service back, wherever it runs", async () => {
  await panel.serverStages();
  await panel.deployed("api", OLD);
  await panel.declare("api", "staging");
  await panel.declare("web", "production");
  const { services } = await panel.pipeline();
  expect(services.map(({ serviceName, node, refusals }) => [serviceName, node, refusals])).toEqual([
    ["api", null, ["automation_off"]],
    ["web", "front", ["production", "automation_off"]],
  ]);
  const known = await panel.must<ProjectSummary>("GET", "/projects/shop");
  expect(known.services).toHaveLength(2);

  await engine.stop();
  await waitForNode(context, panel.cookie, "front", "unreachable");
  const alone = await panel.pipeline();
  expect(alone.services.find(({ serviceName }) => serviceName === "web")).toMatchObject({
    environment: "production",
    refusals: ["production", "automation_off", "server_unreachable"],
  });
});
