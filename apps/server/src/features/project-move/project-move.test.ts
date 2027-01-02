import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ActionEntry, ProjectMovePlan, ProjectSummary } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { TaskInfo } from "../../core/docker";
import type { FakeTools } from "../../core/tools";
import { apiErrorOf, call, signInMember, type TestContext } from "../../testing/harness";
import { as, SimulatedSsh, TEST_LINK_TIMING, until, waitForNode } from "../../testing/nodes";
import { requirementFor } from "../access/policy";
import * as space from "../backups/run";
import { type FakeEngine, fakeEngine } from "../backups/testing";
import { makeCertificate } from "../certificates/testing";
import { findNodeService } from "../nodes/directory";
import { nodesOf } from "../nodes/manager";
import { listNodeRows } from "../nodes/repo";
import { endWork } from "../nodes/work";
import { environmentOf } from "../pipeline/known";
import { listRetainedVolumes } from "../retained-volumes/repo";
import { readCheckedSettings } from "../service-tabs/checked-deploys/repo";
import { rewriteAllRoutes } from "../service-tabs/domains/changes";
import { insertDomain } from "../service-tabs/domains/repo";
import { listDomainRows } from "../service-tabs/domains/service";
import { listSchedulesOf } from "../service-tabs/scripts/repo";
import { findService, listServiceRecords } from "../services/repo";
import { isRelayConfig, siteRelaysOf } from "../site-relay/panel";
import { listSiteRelays } from "../site-relay/repo";
import { findLastMove, listOpenMoves } from "./repo";
import { moveTiming } from "./run";
import { type Answers, answerPages, Servers } from "./testing";

const HOST = "shop.example.com";
const TIMING = { ...moveTiming };

let servers: Servers;
let sites: Record<string, Answers>;
let databases: Record<string, FakeEngine>;

beforeEach(async () => {
  servers = await Servers.start({ south: "203.0.113.7", north: "203.0.113.8" });
  sites = {};
  databases = {};
  for (const name of ["main", "south", "north"]) {
    sites[name] = {};
    databases[name] = fakeEngine(servers.on(name), {
      dump: `CREATE TABLE orders (); -- from ${name}\n`,
      sizeBytes: 5_000_000,
    });
    answerPages(servers.on(name), sites[name]);
  }
  await servers.ask("POST", "/projects", { name: "shop" });
});

afterEach(async () => {
  Object.assign(moveTiming, TIMING);
  await servers.close();
});

const target = (serviceName: string) => ({ projectName: "shop", serviceName });
const uploadsOf = ({ dataDir }: TestContext) =>
  join(dataDir, "projects", "shop", "web", "volumes", "uploads");
const serviceOn = (server: string, name: string) => findService(servers.on(server).deps.db, "shop", name);
const imported = (server: string) =>
  (databases[server]?.imports ?? []).map(({ stdin }) => stdin.toString("utf8")).join("\n");
const isUp = async (server: string, name: string) => {
  const swarm = await servers.on(server).docker.inspectService(`shop_${name}`);
  return (swarm?.spec.Mode?.Replicated?.Replicas ?? 0) > 0;
};
const summary = async () =>
  Object.fromEntries(
    (await servers.ask<ProjectSummary>("GET", "/projects/shop")).services.map((service) => [
      service.name,
      service,
    ]),
  );

/** A site with files, a secret, a schedule and a database, as somebody would have made it. */
async function makeShop(node?: string): Promise<void> {
  const on = node === undefined ? {} : { node };
  const created = await servers.ask<{ activeAction: ActionEntry }>("POST", "/projects/shop/databases", {
    name: "db",
    engine: "postgres",
    databaseName: "app",
    ...on,
  });
  expect((await servers.finished(created.activeAction.id)).status).toBe("succeeded");
  await servers.ask("POST", "/projects/shop/services", { name: "web", ...on });
  const web = "/projects/shop/services/web";
  await servers.ask("PUT", `${web}/source`, { image: "nginx:alpine" });
  await servers.ask("PUT", `${web}/environment`, { env: "SECRET=hunter2" });
  await servers.ask("POST", `${web}/storage/mounts`, { type: "volume", name: "uploads", mountPath: "/data" });
  await servers.ask("POST", `${web}/scripts`, {
    name: "cron",
    script: "echo hi",
    schedule: { cron: "0 * * * *", timeZone: "UTC" },
  });
  await servers.ask("POST", `${web}/domains`, { host: HOST, port: 80, https: true });
  await servers.deploy("web");
  const server = servers.on(node ?? "main");
  const uploads = uploadsOf(server);
  mkdirSync(join(uploads, "images"), { recursive: true });
  writeFileSync(join(uploads, "images", "logo.png"), "picture");
}

const plan = async (to: string, more = "") =>
  servers.ask<ProjectMovePlan>("GET", `/projects/shop/move?to=${to}${more}`);
const codes = ({ blockers }: ProjectMovePlan) => blockers.map(({ code, service }) => [code, service]);

/** Everything is where it was, and the other server has nothing of it but the data of what ran there. */
async function expectAllAt(server: string, nothingAt: string, kept: readonly string[] = []): Promise<void> {
  expect(await isUp(server, "web")).toBe(true);
  expect(await isUp(server, "db")).toBe(true);
  const other = servers.on(nothingAt);
  expect(listServiceRecords(other.deps.db, "shop")).toEqual([]);
  expect(existsSync(uploadsOf(other))).toBe(false);
  expect(existsSync(join(other.dataDir, "moves"))).toBe(false);
  expect(existsSync(join(servers.on(server).dataDir, "moves"))).toBe(false);
  expect(listRetainedVolumes(other.deps.db).map(({ name }) => name)).toEqual(kept);
  const volumes = (await other.docker.listVolumes()).map(({ name }) => name);
  expect(volumes.filter((name) => name.startsWith("shop"))).toEqual(kept);
  expect(listOpenMoves(servers.context.deps.db)).toEqual([]);
}

describe("moving a project to another server", () => {
  it("takes everything along, and leaves only the volumes behind", async () => {
    await makeShop();
    const before = serviceOn("main", "web");
    const checked = { databases: ["db"], fronts: [] };
    await servers.ask("PUT", "/projects/shop/services/web/checked-deploys/settings", checked);
    await servers.ask("PUT", "/projects/shop/pipeline/services/web", { environment: "production" });

    const action = await servers.move("south");

    expect(action.error).toBeNull();
    expect(action.status).toBe("succeeded");
    expect(action.log).toMatch(/^.*shop-web\S+ answers 200 on south$/m);
    expect(action.log).not.toContain("hunter2");
    const there = servers.on("south");
    expect(serviceOn("south", "web")).toMatchObject({ id: before?.id, createdAt: before?.createdAt });
    expect(readFileSync(join(uploadsOf(there), "images", "logo.png"), "utf8")).toBe("picture");
    expect(imported("south")).toContain("CREATE TABLE orders (); -- from main");
    expect(await isUp("south", "web")).toBe(true);
    expect(await isUp("south", "db")).toBe(true);
    expect(listSchedulesOf(there.deps.db, target("web"))).toMatchObject([{ scriptName: "cron" }]);
    expect(readCheckedSettings(there.deps.db, target("web"))).toEqual(checked);
    // What it is for was said of the service, not of the server it was on.
    const environments = [servers.context, there].map(({ deps }) =>
      environmentOf(deps, "shop", before?.id ?? null),
    );
    expect(environments).toEqual(["production", "production"]);

    const known = await summary();
    expect(known.web).toMatchObject({ node: "south", status: "running" });
    expect(known.db).toMatchObject({ node: "south", status: "running" });
    const revealed = await servers.ask<{ env: string }>(
      "POST",
      "/projects/shop/services/web/environment/reveal",
    );
    expect(revealed.env).toContain("SECRET=hunter2");

    expect(listServiceRecords(servers.context.deps.db, "shop")).toEqual([]);
    expect(await servers.context.docker.inspectService("shop_web")).toBeNull();
    expect(listRetainedVolumes(servers.context.deps.db).map(({ name }) => name)).toEqual([
      "shop_db_data",
      "shop_web_uploads",
    ]);
    expect(existsSync(uploadsOf(servers.context))).toBe(true);
    expect(existsSync(join(servers.context.dataDir, "moves"))).toBe(false);
    expect(existsSync(join(there.dataDir, "moves"))).toBe(false);
    expect(findLastMove(servers.context.deps.db, "shop")).toMatchObject({ step: "done" });
  });

  it("goes on serving its visitors at the same address", async () => {
    await makeShop();
    await servers.move("south");

    const { deps } = servers.context;
    expect(listDomainRows(deps.db, target("web"))).toEqual([]);
    expect(listSiteRelays(deps.db)).toContainEqual(
      expect.objectContaining({ host: HOST, moved: true, direct: false }),
    );
    const files = async (server: string) =>
      Object.fromEntries(
        (await servers.on(server).deps.proxy.readAll()).map(({ file, config }) => [file, config]),
      );
    const here = (await files("main"))["shop__web.yaml"];
    expect(isRelayConfig(here)).toBe(true);
    expect(JSON.stringify(here)).toContain(HOST);
    const there = JSON.stringify((await files("south"))["shop__web.yaml"]);
    expect(there).toContain("relayed-");
    expect(there).not.toContain("certResolver");
  });

  it("brings them through the panel's link when that server lets nobody in, and says so first", async () => {
    await makeShop();
    const relays = siteRelaysOf(servers.context.deps);
    relays.ask = async (_, way) => (way === "link" ? "ready" : "closed");

    const { blockers, warnings } = await plan("south");
    expect(blockers).toEqual([]);
    expect(warnings).toContainEqual({
      code: "relay_link",
      service: null,
      message: expect.stringContaining("Port 443 of south does not answer this panel's server"),
      params: { node: "south" },
    });
    expect((await servers.move("south")).error).toBeNull();

    const passedOn = async () =>
      JSON.stringify(
        (await servers.context.deps.proxy.readAll()).find(({ file }) => file === "shop__web.yaml")?.config,
      );
    expect(await passedOn()).toContain("https://opsifier:3443");

    relays.ask = async () => "ready";
    await relays.tryWays();
    await until(passedOn, (file) => file.includes("https://203.0.113.7:443"));
  });

  it("doesn't start when its visitors could not follow", async () => {
    await makeShop();
    siteRelaysOf(servers.context.deps).ask = async () => "other";
    expect(codes(await plan("south"))).toEqual([["relay", null]]);
  });

  it("comes back, and goes from one node to another", async () => {
    await makeShop();
    expect((await servers.move("south")).status).toBe("succeeded");
    writeFileSync(join(uploadsOf(servers.on("south")), "new.txt"), "from the south");

    const next = await servers.move("north");
    expect(next.error).toBeNull();
    expect((await summary()).web).toMatchObject({ node: "north", status: "running" });
    expect(readFileSync(join(uploadsOf(servers.on("north")), "new.txt"), "utf8")).toBe("from the south");
    expect(imported("north")).toContain("-- from south");
    expect(listServiceRecords(servers.on("south").deps.db, "shop")).toEqual([]);
    expect(listSiteRelays(servers.context.deps.db)).toHaveLength(2);

    // Its first volume was kept here, and has to go before there is room for it again.
    expect(codes(await plan("main"))).toEqual([["volume_kept", "web"]]);
    await servers.run("DELETE", "/retained-volumes/shop_web_uploads", { confirm: "shop_web_uploads" });
    const back = await servers.move("main");
    expect(back.error).toBeNull();
    expect(await isUp("main", "web")).toBe(true);
    expect(readFileSync(join(uploadsOf(servers.context), "new.txt"), "utf8")).toBe("from the south");
    expect((await summary()).web).not.toHaveProperty("node", "north");
    expect(listSiteRelays(servers.context.deps.db)).toEqual([]);
    expect(listDomainRows(servers.context.deps.db, target("web")).map(({ host }) => host)).toContain(HOST);
    const files = await servers.context.deps.proxy.readAll();
    expect(isRelayConfig(files.find(({ file }) => file === "shop__web.yaml")?.config)).toBe(false);
  });

  it("keeps its visitors where they are until it is back on this server, whatever goes on meanwhile", async () => {
    await makeShop();
    await servers.move("south");
    await servers.run("DELETE", "/retained-volumes/shop_web_uploads", { confirm: "shop_web_uploads" });
    const { deps } = servers.context;
    const routes = async () =>
      (await deps.proxy.readAll()).find(({ file }) => file === "shop__web.yaml")?.config;
    // It starts here, and its page doesn't answer yet.
    Object.assign(sites.main ?? {}, { shop_web: 502 });
    Object.assign(moveTiming, { askEveryMs: 5 });
    const { id } = await servers.ask<ActionEntry>("POST", "/projects/shop/move", {
      to: "main",
      confirm: "shop",
    });
    await until(() => isUp("main", "web"), Boolean);
    expect(isRelayConfig(await routes())).toBe(true);

    // The end of another project's move, or a panel that starts, writes every route again.
    await siteRelaysOf(deps).rewrite();
    await rewriteAllRoutes(deps);
    expect(isRelayConfig(await routes())).toBe(true);

    Object.assign(sites.main ?? {}, { shop_web: 200 });
    expect((await servers.finished(id)).status).toBe("succeeded");
    const now = await routes();
    expect(isRelayConfig(now)).toBe(false);
    expect(JSON.stringify(now)).toContain(HOST);
    await siteRelaysOf(deps).rewrite();
    expect(await routes()).toEqual(now);
  });

  it("names the service that doesn't start, and keeps what it had to say", async () => {
    await makeShop();
    const { docker } = servers.on("south");
    const create = docker.createService.bind(docker);
    vi.spyOn(docker, "createService").mockImplementation(async (spec, options) => {
      if (spec.Name === "shop_web") {
        throw new Error("no such command");
      }
      return create(spec, options);
    });
    const list = docker.listTasks.bind(docker);
    const fallen = { id: "t1", containerId: "c1", createdAt: "2030-01-01T00:00:00Z" } as TaskInfo;
    vi.spyOn(docker, "listTasks").mockImplementation(async (filter) =>
      filter?.service === "shop_web" ? [fallen] : list(filter),
    );
    vi.spyOn(docker, "containerLogs").mockImplementation(async function* () {
      yield { stream: "stderr" as const, line: "exec format error" };
    });

    const action = await servers.move("south");

    expect(action.error).toContain("web does not start there. no such command");
    // Once, and not as if a version from before had taken its place.
    expect(action.log?.split("web | exec format error")).toHaveLength(2);
    expect(action.log).toContain("What it printed last, besides requests:");
    await expectAllAt("main", "south", ["shop_db_data"]);
  });

  it("puts everything back when something fails on the other server", async () => {
    await makeShop();
    const engine = databases.south;
    if (engine !== undefined) {
      engine.options.importExit = 1;
    }

    const action = await servers.move("south");

    expect(action.status).toBe("failed");
    expect(action.error).toContain("Everything runs again where it was.");
    await expectAllAt("main", "south");
    expect(findNodeService(servers.context.deps.db, "shop", "web")).toBeUndefined();
    expect(listDomainRows(servers.context.deps.db, target("web")).map(({ host }) => host)).toContain(HOST);
  });

  describe("with a database that is not running", () => {
    beforeEach(async () => {
      await makeShop();
      await servers.run("POST", "/projects/shop/services/db/stop");
    });

    it("reads its data all the same, and leaves it stopped there", async () => {
      const { blockers, warnings } = await plan("south");
      expect(blockers).toEqual([]);
      expect(warnings.map(({ code, service }) => [code, service])).toContainEqual(["database_down", "db"]);

      const action = await servers.move("south");

      expect(action.error).toBeNull();
      expect(action.status).toBe("succeeded");
      expect(imported("south")).toContain("CREATE TABLE orders (); -- from main");
      expect(await isUp("south", "db")).toBe(false);
      expect(serviceOn("south", "db")?.spec.stopped).toBe(true);
      expect(await isUp("south", "web")).toBe(true);
      expect(await servers.context.docker.inspectService("shop_db")).toBeNull();
    });

    it("is refused while the site runs, when its server has no room for any export", async () => {
      const free = vi.spyOn(space, "freeBytes").mockResolvedValue(100 * 1024 * 1024);
      onTestFinished(() => free.mockRestore());

      expect(codes(await plan("south"))).toContainEqual(["disk_here", null]);
      const action = await servers.move("south");
      expect(action.status).toBe("failed");
      expect(action.error).toContain("exporting its databases takes");
      expect(action.log).not.toContain("web: stopping");
      expect(await isUp("main", "web")).toBe(true);
      expect(databases.main?.dumps).toEqual([]);
    });

    it("leaves it stopped where it was when the move fails", async () => {
      const engine = databases.south;
      if (engine !== undefined) {
        engine.options.importExit = 1;
      }

      const action = await servers.move("south");

      expect(action.status).toBe("failed");
      expect(action.error).toContain("Everything runs again where it was.");
      expect(await isUp("main", "web")).toBe(true);
      expect(await isUp("main", "db")).toBe(false);
      expect(serviceOn("main", "db")?.spec.stopped).toBe(true);
      expect(listServiceRecords(servers.on("south").deps.db, "shop")).toEqual([]);
    });
  });

  it("brings the data of a database that was given some and never started", async () => {
    await makeShop();
    const copy = await servers.ask<ActionEntry>("POST", "/projects/shop/duplicate", {
      name: "stage",
      deploy: false,
    });
    expect((await servers.finished(copy.id)).status).toBe("succeeded");

    const moved = await servers.ask<ActionEntry>("POST", "/projects/stage/move", {
      to: "south",
      confirm: "stage",
    });
    const action = await servers.finished(moved.id);

    expect(action.error).toBeNull();
    expect(action.status).toBe("succeeded");
    expect(imported("south")).toContain("CREATE TABLE orders ();");
    const there = servers.on("south");
    expect(await there.docker.inspectVolume("stage_db_data")).not.toBeNull();
    expect(findService(there.deps.db, "stage", "db")?.spec.stopped ?? false).toBe(false);
    const swarm = await there.docker.inspectService("stage_db");
    expect(swarm?.spec.Mode?.Replicated?.Replicas ?? 0).toBe(0);
  });

  it("comes back from a site that no longer answers, whichever server it came from", async () => {
    await makeShop("south");
    Object.assign(sites.main ?? {}, { shop_web: 502 });
    // A site that takes a while is waited for, and this one never comes.
    Object.assign(moveTiming, { answerLimitMs: 30, askEveryMs: 5 });

    const action = await servers.move("main");

    expect(action.status).toBe("failed");
    expect(action.error).toContain("answered 200 before, and 502 on this server");
    await expectAllAt("south", "main", ["shop_db_data"]);
    expect((await summary()).web).toMatchObject({ node: "south", status: "running" });
  });

  it.each([400, 404])("comes back from a page that answers %i there and was there before", async (status) => {
    await makeShop();
    Object.assign(sites.south ?? {}, { shop_web: status });
    Object.assign(moveTiming, { answerLimitMs: 30, askEveryMs: 5 });

    const action = await servers.move("south");

    expect(action.status).toBe("failed");
    expect(action.error).toContain(`answered 200 before, and ${status} on south`);
    await expectAllAt("main", "south", ["shop_db_data"]);
  });

  it("goes with a site that refused its page already", async () => {
    await makeShop();
    Object.assign(sites.main ?? {}, { shop_web: 401 });
    Object.assign(sites.south ?? {}, { shop_web: 403 });

    const action = await servers.move("south");

    expect(action).toMatchObject({ status: "succeeded", error: null });
    expect(action.log).toContain("answers 403 on south");
  });

  it("can be cancelled until the project has changed servers", async () => {
    await makeShop();
    const engine = databases.main;
    if (engine === undefined) {
      throw new Error("No database");
    }
    engine.holdDumps = true;
    const { id } = await servers.ask<ActionEntry>("POST", "/projects/shop/move", {
      to: "south",
      confirm: "shop",
    });
    await until(engine.held, (held) => held === 1);
    const networksOf = async () =>
      (await servers.context.docker.inspectService("shop_db"))?.spec.TaskTemplate.Networks;
    // What is written to it now would be lost, so nobody can.
    expect(await networksOf()).toEqual([]);

    // Meanwhile nobody changes anything in it, and everybody can go on looking.
    const refused = await servers.send("POST", "/projects/shop/services/web/deploy");
    expect([refused.status, apiErrorOf(refused).code]).toEqual([409, "project_moving"]);
    const { moving } = await servers.ask<ProjectSummary>("GET", "/projects/shop");
    expect(moving).toMatchObject({ from: "main", to: "south", actionId: expect.any(String) });
    expect(() =>
      servers.context.deps.actions.enqueue({
        type: "script.run",
        title: "A schedule",
        projectName: "shop",
        serviceName: "web",
        run: async () => {},
      }),
    ).toThrow(/is moving to another server/);
    expect(await summary()).toHaveProperty("web");
    const again = await servers.send("POST", "/projects/shop/move", { to: "north", confirm: "shop" });
    expect(apiErrorOf(again).code).toBe("project_moving");
    const removed = await servers.send("DELETE", "/nodes/south", { confirm: "south" });
    expect(apiErrorOf(removed).code).toBe("node_moving");

    await servers.ask("POST", `/actions/${id}/cancel`);
    engine.release();
    expect((await servers.finished(id)).status).toBe("cancelled");
    engine.holdDumps = false;
    await expectAllAt("main", "south");
    expect(await networksOf()).toHaveLength(1);
    expect((await servers.run("POST", "/projects/shop/services/web/deploy")).status).toBe("succeeded");
  });
});

describe("a move that is cut short", () => {
  it("is undone once the node that has the project is back", async () => {
    await makeShop("south");
    const engine = databases.south;
    if (engine === undefined) {
      throw new Error("No database");
    }
    engine.holdDumps = true;
    const { id } = await servers.ask<ActionEntry>("POST", "/projects/shop/move", {
      to: "main",
      confirm: "shop",
    });
    await until(engine.held, (held) => held === 1);
    expect(await isUp("south", "web")).toBe(false);
    const south = servers.ssh.servers.get("203.0.113.7");
    servers.ssh.servers.delete("203.0.113.7");
    servers.ssh.cut("203.0.113.7");

    const action = await servers.finished(id);
    expect(action.status).toBe("failed");
    expect(action.error).toBe(
      "south went away meanwhile. south can't be reached: its services are started again there as soon as it is back.",
    );
    expect(listOpenMoves(servers.context.deps.db)).toMatchObject([{ step: "copy" }]);

    engine.holdDumps = false;
    engine.release();
    if (south !== undefined) {
      servers.ssh.servers.set("203.0.113.7", south);
    }
    await waitForNode(servers.context, servers.admin, "south", "connected");
    await until(
      () => listOpenMoves(servers.context.deps.db),
      (open) => open.length === 0,
      10_000,
    );
    await expectAllAt("south", "main");
    await until(summary, ({ web }) => web?.node === "south" && web.status === "running");
  });

  it("is undone at once when the node that has the project tells it stops, and is still there for that", async () => {
    await makeShop("south");
    const engine = databases.south;
    const south = servers.engines.get("south");
    if (engine === undefined || south === undefined) {
      throw new Error("No node");
    }
    engine.holdDumps = true;
    const { id } = await servers.ask<ActionEntry>("POST", "/projects/shop/move", {
      to: "main",
      confirm: "shop",
    });
    await until(engine.held, (held) => held === 1);
    endWork(south.context.deps);
    const action = await servers.finished(id);
    engine.holdDumps = false;
    engine.release();
    expect(action.status).toBe("failed");
    expect(action.error).toContain("Everything runs again where it was.");
    await expectAllAt("south", "main");
  });

  it("leaves the copies to go once the other node is back", async () => {
    await makeShop();
    const engine = databases.main;
    if (engine === undefined) {
      throw new Error("No database");
    }
    engine.holdDumps = true;
    const { id } = await servers.ask<ActionEntry>("POST", "/projects/shop/move", {
      to: "south",
      confirm: "shop",
    });
    await until(engine.held, (held) => held === 1);
    const south = servers.ssh.servers.get("203.0.113.7");
    servers.ssh.servers.delete("203.0.113.7");
    servers.ssh.cut("203.0.113.7");
    await waitForNode(servers.context, servers.admin, "south", "unreachable");
    engine.holdDumps = false;
    engine.release();

    const action = await servers.finished(id);
    expect(action.error).toContain("the copies on it go as soon as it is back");
    expect(await isUp("main", "web")).toBe(true);
    // The project is its owners' again, whatever is left over there.
    expect((await servers.run("POST", "/projects/shop/services/web/deploy")).status).toBe("succeeded");

    if (south !== undefined) {
      servers.ssh.servers.set("203.0.113.7", south);
    }
    await until(
      () => listOpenMoves(servers.context.deps.db),
      (open) => open.length === 0,
      10_000,
    );
    await expectAllAt("main", "south");
  });

  it("is not waited for any more when the node it needs is removed", async () => {
    await makeShop();
    const engine = databases.main;
    if (engine === undefined) {
      throw new Error("No database");
    }
    engine.holdDumps = true;
    const { id } = await servers.ask<ActionEntry>("POST", "/projects/shop/move", {
      to: "south",
      confirm: "shop",
    });
    await until(engine.held, (held) => held === 1);
    servers.ssh.servers.delete("203.0.113.7");
    servers.ssh.cut("203.0.113.7");
    await waitForNode(servers.context, servers.admin, "south", "unreachable");
    engine.holdDumps = false;
    engine.release();
    await servers.finished(id);
    expect(listOpenMoves(servers.context.deps.db)).toHaveLength(1);

    await servers.ask("DELETE", "/nodes/south", { confirm: "south" });
    await until(
      () => listOpenMoves(servers.context.deps.db),
      (open) => open.length === 0,
    );
    expect(await isUp("main", "web")).toBe(true);
  });
});

describe("a panel that stops in the middle of a move", () => {
  it("puts everything back once it runs again", async () => {
    await makeShop();
    const engine = databases.main;
    if (engine === undefined) {
      throw new Error("No database");
    }
    engine.holdDumps = true;
    await servers.ask("POST", "/projects/shop/move", { to: "south", confirm: "shop" });
    await until(engine.held, (held) => held === 1);
    expect(await isUp("main", "web")).toBe(false);
    // Its links went with it.
    await nodesOf(servers.context.deps).shutdown();

    const next = await servers.context.restart();
    await until(
      () => listOpenMoves(next.deps.db),
      ([move]) => move?.step === "discard",
    );
    expect(await isUp("main", "web")).toBe(true);

    const ssh = new SimulatedSsh(next.deps.tools as FakeTools);
    for (const [address, server] of servers.ssh.servers) {
      ssh.servers.set(address, server);
    }
    const nodes = nodesOf(next.deps);
    nodes.timing = TEST_LINK_TIMING;
    await Promise.all(listNodeRows(next.deps.db).map(({ id }) => nodes.reopen(id)));
    await until(
      () => listOpenMoves(next.deps.db),
      (open) => open.length === 0,
    );
    await expectAllAt("main", "south");
  });
});

describe("what a move says", () => {
  it("never repeats a secret, in its log or in what went wrong", async () => {
    await makeShop();
    const { docker } = servers.on("south");
    const real = docker.createService.bind(docker);
    docker.createService = async (spec, ...rest) => {
      if (spec.Name === "shop_web") {
        throw new Error("no such option: SECRET=hunter2");
      }
      return real(spec, ...rest);
    };

    const action = await servers.move("south");

    expect(action.status).toBe("failed");
    expect(action.error).toContain("no such option");
    expect(`${action.error} ${action.log}`).not.toContain("hunter2");
    await expectAllAt("main", "south", ["shop_db_data"]);
  });

  it("carries settings larger than a request may usually be", async () => {
    await makeShop();
    const content = "x".repeat(700_000);
    for (const mountPath of ["/a.txt", "/b.txt"]) {
      await servers.ask("POST", "/projects/shop/services/web/storage/mounts", {
        type: "file",
        content,
        mountPath,
      });
    }
    expect((await servers.move("south")).error).toBeNull();
    expect(JSON.stringify(serviceOn("south", "web")?.spec.mounts).length).toBeGreaterThan(1_400_000);
  });
});

describe("a node that can't be believed", () => {
  const answerInstead = (operation: string, change: (value: never) => unknown) => {
    const south = servers.engines.get("south");
    if (south === undefined) {
      throw new Error("No node");
    }
    const { app } = south.context;
    const real = app.fetch.bind(app);
    app.fetch = async (request, ...rest) => {
      const answer = await real(request, ...rest);
      if (!new URL(request.url).pathname.endsWith(`/move/run/${operation}`)) {
        return answer;
      }
      const lines = (await answer.text()).split("\n").map((line) => {
        const event = line === "" ? { t: "" } : JSON.parse(line);
        return event.t === "done" ? JSON.stringify({ ...event, value: change(event.value as never) }) : line;
      });
      return new Response(lines.join("\n"), answer);
    };
  };
  type Packed = {
    services: Array<{ name: string; spec: { mounts: unknown[] }; domains: Array<{ host: string }> }>;
  };

  it("gets no path of the panel's server for what it sends", async () => {
    await makeShop("south");
    answerInstead("pack", ({ services, ...rest }: Packed) => ({
      ...rest,
      services: services.map((service) => ({
        ...service,
        spec: {
          ...service.spec,
          mounts: [...service.spec.mounts, { type: "bind", hostPath: "/", mountPath: "/host" }],
        },
      })),
    }));

    const action = await servers.move("main");

    expect(action.status).toBe("failed");
    expect(action.error).toContain("it would reach this server");
    await expectAllAt("south", "main");
  });

  it("gets no address of the panel, or of another project", async () => {
    await makeShop("south");
    await servers.ask("POST", "/projects", { name: "press" });
    await servers.ask("POST", "/projects/press/services", { name: "news" });
    await servers.ask("POST", "/projects/press/services/news/domains", {
      host: "news.example.com",
      port: 80,
      https: true,
    });
    answerInstead("pack", ({ services, ...rest }: Packed) => ({
      ...rest,
      services: services.map((service) => ({
        ...service,
        domains: service.domains.map((domain) =>
          domain.host === HOST ? { ...domain, host: "news.example.com" } : domain,
        ),
      })),
    }));

    const action = await servers.move("main");

    expect(action.status).toBe("failed");
    expect(action.error).toContain("already answers on news.example.com");
    await expectAllAt("south", "main");
  });
});

describe("what a move asks for first", () => {
  it("says what would move and what changes, and changes nothing", async () => {
    await makeShop();
    const told = await plan("south");
    expect(told).toMatchObject({ from: "main", to: "south", blockers: [] });
    expect(told.services).toEqual([
      { name: "db", type: "postgres", running: true, volumeBytes: 5_000_000 },
      { name: "web", type: "app", running: true, volumeBytes: "picture".length },
    ]);
    expect(listServiceRecords(servers.on("south").deps.db, "shop")).toEqual([]);

    await servers.ask("PUT", "/projects/shop/services/web/environment", { env: "SECRET=changed" });
    expect((await plan("south")).warnings.map(({ code }) => code)).toContain("pending_changes");
  });

  it("says which certificate somebody imported stays behind", async () => {
    await makeShop();
    const { certificate, key } = makeCertificate({ names: [HOST, "other.example.com"] });
    await servers.ask("POST", "/certificates", { certificate, key });

    const { warnings } = await plan("south");

    expect(warnings.filter(({ code }) => code === "imported_certificate")).toEqual([
      expect.objectContaining({ service: "web", params: { host: HOST } }),
    ]);
  });

  it("refuses what can't be moved, and names it", async () => {
    await makeShop();
    await servers.ask("POST", "/projects/shop/databases", { name: "cache", engine: "redis" }).catch(() => {});
    symlinkSync("/etc/passwd", join(uploadsOf(servers.context), "link"));
    const found = codes(await plan("south"));
    expect(found).toContainEqual(["volume_entry", "web"]);

    const action = await servers.move("south");
    expect(action.status).toBe("failed");
    expect(action.error).toContain("Nothing was moved.");
    expect(await isUp("main", "web")).toBe(true);
  });

  it("refuses a name, an address or a volume the other server already uses", async () => {
    await makeShop();
    await servers.ask("POST", "/projects", { name: "press" });
    await servers.ask("POST", "/projects/press/services", { name: "news", node: "south" });
    // Two projects can't have one address, so the one over there was made while the panel wasn't told.
    const south = servers.on("south");
    const [row] = listDomainRows(servers.context.deps.db, target("web")).filter(({ host }) => host === HOST);
    if (row === undefined) {
      throw new Error("No domain");
    }
    insertDomain(south.deps.db, {
      ...row,
      id: "theirs",
      projectName: "press",
      serviceName: "news",
      isPrimary: false,
    });
    mkdirSync(uploadsOf(south), { recursive: true });
    writeFileSync(join(uploadsOf(south), "old.txt"), "kept");
    const found = codes(await plan("south"));
    expect(found).toContainEqual(["address_taken", "web"]);
    expect(found).toContainEqual(["volume_kept", "web"]);
    expect(readFileSync(join(uploadsOf(south), "old.txt"), "utf8")).toBe("kept");
  });

  it("is an administrator's to ask, and typed out", async () => {
    await makeShop();
    expect(requirementFor("GET", "/api/v1/projects/shop/move")).toEqual({ kind: "admin", session: false });
    expect(requirementFor("POST", "/api/v1/projects/shop/move")).toEqual({ kind: "admin", session: false });
    const { app } = servers.context;
    const maintainer = await signInMember(app, servers.admin, "dev@example.com", [
      { project: "shop", role: "maintainer" },
    ]);
    const refused = await call(app, "/api/v1/projects/shop/move", {
      ...as(maintainer),
      method: "POST",
      body: { to: "south", confirm: "shop" },
    });
    expect(refused.status).toBe(403);

    const mistyped = await servers.send("POST", "/projects/shop/move", { to: "south", confirm: "shops" });
    expect(apiErrorOf(mistyped).code).toBe("confirmation_mismatch");
    const nowhere = await servers.send("GET", "/projects/shop/move?to=west");
    expect(nowhere.status).toBe(404);
    const already = await servers.send("GET", "/projects/shop/move?to=main");
    expect(apiErrorOf(already).code).toBe("nothing_to_move");
    await servers.ask("PATCH", "/nodes/south", { closed: true });
    const closed = await servers.send("GET", "/projects/shop/move?to=south");
    expect(closed.status).toBe(409);
  });
});
