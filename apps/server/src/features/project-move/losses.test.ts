import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProjectSummary } from "@opsifier/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { DockerDriverError } from "../../core/docker";
import type { FakeTools } from "../../core/tools";
import { apiErrorOf } from "../../testing/harness";
import { SimulatedSsh, TEST_LINK_TIMING, until } from "../../testing/nodes";
import { nodesOf } from "../nodes/manager";
import { listNodeRows } from "../nodes/repo";
import { listRetainedVolumes } from "../retained-volumes/repo";
import { findService, listServiceRecords } from "../services/repo";
import { TEMPLATE_SECRET_CONTEXT } from "../templates/spec";
import { findLastMove, listOpenMoves } from "./repo";
import { moveTiming } from "./run";
import { useShop } from "./shop-testing";
import type { Servers } from "./testing";

const shop = useShop();
const { panelDb, engineOf, answerAs, swarmOf, isUp, namesOn, idOf, isOpen } = shop;
const { makeDatabase, makeApp, makeShop, referToDatabase, plan, move, begin, lose, succeeded } = shop;
let servers: Servers;

beforeEach(() => {
  ({ servers } = shop);
});

const steps = () =>
  listOpenMoves(panelDb()).map(({ step, users }) => ({ step, users: users.map(({ name }) => name) }));
const isOver = () => until(steps, (open) => open.length === 0, 10_000);
/** The Action that saw the last move to its end, after the one that began it. */
const ending = () => servers.finished(findLastMove(panelDb(), "shop")?.actionId ?? "");
const uploadsOn = (server: string) =>
  join(servers.on(server).dataDir, "projects", "shop", "web", "volumes", "uploads");
const keptOn = (server: string) => listRetainedVolumes(servers.on(server).deps.db).map(({ name }) => name);

async function giveUploads(): Promise<void> {
  const mount = { type: "volume", name: "uploads", mountPath: "/data" };
  await servers.ask("POST", "/projects/shop/services/web/storage/mounts", mount);
}

function upload(server: string, name: string, content: string): void {
  const file = join(uploadsOn(server), name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** Has Docker make the volumes of whatever is created on a server, and keep those in use, as it does for real. */
function makeVolumes(server: string): void {
  const { docker } = servers.on(server);
  const create = docker.createService.bind(docker);
  docker.createService = async (spec, ...rest) => {
    const made = await create(spec, ...rest);
    for (const { Type, Source } of spec.TaskTemplate.ContainerSpec.Mounts ?? []) {
      if (Type === "volume" && Source !== undefined && (await docker.inspectVolume(Source)) === null) {
        await docker.createVolume({ name: Source, labels: {} });
      }
    }
    return made;
  };
  const remove = docker.removeVolume.bind(docker);
  docker.removeVolume = async (name, ...rest) => {
    const users = (await docker.listServices()).filter(({ spec }) =>
      spec.TaskTemplate.ContainerSpec.Mounts?.some(({ Source }) => Source === name),
    );
    if (users.some(({ spec }) => (spec.Mode?.Replicated?.Replicas ?? 0) > 0)) {
      throw new DockerDriverError(`remove ${name}: volume is in use`, 409);
    }
    return remove(name, ...rest);
  };
}

/** Has Docker refuse to change a service of a server for as long as `refuses` says so. */
function refuseChanges(server: string, service: string, refuses: (times: number) => boolean): void {
  const { docker } = servers.on(server);
  const update = docker.updateService.bind(docker);
  let times = 0;
  docker.updateService = async (name, spec, ...rest) => {
    if (name === service && refuses(times)) {
      times += 1;
      throw new DockerDriverError("rpc error: code = Unknown desc = update out of sequence", 500);
    }
    return update(name, spec, ...rest);
  };
}

/** Has a node answer something else than what it would have to one operation of a move. */
function answerInstead(node: string, operation: string, change: (value: never) => unknown): void {
  const { app } = servers.on(node);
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
}

describe("a server that is lost while things leave it", () => {
  const forget = async (node: string) =>
    expect((await servers.send("DELETE", `/nodes/${node}`, { confirm: node })).status).toBe(200);

  it("leaves the other one all that had arrived", async () => {
    await makeShop("south");
    await giveUploads();
    await servers.deploy("web");
    upload("south", "logo.png", "picture");
    makeVolumes("main");
    const { docker } = servers.on("main");
    const create = docker.createService.bind(docker);
    docker.createService = async (spec, ...rest) => {
      if (spec.Name === "shop_web") {
        await lose("south");
        throw new Error("no space left on device");
      }
      return create(spec, ...rest);
    };

    const failed = await servers.move("main");

    expect(failed.error).toContain("south can't be reached: its services are started again there");
    expect(steps()).toEqual([{ step: "copy", users: [] }]);

    await forget("south");
    await isOver();

    // It is the panel's own doing, though it began with what somebody asked for: no rule for programs stops it halfway.
    const { status, title, origin, log } = await ending();
    expect([status, title, origin]).toEqual(["succeeded", "Finish moving shop", "system"]);
    expect(log).toContain(
      "The server they were leaving is not in this panel any more. All of their data had",
    );
    expect(findLastMove(panelDb(), "shop")?.step).toBe("done");
    expect(namesOn("main")).toEqual(["db", "docs", "web"]);
    expect(await isUp("main", "db")).toBe(true);
    expect(await servers.on("main").docker.inspectVolume("shop_db_data")).not.toBeNull();
    expect(readFileSync(join(uploadsOn("main"), "logo.png"), "utf8")).toBe("picture");
    expect(existsSync(join(servers.on("main").dataDir, "moves"))).toBe(false);

    docker.createService = create;
    const started = await servers.run("POST", "/projects/shop/services/web/start");
    expect(started.error).toBeNull();
    const { services, moving } = await servers.ask<ProjectSummary>("GET", "/projects/shop");
    expect(moving).toBeNull();
    expect(services.map(({ name, status }) => `${name} ${status}`)).toEqual([
      "db running",
      "docs running",
      "web running",
    ]);
  });

  it("leaves it an export that was not loaded to its end, and says where", async () => {
    await makeShop("south");
    engineOf("main").options.importExit = 1;
    engineOf("main").beforeImport = () => {
      void lose("south");
    };
    await servers.move("main");
    await until(steps, ([open]) => open?.step === "copy");

    await forget("south");
    await isOver();

    const { log } = await ending();
    expect(log).toContain("Not everything had arrived. What had is kept on the other one: db, docs, web.");
    const path = /db: its export was not loaded to its end. It is kept on this server: (\S+)/.exec(log)?.[1];
    expect(readFileSync(path ?? "", "utf8")).toContain("-- from south");
    expect(await servers.on("main").docker.listServices()).toEqual([]);
  });

  it("lets the apps of the others go on with what is on the other one", async () => {
    await makeDatabase("db", "south");
    await servers.ask("PUT", "/projects/shop/private-network", { enabled: true });
    await makeApp("web", "DATABASE_URL=postgres://app:hunter2@shop_db:5432/app");
    const id = listServiceRecords(servers.on("south").deps.db, "shop")[0]?.id ?? "";
    Object.assign(moveTiming, { answerLimitMs: 5000 });
    engineOf("south").holdDumps = true;
    const action = await begin("db", "west");
    await until(engineOf("south").held, (held) => held === 1);
    answerAs("main", { shop_web: 502 });
    engineOf("south").holdDumps = false;
    engineOf("south").release();
    await until(steps, ([open]) => open?.step === "join");
    await lose("south");
    await servers.send("POST", `/actions/${action}/cancel`);
    await servers.finished(action);
    expect(steps()).toEqual([{ step: "copy", users: ["web"] }]);

    answerAs("main", { shop_web: 200 });
    await forget("south");
    await isOver();

    expect(await isUp("west", "db")).toBe(true);
    expect(await isUp("main", "web")).toBe(true);
    expect(await isOpen("main", "web")).toBe(true);
    expect(await shop.hasStandIn("main", id)).toBe(true);
    const { services } = await servers.ask<ProjectSummary>("GET", "/projects/shop");
    expect(services.map(({ name, node }) => `${name} ${node ?? "main"}`)).toEqual(["db west", "web main"]);
  });

  it("says that nothing could be put back when both are gone", async () => {
    await makeDatabase("db", "south");
    engineOf("south").holdDumps = true;
    const action = await begin("db", "west");
    await until(engineOf("south").held, (held) => held === 1);
    await lose("south");
    await lose("west");
    engineOf("south").holdDumps = false;
    engineOf("south").release();
    await servers.finished(action);

    await forget("west");
    await forget("south");
    await isOver();

    const { log } = await ending();
    expect(log).toContain("The server they were leaving is not in this panel any more.");
    expect(log).not.toContain("started again");
  });
});

describe("what a node hands over", () => {
  const like = (more: Record<string, unknown>) => (value: { services: Array<Record<string, unknown>> }) => ({
    ...value,
    services: [...value.services, { ...value.services[0], ...more }],
  });

  it.each(["docs", "planted"])("is nothing but what it was asked for, and not %s", async (name) => {
    await makeApp("docs", "SECRET=only-for-docs");
    await makeApp("web", "TITLE=Shop", "south");
    const before = await servers.on("main").docker.listServices();
    answerInstead("south", "pack", like({ name, id: name === "docs" ? idOf("docs") : "planted-id" }));

    const action = await servers.move("main", { from: "south" });

    expect(action.error).toBe("south did not hand over what it was asked for. Nothing was stopped.");
    expect(await servers.on("main").docker.listServices()).toEqual(before);
    expect(namesOn("main")).toEqual(["docs"]);
    expect(await isUp("south", "web")).toBe(true);
  });

  it("is each of them once", async () => {
    await makeApp("web", "TITLE=Shop", "south");
    answerInstead("south", "pack", like({}));
    expect((await servers.move("main")).error).toContain("did not hand over what it was asked for.");
  });
});

describe("a Docker that refuses to put something back", () => {
  const networksOf = async (name: string) => (await swarmOf("main", name))?.spec.TaskTemplate.Networks;
  const isBack = (spec: { TaskTemplate: { Networks?: unknown[] } }) =>
    (spec.TaskTemplate.Networks ?? []).length > 0;

  it("is asked again", async () => {
    await makeShop();
    const usual = await networksOf("db");
    engineOf("south").options.importExit = 1;
    let imported = false;
    engineOf("south").beforeImport = () => {
      imported = true;
    };
    refuseChanges("main", "shop_db", (times) => imported && times < 2);

    const { error } = await move("db", "south");

    expect(error).toContain("Everything runs again where it was.");
    expect([await isUp("main", "db"), await isUp("main", "web")]).toEqual([true, true]);
    expect(await networksOf("db")).toEqual(usual);
    expect(steps()).toEqual([]);
  });

  it("is not taken for the end of it", async () => {
    await makeShop();
    const usual = await networksOf("db");
    engineOf("south").options.importExit = 1;
    let imported = false;
    let refuses = true;
    engineOf("south").beforeImport = () => {
      imported = true;
    };
    refuseChanges("main", "shop_db", () => imported && refuses);

    const { error } = await move("db", "south");

    expect(error).toContain("Not everything could be started again. db: rpc error");
    expect(error).toContain("It is tried again in a moment.");
    expect(error).not.toContain("runs again");
    expect(steps()).toEqual([{ step: "copy", users: ["web"] }]);
    // Whoever looks at the project sees that it is not its usual self.
    expect((await servers.ask<ProjectSummary>("GET", "/projects/shop")).moving).not.toBeNull();

    refuses = false;
    servers.ssh.cut("203.0.113.7");
    await isOver();
    expect([await isUp("main", "db"), await isUp("main", "web")]).toEqual([true, true]);
    expect(await networksOf("db")).toEqual(usual);
    expect(namesOn("south")).toEqual([]);
  });

  it("doesn't leave an app stopped that nobody looks at", async () => {
    await makeShop();
    engineOf("south").options.importExit = 1;
    let refuses = true;
    const { docker } = servers.on("main");
    const update = docker.updateService.bind(docker);
    docker.updateService = async (name, spec, ...rest) => {
      if (name === "shop_web" && (spec.Mode?.Replicated?.Replicas ?? 0) > 0 && refuses) {
        throw new DockerDriverError("The Docker daemon did not answer within 30 s");
      }
      return update(name, spec, ...rest);
    };

    const { error } = await move("db", "south");

    expect(error).toContain("web: The Docker daemon did not answer within 30 s");
    expect(error).toContain("web stays stopped until");
    expect(await isUp("main", "db")).toBe(true);
    expect(steps()).toEqual([{ step: "restart", users: ["web"] }]);

    refuses = false;
    servers.ssh.cut("203.0.113.7");
    await isOver();
    expect(await isUp("main", "web")).toBe(true);
    expect(await isOpen("main", "web")).toBe(true);
    expect(isBack((await swarmOf("main", "db"))?.spec ?? { TaskTemplate: {} })).toBe(true);
  });
});

describe("something written to a copy before the move went back", () => {
  it("is kept next to what the next attempt brings", async () => {
    await makeShop();
    await giveUploads();
    await servers.deploy("web");
    upload("main", "logo.png", "picture");
    makeVolumes("south");
    Object.assign(moveTiming, { answerLimitMs: 100 });
    answerAs("south", { shop_web: 502 });
    const { docker } = servers.on("south");
    const create = docker.createService.bind(docker);
    docker.createService = async (spec, ...rest) => {
      const made = await create(spec, ...rest);
      if (spec.Name === "shop_web") {
        upload("south", "order.pdf", "the only one");
      }
      return made;
    };

    const failed = await servers.move("south");

    expect(failed.error).toContain("What was copied of db, web is kept on south, as something may have been");
    expect(namesOn("south")).toEqual([]);
    const kept = keptOn("south");
    expect(kept).toEqual(["shop_db_data", expect.stringMatching(/^shop_web_uploads-copy-\d{8}-\d{6}$/)]);
    const copy = join(dirname(uploadsOn("south")), (kept[1] ?? "").replace("shop_web_", ""));
    expect(readFileSync(join(copy, "order.pdf"), "utf8")).toBe("the only one");
    const { volumes } = await servers.ask<{ volumes: Array<{ name: string }> }>(
      "GET",
      "/nodes/south/retained-volumes",
    );
    expect(volumes.map(({ name }) => name)).toEqual(kept);

    docker.createService = create;
    answerAs("south", { shop_web: 200 });
    const again = await servers.move("south");
    expect(again.error).toBeNull();
    expect(readFileSync(join(uploadsOn("south"), "logo.png"), "utf8")).toBe("picture");
    expect(existsSync(join(uploadsOn("south"), "order.pdf"))).toBe(false);
    expect(readFileSync(join(copy, "order.pdf"), "utf8")).toBe("the only one");
    expect(findService(servers.on("south").deps.db, "shop", "db")?.spec.database?.volume).not.toBe(
      "shop_db_data",
    );
  });
});

describe("a volume that nothing is copied into", () => {
  it("is not taken over from what the other server keeps", async () => {
    await makeApp("web", "TITLE=Shop");
    // It is in its settings, and not deployed: there is no folder yet.
    await giveUploads();
    upload("south", "old.png", "the only one");

    expect((await plan("web", "south")).blockers).toMatchObject([
      { code: "volume_kept", service: "web", params: { volume: "uploads" } },
    ]);
    const { error } = await move("web", "south");

    expect(error).toContain("The other server still keeps a volume uploads of an earlier web.");
    expect(readFileSync(join(uploadsOn("south"), "old.png"), "utf8")).toBe("the only one");
  });
});

describe("what works with a database that moves", () => {
  it("is stopped even when it doesn't run as it should, and can't make the move fail", async () => {
    await makeShop();
    await makeApp("worker", "DB_DSN=pgsql:host=shop_db;dbname=app");
    const { docker } = servers.on("main");
    const list = docker.listTasks.bind(docker);
    docker.listTasks = async (...args) =>
      (await list(...args)).map((task) =>
        task.serviceName === "shop_worker" ? { ...task, state: "failed" as const, error: "exit 1" } : task,
      );
    engineOf("main").holdDumps = true;
    expect((await plan("db", "south")).restarts).toEqual([
      { service: "web", server: "main" },
      { service: "worker", server: "main" },
    ]);

    const id = await begin("db", "south");
    await until(engineOf("main").held, (held) => held === 1);
    expect([await isUp("main", "web"), await isUp("main", "worker")]).toEqual([false, false]);
    engineOf("main").holdDumps = false;
    engineOf("main").release();

    const action = await servers.finished(id);
    succeeded(action);
    expect(action.log).toContain("worker did not run as it should before either");
    expect([await isUp("main", "web"), await isUp("main", "worker")]).toEqual([true, true]);
  });

  it("keeps the server it is on from being removed meanwhile", async () => {
    await makeDatabase("db");
    await servers.ask("PUT", "/projects/shop/private-network", { enabled: true });
    await makeApp("web", "DATABASE_URL=postgres://app:hunter2@shop_db:5432/app", "west");
    engineOf("main").holdDumps = true;
    const id = await begin("db", "south");
    await until(engineOf("main").held, (held) => held === 1);

    const removal = await servers.send("DELETE", "/nodes/west", { confirm: "west" });

    expect([removal.status, apiErrorOf(removal).code]).toEqual([409, "node_moving"]);
    engineOf("main").holdDumps = false;
    engineOf("main").release();
    succeeded(await servers.finished(id));
    expect(await isUp("west", "web")).toBe(true);
  });

  it.each([
    ["DB_PASSWORD=$(db.main.password)", ["password", "passwordEncoded", "url"]],
    ["ROOT=$(db.main.rootPassword)", ["password", "passwordEncoded", "rootPassword", "url"]],
  ])("takes no more of its passwords along than it uses: %s", async (env, expected) => {
    await makeDatabase("db", undefined, "mariadb");
    await makeApp("web", "TITLE=Shop");
    await referToDatabase(env);

    succeeded(await move("web", "south"));

    const { db, secrets } = servers.on("south").deps;
    const noted = findService(db, "shop", "web")?.spec.references.databases.main?.sealedValues ?? "";
    expect(Object.keys(JSON.parse(secrets.unseal(noted, TEMPLATE_SECRET_CONTEXT))).sort()).toEqual(expected);
  });
});

describe("a panel that dies while it loads an export", () => {
  it("removes the server it loaded it with, and the volume that one held", async () => {
    await makeDatabase("db", "south");
    await servers.ask("PUT", "/projects/shop/private-network", { enabled: true });
    await makeApp("web", "DATABASE_URL=postgres://app:hunter2@shop_db:5432/app");
    makeVolumes("main");
    const { docker } = servers.on("main");
    const present = async () => (await docker.listServices()).map(({ name }) => name).sort();
    engineOf("main").holdImports = true;
    await begin("db", "main");
    await until(engineOf("main").held, (held) => held === 1);
    expect(await present()).toEqual([expect.stringMatching(/^opsifier-restore-/), "shop_web"]);
    await nodesOf(servers.context.deps).shutdown();

    const next = await servers.context.restart();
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
      10_000,
    );

    expect(await present()).toEqual(["shop_web"]);
    expect((await docker.listVolumes()).map(({ name }) => name)).toEqual([]);
    expect(listRetainedVolumes(next.deps.db)).toEqual([]);
    expect([await isUp("south", "db"), await isUp("main", "web")]).toEqual([true, true]);
  });
});
