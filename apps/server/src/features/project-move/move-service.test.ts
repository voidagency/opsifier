import type { FileSource, FileSourceList, ProjectNetworkState, ProjectSummary } from "@opsifier/contract";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fileSources } from "../../core/db/schema";
import type { FakeTools } from "../../core/tools";
import { apiErrorOf } from "../../testing/harness";
import { SimulatedSsh, TEST_LINK_TIMING, until } from "../../testing/nodes";
import { FILE_SOURCE_KEY_CONTEXT } from "../file-sources/key";
import { NodeManager, nodesOf } from "../nodes/manager";
import { unreachable } from "../nodes/remote";
import { listNodeRows } from "../nodes/repo";
import { buildState } from "../nodes/state";
import { reachTiming } from "../private-network/reach";
import { isNetworked } from "../private-network/repo";
import { findService, listServiceRecords } from "../services/repo";
import { isRelayConfig } from "../site-relay/panel";
import { findLastMove, isUnderWay, listOpenMoves } from "./repo";
import { moveTiming } from "./run";
import { useShop } from "./shop-testing";
import type { Carrier, FinishedAction, Servers } from "./testing";

// Each makes a panel and two nodes, then waits for real links: a second, and five on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

const shop = useShop();
const { panelDb, engineOf, answerAs, swarmOf, isUp, namesOn, idOf, hasStandIn, isOpen, isNetworkOn } = shop;
const { makeDatabase, makeApp, makeShop, referToDatabase, plan, move, begin, watch, lose, succeeded } = shop;
let servers: Servers;
let carrier: Carrier;

beforeEach(() => {
  ({ servers, carrier } = shop);
});

const envOf = async (server: string, name: string) =>
  (await swarmOf(server, name))?.spec.TaskTemplate.ContainerSpec.Env?.sort();
const logOf = async (id: string): Promise<string> =>
  (await servers.ask<FinishedAction>("GET", `/actions/${id}`)).log;
const codesOf = (list: Array<{ code: string; service: string | null }>) =>
  list.map(({ code, service }) => (service === null ? code : `${code} ${service}`)).sort();

describe("moving a database away from the app that uses it", () => {
  it("says first what it takes, and changes nothing", async () => {
    await makeShop();
    const told = await plan("db", "south");
    expect(told).toMatchObject({
      from: "main",
      to: "south",
      service: "db",
      services: [{ name: "db", type: "postgres", running: true, volumeBytes: 5_000_000 }],
      restarts: [{ service: "web", server: "main" }],
      privateNetwork: { enabled: false, needed: true, turnsOn: true },
      blockers: [],
    });
    expect(codesOf(told.warnings)).toEqual(["apart web", "private_network"]);
    expect(told.warnings.find(({ code }) => code === "apart")?.params).toEqual({
      other: "db",
      milliseconds: expect.stringMatching(/^\d+$/),
    });
    expect(told.warnings.find(({ code }) => code === "private_network")?.params).toEqual({
      from: "main",
      fromPort: "51820",
      to: "south",
      toPort: "51820",
    });
    expect(isNetworkOn()).toBe(false);
    expect(namesOn("south")).toEqual([]);
  });

  it("leaves the app calling it by the name it knew", async () => {
    await makeShop();
    const id = idOf("db");
    const changed = watch("main");

    const action = await move("db", "south");

    succeeded(action);
    expect(action.title).toBe("Move db of shop to south");
    expect(namesOn("main")).toEqual(["docs", "web"]);
    expect(namesOn("south")).toEqual(["db"]);
    expect(await isUp("south", "db")).toBe(true);
    expect(
      engineOf("south")
        .imports.map(({ stdin }) => stdin.toString("utf8"))
        .join("\n"),
    ).toContain("-- from main");
    expect(await isUp("main", "web")).toBe(true);
    expect(await isOpen("main", "web")).toBe(true);
    // What has nothing to do with it never noticed.
    expect(changed).not.toContain("shop_docs");

    expect(isNetworkOn()).toBe(true);
    expect(await hasStandIn("main", id)).toBe(true);
    expect(await hasStandIn("south", id)).toBe(false);
    const { endpoints } = await servers.ask<ProjectNetworkState>("GET", "/projects/shop/private-network");
    expect(endpoints.find(({ service }) => service === "db")).toMatchObject({
      server: "south",
      host: "shop_db",
      port: 5432,
      reachableFrom: ["main", "south"],
    });
    expect(action.log).toContain("The rest of shop reaches it at shop_db:5432, from each of its servers");
    expect(findLastMove(panelDb(), "shop")).toMatchObject({ service: "db", step: "done", users: [] });
  });

  it("stops the app meanwhile, and lets nobody in before it is certain", async () => {
    await makeShop();
    engineOf("main").holdDumps = true;
    const id = await begin("db", "south");
    await until(engineOf("main").held, (held) => held === 1);

    // Nothing writes to it, and nothing can: whoever still tries finds it gone.
    expect(await isUp("main", "web")).toBe(false);
    expect(await isOpen("main", "web")).toBe(false);
    expect((await swarmOf("main", "db"))?.spec.TaskTemplate.Networks).toEqual([]);
    expect(await isUp("main", "docs")).toBe(true);
    expect(await isOpen("main", "docs")).toBe(true);
    const { moving } = await servers.ask<ProjectSummary>("GET", "/projects/shop");
    expect(moving).toMatchObject({ from: "main", to: "south", service: "db" });

    answerAs("main", { shop_web: 502 });
    engineOf("main").holdDumps = false;
    engineOf("main").release();
    await until(() => isUp("main", "web"), Boolean);
    expect(listOpenMoves(panelDb())).toMatchObject([{ step: "join" }]);
    expect(await isOpen("main", "web")).toBe(false);
    const said = "answers 502 with db on south so far.";
    await until(async () => (await logOf(id)).includes(said), Boolean);

    answerAs("main", { shop_web: 200 });
    const action = await servers.finished(id);
    succeeded(action);
    expect(await isOpen("main", "web")).toBe(true);
    // However often it was asked.
    expect(action.log.split(said)).toHaveLength(2);
  });

  it("signs in to the database wherever it starts, before the app does", async () => {
    await makeShop();
    const accepted = "The database accepts the panel's credentials.";
    const order = ({ log }: FinishedAction) =>
      [...log.matchAll(/The database accepts the panel's credentials\.|web: starting again/g)].map(String);

    const away = await move("db", "south");
    succeeded(away);
    expect(order(away)).toEqual([accepted, "web: starting again"]);

    // Going back, it only starts what it had stopped there.
    engineOf("main").options.importExit = 1;
    const failed = await move("db", "main");
    expect(failed.status).toBe("failed");
    expect(await isUp("south", "db")).toBe(true);
    expect(order(failed)).toEqual([accepted, "web: starting again"]);
  });

  it("brings both back when the app doesn't work with it from there", async () => {
    await makeShop();
    const id = idOf("db");
    engineOf("main").holdDumps = true;
    Object.assign(moveTiming, { answerLimitMs: 30 });
    const action = await begin("db", "south");
    await until(engineOf("main").held, (held) => held === 1);
    answerAs("main", { shop_web: 502 });
    engineOf("main").holdDumps = false;
    engineOf("main").release();

    const { status, error } = await servers.finished(action);

    expect(status).toBe("failed");
    expect(error).toContain("answered 200 before, and 502 with db on south.");
    // It isn't said to run while its site says otherwise.
    expect(error).toContain("Everything was started again where it was.");
    expect(error).toContain("answered 200 before, and 502 now that it is back.");
    expect(listOpenMoves(panelDb())).toEqual([]);
    expect(namesOn("main")).toEqual(["db", "docs", "web"]);
    expect(namesOn("south")).toEqual([]);
    expect([await isUp("main", "db"), await isUp("main", "web")]).toEqual([true, true]);
    expect((await swarmOf("main", "db"))?.spec.TaskTemplate.Networks).not.toEqual([]);
    expect(await isOpen("main", "web")).toBe(true);
    // The network was only there for this move.
    expect(isNetworkOn()).toBe(false);
    await until(
      () => hasStandIn("main", id),
      (there) => !there,
    );
    expect(findLastMove(panelDb(), "shop")).toMatchObject({
      step: "undone",
      users: [],
      turnedNetworkOn: false,
    });
  });

  it("keeps what the panel told the app of it, until they are together again", async () => {
    await makeShop();
    await referToDatabase();
    const env = () => envOf("main", "web");
    const before = await env();
    expect(before?.join("\n")).toMatch(/DB_PASSWORD=\S{8,}\nDB_URL=postgres\S+@shop-db:5432\/app/);
    expect(codesOf((await plan("db", "south")).warnings)).toContain("reference web");

    succeeded(await move("db", "south"));
    const noted = () => findService(panelDb(), "shop", "web")?.spec.references.databases.main;
    expect(noted()?.sealedValues).toEqual(expect.any(String));
    await servers.deploy("web");
    expect(await env()).toEqual(before);

    await servers.run("DELETE", "/retained-volumes/shop_db_data", { confirm: "shop_db_data" });
    succeeded(await move("db", "main"));
    expect(noted()).toEqual({ service: "db" });
    await servers.deploy("web");
    expect(await env()).toEqual(before);
  });
});

describe("moving an app away from its database", () => {
  it("takes the app alone, and never stops the database", async () => {
    await makeShop();
    const id = idOf("db");
    const changed = watch("main");
    expect(await plan("web", "south")).toMatchObject({
      services: [{ name: "web" }],
      restarts: [],
      privateNetwork: { enabled: false, needed: true, turnsOn: true },
      blockers: [],
    });

    const action = await move("web", "south");

    succeeded(action);
    expect(namesOn("main")).toEqual(["db", "docs"]);
    expect(namesOn("south")).toEqual(["web"]);
    expect(await isUp("south", "web")).toBe(true);
    expect(changed.filter((name) => name !== "shop_web")).toEqual([]);
    expect(await hasStandIn("south", id)).toBe(true);
    // Its visitors still come through this server.
    const config = (await servers.context.deps.proxy.readAll()).find(({ file }) => file === "shop__web.yaml");
    expect(isRelayConfig(config?.config)).toBe(true);
  });

  it("takes along what the panel told it of its database, under the other server's own seal", async () => {
    await makeShop();
    await referToDatabase();
    const before = await envOf("main", "web");
    expect(before?.join("\n")).toMatch(/DB_PASSWORD=\S{8,}/);

    succeeded(await move("web", "south"));
    const noted = (server: string) =>
      findService(servers.on(server).deps.db, "shop", "web")?.spec.references.databases.main;
    expect(noted("south")?.sealedValues).toEqual(expect.any(String));
    expect(await envOf("south", "web")).toEqual(before);
    await servers.deploy("web");
    expect(await envOf("south", "web")).toEqual(before);

    succeeded(await move("web", "main"));
    expect(noted("main")).toEqual({ service: "db" });
    await servers.deploy("web");
    expect(await envOf("main", "web")).toEqual(before);
  });

  it("goes to where its database is, and is together with it again", async () => {
    await makeDatabase("db", "south");
    await servers.ask("PUT", "/projects/shop/private-network", { enabled: true });
    await makeApp("web", "DATABASE_URL=postgres://app:hunter2@shop_db:5432/app");
    expect((await plan("web", "south")).warnings.map(({ code }) => code)).not.toContain("apart");

    succeeded(await move("web", "south"));

    expect(namesOn("south")).toEqual(["db", "web"]);
    expect(await isUp("south", "web")).toBe(true);
    // Somebody else turned it on, so it stays.
    expect(isNetworkOn()).toBe(true);
  });
});

describe("a database that joins the app that uses it", () => {
  const makeApart = async () => {
    await makeDatabase("db");
    await servers.ask("PUT", "/projects/shop/private-network", { enabled: true });
    await makeApp("web", "DATABASE_URL=postgres://app:hunter2@shop_db:5432/app", "south");
  };

  it("stops the app there while it comes, and starts it with what has come", async () => {
    await makeApart();
    const id = idOf("db");
    expect(await plan("db", "south")).toMatchObject({
      restarts: [{ service: "web", server: "south" }],
      privateNetwork: { enabled: true, needed: false, turnsOn: false },
    });
    engineOf("main").holdDumps = true;
    const action = await begin("db", "south");
    await until(engineOf("main").held, (held) => held === 1);
    expect(await isUp("south", "web")).toBe(false);
    expect(await isOpen("south", "web")).toBe(false);
    // Nothing there answers in its name any more when its copy starts.
    expect(await hasStandIn("south", id)).toBe(false);
    engineOf("main").holdDumps = false;
    engineOf("main").release();

    succeeded(await servers.finished(action));
    expect(namesOn("south")).toEqual(["db", "web"]);
    expect([await isUp("south", "db"), await isUp("south", "web")]).toEqual([true, true]);
    await until(() => isOpen("south", "web"), Boolean);
  });

  it("starts the app again only once the copy next to it is gone, when it goes back", async () => {
    await makeApart();
    const id = idOf("db");
    Object.assign(moveTiming, { answerLimitMs: 30 });
    engineOf("main").holdDumps = true;
    const action = await begin("db", "south");
    await until(engineOf("main").held, (held) => held === 1);
    answerAs("south", { shop_web: 500 });
    const { docker } = servers.on("south");
    const started: Array<{ copy: boolean; standIn: boolean }> = [];
    const update = docker.updateService.bind(docker);
    vi.spyOn(docker, "updateService").mockImplementation(async (name, spec, ...rest) => {
      if (name === "shop_web" && (spec.Mode?.Replicated?.Replicas ?? 0) > 0) {
        started.push({
          copy: (await docker.inspectService("shop_db")) !== null,
          standIn: await hasStandIn("south", id),
        });
        answerAs("south", { shop_web: started.length === 1 ? 500 : 200 });
      }
      return update(name, spec, ...rest);
    });
    engineOf("main").holdDumps = false;
    engineOf("main").release();

    const { error } = await servers.finished(action);

    expect(error).toContain("500 with db on south.");
    expect(error).toContain("Everything runs again where it was.");
    expect(started).toEqual([
      { copy: true, standIn: false },
      { copy: false, standIn: true },
    ]);
    expect(listOpenMoves(panelDb())).toEqual([]);
    expect(namesOn("south")).toEqual(["web"]);
    expect(await isUp("main", "db")).toBe(true);
    await until(() => isOpen("south", "web"), Boolean);
    expect(isNetworkOn()).toBe(true);
  });

  it("starts the app again only once its database answers, when it goes back", async () => {
    await makeApart();
    engineOf("main").holdDumps = true;
    const action = await begin("db", "south");
    await until(engineOf("main").held, (held) => held === 1);
    // An app like this one gives up when nothing answers under the name of its database.
    carrier.notYet = 3;
    const left: number[] = [];
    const { docker } = servers.on("south");
    const update = docker.updateService.bind(docker);
    vi.spyOn(docker, "updateService").mockImplementation((name, spec, ...rest) => {
      if (name === "shop_web" && (spec.Mode?.Replicated?.Replicas ?? 0) > 0) {
        left.push(carrier.notYet);
      }
      return update(name, spec, ...rest);
    });
    await servers.ask("POST", `/actions/${action}/cancel`);
    engineOf("main").holdDumps = false;
    engineOf("main").release();

    expect((await servers.finished(action)).status).toBe("cancelled");
    expect(left).toEqual([0]);
    expect(await isUp("south", "web")).toBe(true);
    expect(listOpenMoves(panelDb())).toEqual([]);
  });

  it.each([
    { home: "main", app: "south", to: "south" },
    { home: "south", app: "main", to: "main" },
    { home: "south", app: "west", to: "west" },
    { home: "main", app: "west", to: "south" },
    { home: "south", app: "main", to: "west" },
    { home: "south", app: "west", to: "main" },
  ])("has $home let in the app on $app before that one starts, when it comes back from $to", async (way) => {
    const { home, app, to } = way;
    const on = (server: string) => (server === "main" ? undefined : server);
    await makeDatabase("db", on(home));
    await servers.ask("PUT", "/projects/shop/private-network", { enabled: true });
    await makeApp("web", "DATABASE_URL=postgres://app:hunter2@shop_db:5432/app", on(app));
    engineOf(home).holdDumps = true;
    const action = await begin("db", to);
    await until(engineOf(home).held, (held) => held === 1);
    await servers.ask("POST", `/actions/${action}/cancel`);
    engineOf(home).holdDumps = false;
    engineOf(home).release();

    const { status, log } = await servers.finished(action);

    expect(status).toBe("cancelled");
    expect(log).toContain("web: starting again");
    // The first time it is asked for already, rather than once somebody happens to look at the network.
    expect(carrier.unanswered).toBe(0);
    expect(await isUp(app, "web")).toBe(true);
  });
});

describe("a project on three servers", () => {
  const makeSpread = async () => {
    await makeDatabase("db");
    await makeApp("docs", "TITLE=Help");
    await servers.ask("PUT", "/projects/shop/private-network", { enabled: true });
    await makeApp("web", "DATABASE_URL=postgres://app:hunter2@shop_db:5432/app", "west");
  };

  it("has the app of the third one follow", async () => {
    await makeSpread();
    const id = idOf("db");
    expect((await plan("db", "south")).restarts).toEqual([{ service: "web", server: "west" }]);
    engineOf("main").holdDumps = true;
    const action = await begin("db", "south");
    await until(engineOf("main").held, (held) => held === 1);
    const west = listNodeRows(panelDb()).find(({ name }) => name === "west");
    const told = () => buildState(servers.context.deps, west?.id ?? "");
    expect(told()).toMatchObject({ held: ["shop"], closed: ["shop/web"] });
    expect(await hasStandIn("west", id)).toBe(false);
    expect(await isOpen("west", "web")).toBe(false);
    engineOf("main").holdDumps = false;
    engineOf("main").release();

    succeeded(await servers.finished(action));
    expect(told()).toMatchObject({ held: [], closed: [] });
    expect(await isUp("west", "web")).toBe(true);
    expect(await hasStandIn("west", id)).toBe(true);
    expect(await hasStandIn("main", id)).toBe(true);
    await until(() => isOpen("west", "web"), Boolean);
  });

  it("lets what is on the third one be reached before anything stops", async () => {
    await makeDatabase("cache", "west");
    await servers.ask("PUT", "/projects/shop/private-network", { enabled: true });
    await makeApp("web", "CACHE=shop_cache:5432");
    const id = listServiceRecords(servers.on("west").deps.db, "shop")[0]?.id ?? "";

    succeeded(await move("web", "south"));

    expect(await hasStandIn("south", id)).toBe(true);
    expect(namesOn("south")).toEqual(["web"]);
  });

  it("starts the app of a server that went away again as soon as it is back", async () => {
    await makeSpread();
    engineOf("main").holdDumps = true;
    const action = await begin("db", "south");
    await until(engineOf("main").held, (held) => held === 1);
    const comeBack = await lose("west");
    engineOf("main").holdDumps = false;
    engineOf("main").release();

    const { error } = await servers.finished(action);

    expect(error).toBe(
      "west went away meanwhile. What was moving was started again where it was. What was copied of db is kept on south, as something may have been written to it there. Delete it under Monitor, Storage, once nobody needs it. web stays stopped until the server it is on is back.",
    );
    expect(await isUp("main", "db")).toBe(true);
    expect(namesOn("south")).toEqual([]);
    expect(await isUp("west", "web")).toBe(false);
    expect(listOpenMoves(panelDb())).toMatchObject([{ step: "restart", users: [{ name: "web" }] }]);
    // The rest of the project is its owners' again.
    expect((await servers.run("POST", "/projects/shop/services/docs/deploy")).status).toBe("succeeded");

    comeBack();
    await until(
      () => listOpenMoves(panelDb()),
      (open) => open.length === 0,
      10_000,
    );
    expect(await isUp("west", "web")).toBe(true);
    await until(() => isOpen("west", "web"), Boolean);
  });
});

describe("a panel that stops while the app waits", () => {
  it("puts everything back once it runs again", async () => {
    await makeShop();
    engineOf("main").holdDumps = true;
    await begin("db", "south");
    await until(engineOf("main").held, (held) => held === 1);
    answerAs("main", { shop_web: 502 });
    engineOf("main").holdDumps = false;
    engineOf("main").release();
    await until(
      () => listOpenMoves(panelDb()),
      ([open]) => open?.step === "join",
    );
    await until(() => isUp("main", "web"), Boolean);
    await nodesOf(servers.context.deps).shutdown();

    const next = await servers.context.restart();
    await until(
      () => listOpenMoves(next.deps.db),
      ([open]) => open?.step === "discard" && open.users.length === 0,
    );
    expect([await isUp("main", "db"), await isUp("main", "web")]).toEqual([true, true]);
    expect(isNetworked(next.deps.db, "shop")).toBe(false);
    await until(() => isOpen("main", "web"), Boolean);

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
    expect(namesOn("south")).toEqual([]);
  });

  it.each([
    { lost: 1, title: "removes the copies at once when their server comes back during an attempt" },
    { lost: 2, title: "makes only one more attempt for that, then waits" },
  ])("$title", async ({ lost }) => {
    await makeShop();
    engineOf("main").holdDumps = true;
    await begin("db", "south");
    await until(engineOf("main").held, (held) => held === 1);
    answerAs("main", { shop_web: 502 });
    engineOf("main").holdDumps = false;
    engineOf("main").release();
    await until(
      () => listOpenMoves(panelDb()),
      ([open]) => open?.step === "join",
    );
    await until(() => isUp("main", "web"), Boolean);
    await nodesOf(servers.context.deps).shutdown();

    // The link goes just when the copies are to be removed, and is back before the attempt has ended.
    const reach = NodeManager.prototype.reach;
    let letGo = () => {};
    const back = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    let cut = 0;
    const spy = vi.spyOn(NodeManager.prototype, "reach").mockImplementation(function (
      this: NodeManager,
      row,
    ) {
      if (cut === lost || listOpenMoves(panelDb())[0]?.step !== "discard") {
        return reach.call(this, row);
      }
      cut += 1;
      const sync = () => back.then(() => Promise.reject(unreachable(row.name)));
      return { sync } as unknown as ReturnType<typeof reach>;
    });
    onTestFinished(() => spy.mockRestore());
    const next = await servers.context.restart();
    await until(() => cut, Boolean);
    const ssh = new SimulatedSsh(next.deps.tools as FakeTools);
    for (const [address, server] of servers.ssh.servers) {
      ssh.servers.set(address, server);
    }
    const nodes = nodesOf(next.deps);
    nodes.timing = TEST_LINK_TIMING;
    await Promise.all(listNodeRows(next.deps.db).map(({ id }) => nodes.reopen(id)));
    await until(
      () => nodes.connected(),
      ({ length }) => length === 2,
    );
    const first = listOpenMoves(next.deps.db)[0]?.actionId;
    letGo();

    if (lost === 1) {
      await until(
        () => listOpenMoves(next.deps.db),
        ({ length }) => length === 0,
      );
      expect(namesOn("south")).toEqual([]);
      return;
    }
    const again = await until(
      () => listOpenMoves(next.deps.db)[0],
      (left) => left !== undefined && left.actionId !== first && !isUnderWay(next.deps.db, left),
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(listOpenMoves(next.deps.db)).toEqual([again]);
  });
});

describe("a server that nothing is known to call it from", () => {
  it("doesn't stand in the way, and is named when it can't reach what has moved", async () => {
    await makeApp("docs", "TITLE=Help");
    await makeApp("web", "TITLE=Shop");
    await makeApp("jobs", "TITLE=Jobs", "west");
    await servers.ask("PUT", "/projects/shop/private-network", { enabled: true });
    carrier.part("west", "south");

    const action = await move("docs", "south");

    succeeded(action);
    expect(action.log).toContain("south meets this server on the private network");
    expect(action.log).toContain("The rest of shop reaches it at shop_docs:80, but not from west for now");
    expect(action.log).toContain("UDP port 51820 of south, or 51820 of west, has to be open");
    expect(action.log).not.toContain("from each of its servers");
  });
});

describe("two servers that can't meet", () => {
  beforeEach(async () => {
    await makeShop();
    carrier.part("main", "south");
    Object.assign(reachTiming, { meetMs: 40 });
  });

  it("find it out before anything stops", async () => {
    const changed = watch("main");

    const action = await move("db", "south");

    expect(action.status).toBe("failed");
    expect(action.error).toContain("south and this server can't meet on the private network.");
    expect(action.error).toContain("UDP port 51820 of south, or 51820 of main, has to be open");
    expect(action.error).toContain("Nothing was stopped.");
    expect(action.error).not.toContain("without the private network");
    expect(changed).toEqual([]);
    expect(isNetworkOn()).toBe(false);
    expect(namesOn("south")).toEqual([]);
    expect(listOpenMoves(panelDb())).toEqual([]);
  });

  it("say so without waiting when it is the kernel of one that can't", async () => {
    carrier.without.add("south");
    Object.assign(reachTiming, { meetMs: 60_000 });
    const changed = watch("main");
    const started = performance.now();

    const action = await move("db", "south");

    expect(action.error).toContain("The kernel of south has no WireGuard");
    expect(action.error).toContain("Nothing was stopped.");
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(changed).toEqual([]);
    expect(isNetworkOn()).toBe(false);
  });

  it("don't have to for a service that has nothing to do with the others", async () => {
    const action = await move("docs", "south");
    expect(action.error).toContain("It can also be moved without the private network.");

    expect((await plan("docs", "south", "&privateNetwork=false")).privateNetwork).toEqual({
      enabled: false,
      needed: false,
      turnsOn: false,
    });
    succeeded(await move("docs", "south", { privateNetwork: false }));
    expect(isNetworkOn()).toBe(false);
    expect(namesOn("south")).toEqual(["docs"]);
  });

  it("have to for one that has, whatever was asked for", async () => {
    expect(codesOf((await plan("db", "south", "&privateNetwork=false")).blockers)).toEqual([
      "private_network db",
    ]);
    const action = await move("db", "south", { privateNetwork: false });
    expect(action.error).toContain("Nothing was moved. What moves and what stays call each other");
  });
});

describe("asking for a service", () => {
  it("says what is wrong with what was asked", async () => {
    await makeShop();
    const ask = async (method: "GET" | "POST", more: Record<string, string>) => {
      const path = "/projects/shop/move";
      const answer =
        method === "GET"
          ? await servers.send("GET", `${path}?${new URLSearchParams(more)}`)
          : await servers.send("POST", path, more);
      return [answer.status, apiErrorOf(answer).code];
    };
    expect(await ask("GET", { to: "south", service: "nothing" })).toEqual([404, "not_found"]);
    expect(await ask("GET", { to: "main", service: "db" })).toEqual([400, "validation_failed"]);
    expect(await ask("GET", { from: "west", to: "south", service: "db" })).toEqual([
      400,
      "validation_failed",
    ]);
    expect(await ask("POST", { to: "south", service: "db", confirm: "shop" })).toEqual([
      409,
      "confirmation_mismatch",
    ]);
    expect((await plan("db", "south", "&from=main")).from).toBe("main");
  });

  it("goes on with what it knows of a server that can't be asked", async () => {
    await makeShop();
    await servers.ask("PUT", "/projects/shop/private-network", { enabled: true });
    await makeApp("news", "DATABASE_URL=postgres://app:x@shop_db:5432/app", "west");
    await lose("west");
    const told = await plan("db", "south");
    expect(told.restarts).toEqual([{ service: "web", server: "main" }]);
    expect(told.warnings).toContainEqual(
      expect.objectContaining({ code: "not_asked", params: { server: "west" } }),
    );
  });
});

describe("moving an app that takes files from another server", () => {
  it("takes the key along, which that server then opens with its own", async () => {
    const web = "/projects/shop/services/web";
    await makeApp("web", "TITLE=Files");
    await servers.ask("POST", `${web}/storage/mounts`, {
      type: "volume",
      name: "files",
      mountPath: "/files",
    });
    await servers.deploy("web");
    const source = await servers.ask<FileSource>("POST", `${web}/file-sources`, {
      host: "old.example.com",
      user: "deploy",
      sourceFolder: "/srv/files",
      volumeName: "files",
      exclude: ["css"],
    });
    const rowOn = (server: string) => servers.on(server).deps.db.select().from(fileSources).get();
    const keyOn = (server: string): string =>
      servers.on(server).deps.secrets.unseal(rowOn(server)?.sealedPrivateKey ?? "", FILE_SOURCE_KEY_CONTEXT);
    const [sealed, key] = [rowOn("main")?.sealedPrivateKey, keyOn("main")];

    succeeded(await move("web", "south"));

    expect((await servers.ask<FileSourceList>("GET", `${web}/file-sources`)).items).toEqual([source]);
    expect(keyOn("south")).toBe(key);
    expect(rowOn("south")?.sealedPrivateKey).not.toBe(sealed);
    expect(rowOn("main")).toBeUndefined();
  });
});
