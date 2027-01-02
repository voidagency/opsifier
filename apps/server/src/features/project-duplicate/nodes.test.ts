import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type ActionEntry,
  type CreatedApiKey,
  duplicateActionType,
  type ProjectSummary,
} from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { actions } from "../../core/db/schema";
import { apiErrorOf, call, TEST_EMAIL } from "../../testing/harness";
import { impersonate, until } from "../../testing/nodes";
import { findNodeService, namesOnNodes } from "../nodes/directory";
import { nodesOf } from "../nodes/manager";
import { findNodeByName, updateNodeRow } from "../nodes/repo";
import { isNetworked } from "../private-network/repo";
import { noteCapacityReading } from "../project-expiry/capacity";
import { insertMove, updateMove } from "../project-move/repo";
import { useShop } from "../project-move/shop-testing";
import type { FinishedAction } from "../project-move/testing";
import { findProject, insertProject } from "../projects/repo";
import { listDomainRows } from "../service-tabs/domains/service";
import { findService, insertService, listServiceRecords, saveServiceSpec } from "../services/repo";
import { appServiceSpec } from "../services/spec";
import * as copying from "./copy";
import { operationPath } from "./link";
import { writePart } from "./part";
import { copyTiming, duplicateProject } from "./service";

const shop = useShop();
const timing = { ...copyTiming };

afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(copyTiming, timing);
});

const HOUR = 60 * 60_000;

const ask = (body: Record<string, unknown>) =>
  shop.servers.send<ActionEntry>("POST", "/projects/shop/duplicate", body);

async function duplicated(body: Record<string, unknown>): Promise<FinishedAction> {
  const accepted = await ask(body);
  if (accepted.status !== 202) {
    throw new Error(`Duplicate answered ${accepted.status}: ${JSON.stringify(accepted.body)}`);
  }
  return shop.servers.finished(accepted.body.id);
}

const dbOf = (server: string) => shop.servers.on(server).deps.db;
const copiesOn = (server: string) =>
  listServiceRecords(dbOf(server), "stage")
    .map(({ name }) => name)
    .sort();
const runs = async (server: string, name: string) =>
  ((await shop.servers.on(server).docker.inspectService(name))?.spec.Mode?.Replicated?.Replicas ?? 0) > 0;
const volumeOn = (server: string, ...path: string[]) =>
  join(shop.servers.on(server).dataDir, "projects", ...path);
/** Where each service of the copy is, as the panel says. */
const placed = async (): Promise<Record<string, string>> => {
  const { services } = await shop.servers.ask<ProjectSummary>("GET", "/projects/stage");
  return Object.fromEntries(services.map(({ name, node }) => [name, node ?? "main"]));
};
/** What was loaded into the databases of a server. Probes of its ports read nothing. */
const loadedOn = (server: string): string =>
  shop
    .engineOf(server)
    .imports.map(({ stdin }) => stdin.toString("utf8"))
    .join("");

const full = (server: string, diskPercent: number) => {
  const { deps } = shop.servers.on(server);
  noteCapacityReading(deps, { at: deps.now(), memoryPercent: 40, cpuPercent: 5, diskPercent });
};
/** Has a node answer one of the copy's questions this way, instead of doing what it is asked. */
function answering(server: "south" | "west", operation: string, answer: () => Response): void {
  const engine = shop.servers.engines.get(server);
  if (engine === undefined) {
    throw new Error(`No ${server}`);
  }
  impersonate(engine, (path) => (path === operationPath(operation) ? answer() : undefined));
}
const outOfRoom = () =>
  Response.json({ error: { code: "disk_full", message: "No space left." } }, { status: 500 });
/** A node's answer to work it is given, as it comes. */
const streaming = (start: (out: ReadableStreamDefaultController<Uint8Array>) => void | Promise<void>) =>
  new Response(new ReadableStream({ start }), { headers: { "content-type": "application/x-ndjson" } });
const line = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value)}\n`);

/** Whether the copy can be deleted as it is, which one that seems to hold services can't. */
async function expectEmpty(): Promise<void> {
  expect([...namesOnNodes(shop.panelDb(), "stage")]).toEqual([]);
  const deleted = await shop.servers.run("DELETE", "/projects/stage", { confirm: "stage" });
  expect(deleted.status).toBe("succeeded");
}

const inFromNow = (ms: number) => new Date(shop.servers.context.deps.now() + ms).toISOString();

describe("copying a project that runs on a node", () => {
  it("makes the copy on that node, with its files, its data and what ran", async () => {
    const { servers } = shop;
    await shop.makeShop("south");
    await servers.ask("PUT", "/projects/shop/env", { env: "SHARED=1" });
    await servers.ask("POST", "/projects/shop/services/web/storage/mounts", {
      type: "volume",
      name: "uploads",
      mountPath: "/data",
    });
    await servers.deploy("web");
    await servers.ask("POST", "/projects/shop/services/docs/stop");
    const picture = volumeOn("south", "shop", "web", "volumes", "uploads", "images", "logo.png");
    mkdirSync(dirname(picture), { recursive: true });
    writeFileSync(picture, "picture");

    const action = await duplicated({ name: "stage" });

    expect(action.error).toBeNull();
    expect(action.status).toBe("succeeded");
    expect(action.log).toContain("Copying shop into stage, on south");
    expect(action.log).not.toContain("is not copied");
    expect(action.log).toContain("docs was not running in shop");
    // All of it is there, and nothing anywhere else.
    expect(copiesOn("south")).toEqual(["db", "docs", "web"]);
    expect(copiesOn("main")).toEqual([]);
    expect(copiesOn("west")).toEqual([]);
    expect(findProject(dbOf("west"), "stage")).toBeUndefined();
    expect(await placed()).toEqual({ db: "south", docs: "south", web: "south" });
    expect(await runs("south", "stage_db")).toBe(true);
    expect(await runs("south", "stage_web")).toBe(true);
    expect(await runs("south", "stage_docs")).toBe(false);
    // Its files and its database came along, and the original was only read.
    expect(
      readFileSync(volumeOn("south", "stage", "web", "volumes", "uploads", "images", "logo.png"), "utf8"),
    ).toBe("picture");
    expect(loadedOn("south")).toContain("from south");
    expect(loadedOn("main")).toBe("");
    expect(await runs("south", "shop_web")).toBe(true);
    // Its settings never left the node, so they open there as they are.
    const source = findService(dbOf("south"), "shop", "web")?.spec;
    const copy = findService(dbOf("south"), "stage", "web")?.spec;
    expect(copy?.sealedEnv).toBe(source?.sealedEnv);
    expect(copy?.copyOf).toEqual([{ project: "shop", service: "web" }]);
    expect(listDomainRows(dbOf("south"), { projectName: "stage", serviceName: "web" })).toHaveLength(1);
    const shared = await servers.ask<{ env: string }>("POST", "/projects/stage/env/reveal");
    expect(shared.env).toContain("SHARED=1");
  });

  it("says on every server that a program asked for it, and with which key", async () => {
    const { servers } = shop;
    await shop.makeShop("south");
    await shop.makeApp("front", "TITLE=Shop");
    await servers.ask("PUT", "/projects/shop/private-network", { enabled: true });
    const { token } = await servers.ask<CreatedApiKey>("POST", "/me/api-keys", {
      name: "ci",
      level: "write",
    });

    const accepted = await call<ActionEntry>(servers.context.app, "/api/v1/projects/shop/duplicate", {
      headers: { authorization: `Bearer ${token}` },
      body: { name: "stage" },
    });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
    expect((await servers.finished(accepted.body.id)).status).toBe("succeeded");

    for (const server of ["main", "south"]) {
      const made = dbOf(server).select().from(actions).where(eq(actions.projectName, "stage")).all();
      expect(made.map(({ type }) => type)).toContain("service.deploy");
      const asked = made.map(({ origin, originDetail, actorEmail }) => [origin, originDetail, actorEmail]);
      expect(new Set(asked.map(String)), server).toEqual(new Set([`api_key,ci,${TEST_EMAIL}`]));
    }
  });

  it("copies the settings alone, and starts nothing, when asked", async () => {
    await shop.makeShop("south");
    await shop.servers.ask("POST", "/projects/shop/services/db/stop");

    const action = await duplicated({ name: "stage", data: "none", deploy: false });

    expect(action.status).toBe("succeeded");
    expect(action.log).toContain("Configuration only");
    expect(copiesOn("south")).toEqual(["db", "docs", "web"]);
    expect(loadedOn("south")).toBe("");
    expect(await shop.servers.on("south").docker.inspectService("stage_web")).toBeNull();
  });

  /** A database on one server, and the site that calls it on another. */
  async function spreadOut(): Promise<void> {
    await shop.makeDatabase("db", "west");
    await shop.makeApp("web", "DATABASE_URL=postgres://app:hunter2@shop_db:5432/app");
    await shop.makeApp("docs", "TITLE=Help", "south");
    await shop.servers.ask("PUT", "/projects/shop/private-network", { enabled: true });
  }

  it("has each server make its own part of a project spread over several, databases first", async () => {
    await spreadOut();
    shop.carrier.notYet = 3;

    const action = await duplicated({ name: "stage" });

    expect(action.error).toBeNull();
    expect(copiesOn("main")).toEqual(["web"]);
    expect(copiesOn("south")).toEqual(["docs"]);
    expect(copiesOn("west")).toEqual(["db"]);
    expect(await placed()).toEqual({ db: "west", docs: "south", web: "main" });
    expect(loadedOn("west")).toContain("from west");
    const deployed = [...(action.log ?? "").matchAll(/Deploying (\w+)/g)].map(([, name]) => name);
    expect(deployed[0]).toBe("db");
    expect(deployed.sort()).toEqual(["db", "docs", "web"]);
    // They called each other from one server to another, and their copies do too, before any of them starts.
    expect(isNetworked(shop.panelDb(), "stage")).toBe(true);
    const id = findNodeService(shop.panelDb(), "stage", "db")?.serviceId ?? "";
    expect(await shop.hasStandIn("main", id)).toBe(true);
    expect(await shop.hasStandIn("south", id)).toBe(true);
    expect(shop.carrier.unanswered).toBeGreaterThanOrEqual(3);
    expect(action.log).not.toContain("nothing answers under the name");
    expect(action.log).not.toContain("private network is not in place");
  });

  it("goes on, and says so, when two of its servers do not reach each other", async () => {
    await spreadOut();
    shop.carrier.part("main", "west");

    const action = await duplicated({ name: "stage" });

    expect(action.error).toBeNull();
    expect(action.log).toMatch(/From [^,]+, nothing answers under the name of db yet/);
    expect(action.log).not.toContain("From south");
    expect(await runs("main", "stage_web")).toBe(true);
  });

  it("has a database that is down there run for as long as it is read", async () => {
    await shop.makeShop("south");
    await shop.servers.run("POST", "/projects/shop/services/db/stop");

    const action = await duplicated({ name: "stage" });

    expect(action.error).toBeNull();
    expect(action.log).toContain("db: is not running in shop. It is started there");
    expect(loadedOn("south")).not.toBe("");
    expect(await runs("south", "shop_db")).toBe(false);
    expect(await runs("south", "stage_db")).toBe(false);
    expect(await runs("south", "stage_web")).toBe(true);
  });

  it("says that the copy is not complete when the node goes away while it is made", async () => {
    await shop.makeShop("south");
    answering("south", "carry", () =>
      Response.json(
        { error: { code: "x", message: "The server stopped, or was started again." } },
        { status: 500 },
      ),
    );

    const action = await duplicated({ name: "stage" });

    expect(action.status).toBe("failed");
    expect(action.error).toBe(
      "db: The server stopped, or was started again. stage is not complete, and nothing in it was started. Delete it, then make the copy again.",
    );
  });

  it("refuses what stands in the way there before anything is made", async () => {
    const { servers } = shop;
    await shop.makeShop("south");
    const nothingMade = () => {
      expect(findProject(shop.panelDb(), "stage")).toBeUndefined();
      expect(findNodeService(shop.panelDb(), "stage", "web")).toBeUndefined();
    };

    // What was left of a project on the node, that its panel knows nothing of.
    insertProject(dbOf("south"), "stage", new Date());
    insertService(dbOf("south"), "stage", "old", "app", appServiceSpec.parse({}), new Date());
    expect(apiErrorOf(await ask({ name: "stage", data: "none" }))).toMatchObject({
      code: "node_project_exists",
      params: { node: "south" },
    });
    nothingMade();

    const south = findNodeByName(shop.panelDb(), "south");
    updateNodeRow(shop.panelDb(), south?.id ?? "", { closed: true });
    expect(apiErrorOf(await ask({ name: "copy", data: "none" })).code).toBe("server_closed");
    updateNodeRow(shop.panelDb(), south?.id ?? "", { closed: false });

    await shop.lose("south");
    const away = await ask({ name: "copy", data: "none" });
    expect(apiErrorOf(away)).toMatchObject({ code: "node_unreachable", params: { node: "south" } });
    expect(findProject(shop.panelDb(), "copy")).toBeUndefined();
  });

  it("leaves no name taken when the node could not make its services", async () => {
    await shop.makeShop("south");
    const south = shop.servers.engines.get("south");
    if (south === undefined) {
      throw new Error("No south");
    }
    let broken = true;
    impersonate(south, (path) =>
      broken && path === operationPath("write")
        ? Response.json({ error: { code: "disk_full", message: "No space left." } }, { status: 500 })
        : undefined,
    );

    const action = await duplicated({ name: "stage" });

    expect(action.status).toBe("failed");
    expect(action.error).toContain("could not be made on south (No space left.)");
    expect(copiesOn("south")).toEqual([]);
    expect(findNodeService(shop.panelDb(), "stage", "web")).toBeUndefined();
    expect(loadedOn("south")).toBe("");
    // What is left is an empty project, for somebody to delete.
    expect((await shop.servers.run("DELETE", "/projects/stage", { confirm: "stage" })).status).toBe(
      "succeeded",
    );
    // Its name is free again at once, on the node as well.
    broken = false;
    expect((await duplicated({ name: "stage" })).error).toBeNull();
    expect(copiesOn("south")).toEqual(["db", "docs", "web"]);
  });

  it("gives back the names of the servers it never got to, when one before them fails", async () => {
    await shop.makeApp("docs", "TITLE=Help", "south");
    await shop.makeApp("web", "TITLE=Shop", "west");
    answering("south", "write", outOfRoom);

    const action = await duplicated({ name: "stage" });

    expect(action.error).toContain("could not be made on south");
    expect(copiesOn("west")).toEqual([]);
    await expectEmpty();
  });

  it("gives them back when it is cancelled before it begins", async () => {
    await shop.makeApp("docs", "TITLE=Help", "south");
    const { actions } = shop.servers.context.deps;
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    // As many as are at work at once, so that the copy waits for its turn.
    for (let index = 0; index < 8; index += 1) {
      actions.enqueue({ type: "test.wait", title: `Wait ${index}`, run: () => gate });
    }
    const { body: waiting } = await ask({ name: "stage" });
    expect(waiting.status).toBe("queued");
    expect([...namesOnNodes(shop.panelDb(), "stage")]).toEqual(["docs"]);

    await shop.servers.send("POST", `/actions/${waiting.id}/cancel`);
    open();

    expect((await shop.servers.finished(waiting.id)).status).toBe("cancelled");
    await expectEmpty();
  });

  it("goes to the end of what a node is making when it is cancelled, and knows of it", async () => {
    await shop.makeApp("docs", "TITLE=Help", "south");
    const south = shop.servers.on("south").deps;
    let writing = false;
    let goOn = () => {};
    const gate = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    answering("south", "write", () =>
      streaming(async (out) => {
        writing = true;
        out.enqueue(line({ t: "beat" }));
        await gate;
        await writePart(south, {
          project: "shop",
          copy: "stage",
          services: ["docs"],
          unattended: false,
          mailboxes: [],
          sandbox: null,
        });
        out.enqueue(line({ t: "done", value: {} }));
        out.close();
      }),
    );
    const { body: started } = await ask({ name: "stage" });
    await until(
      () => writing,
      (at) => at,
    );

    await shop.servers.send("POST", `/actions/${started.id}/cancel`);
    await sleep(150);
    // What will be there can't be told yet, so its name is nobody else's.
    expect([...namesOnNodes(shop.panelDb(), "stage")]).toEqual(["docs"]);
    goOn();

    expect((await shop.servers.finished(started.id)).status).toBe("cancelled");
    expect(findNodeService(shop.panelDb(), "stage", "docs")?.serviceId).toBe(
      findService(south.db, "stage", "docs")?.id,
    );
    expect(await placed()).toEqual({ docs: "south" });
  });

  it("knows what a node made when its answer was lost", async () => {
    await shop.makeApp("docs", "TITLE=Help", "south");
    const south = shop.servers.on("south").deps;
    answering("south", "write", () =>
      streaming(async (out) => {
        await writePart(south, {
          project: "shop",
          copy: "stage",
          services: ["docs"],
          unattended: false,
          mailboxes: [],
          sandbox: null,
        });
        out.close();
      }),
    );

    const action = await duplicated({ name: "stage" });

    expect(action.status).toBe("failed");
    expect(copiesOn("south")).toEqual(["docs"]);
    // It is shown where it is, for somebody to delete, and not left there with nobody to know.
    expect(await placed()).toEqual({ docs: "south" });
  });

  it.each([false, true])(
    "knows as soon as the node says, when its list did not come either: made, %s",
    async (isMade) => {
      await shop.makeApp("docs", "TITLE=Help", "south");
      const engine = shop.servers.engines.get("south");
      const node = findNodeByName(shop.panelDb(), "south");
      if (engine === undefined || node === undefined) {
        throw new Error("No south");
      }
      let hangs = false;
      const failing = () =>
        Response.json({ error: { code: "internal", message: "Docker does not answer." } }, { status: 500 });
      impersonate(engine, (path) => {
        if (path === operationPath("write")) {
          hangs = true;
          return failing();
        }
        return hangs && path.endsWith("/link/services") ? failing() : undefined;
      });

      expect((await duplicated({ name: "stage" })).status).toBe("failed");

      // Its link never went, and nobody can say yet whether it is there.
      expect([...namesOnNodes(shop.panelDb(), "stage")]).toEqual(["docs"]);
      hangs = false;
      if (isMade) {
        const asked = {
          project: "shop",
          copy: "stage",
          services: ["docs"],
          unattended: false,
          mailboxes: [],
          sandbox: null,
        };
        await writePart(shop.servers.on("south").deps, asked);
      }
      shop.servers.context.advance(10 * 60_000);
      await nodesOf(shop.servers.context.deps).find(node.id)?.refresh();
      if (isMade) {
        expect(await placed()).toEqual({ docs: "south" });
      } else {
        await expectEmpty();
      }
    },
  );

  it("makes nothing when its work could not begin", async () => {
    await shop.makeApp("docs", "TITLE=Help", "south");
    await shop.makeApp("web", "TITLE=Shop");
    const { actions } = shop.servers.context.deps;
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const update = actions.enqueue({ type: "panel.update", title: "Update the panel", run: () => gate });

    const refused = await ask({ name: "stage" });

    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("panel_updating");
    expect(findProject(shop.panelDb(), "stage")).toBeUndefined();
    expect(await shop.servers.on("main").docker.inspectNetwork("opsifier-stage")).toBeNull();
    expect([...namesOnNodes(shop.panelDb(), "stage")]).toEqual([]);
    open();
    await shop.servers.finished(update.id);
    expect((await duplicated({ name: "stage" })).error).toBeNull();
  });

  it("waits until a move is over to its very end, with what moved in one place", async () => {
    await shop.makeApp("web", "TITLE=Shop", "west");
    const db = shop.panelDb();
    const now = new Date();
    const move = insertMove(db, {
      id: "move",
      projectName: "shop",
      toNode: findNodeByName(db, "west")?.id,
      step: "clear",
      services: [],
      users: [],
      createdAt: now,
      updatedAt: now,
    } as unknown as Parameters<typeof insertMove>[1]);

    const refused = await ask({ name: "stage" });

    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused)).toMatchObject({ code: "project_moving", params: { project: "shop" } });
    expect(findProject(db, "stage")).toBeUndefined();
    updateMove(db, move.id, { finishedAt: now }, now);
    expect((await duplicated({ name: "stage" })).error).toBeNull();
  });

  it("gives up on a server that never comes to an answer", async () => {
    await shop.makeApp("docs", "TITLE=Help", "south");
    copyTiming.planMs = 200;
    let letGo = false;
    answering("south", "plan", () => {
      let beats: NodeJS.Timeout | undefined;
      return new Response(
        new ReadableStream({
          start: (out) => {
            out.enqueue(line({ t: "beat" }));
            beats = setInterval(() => out.enqueue(line({ t: "beat" })), 20);
          },
          cancel: () => {
            letGo = true;
            clearInterval(beats);
          },
        }),
        { headers: { "content-type": "application/x-ndjson" } },
      );
    });

    const refused = await ask({ name: "stage" });

    expect(refused.status).toBe(503);
    expect(apiErrorOf(refused)).toMatchObject({ code: "node_unreachable", params: { node: "south" } });
    expect(findProject(shop.panelDb(), "stage")).toBeUndefined();
    await until(
      () => letGo,
      (gone) => gone,
    );
  });

  /** Opens the database of a server to whoever knows its address, as one had to before there was a network. */
  function publish(server: string, port: number): void {
    const { db } = shop.servers.on(server).deps;
    const record = findService(db, "shop", "db");
    if (record?.spec.database == null) {
      throw new Error("No database");
    }
    const database = { ...record.spec.database, exposedPort: port };
    saveServiceSpec(db, "shop", "db", { ...record.spec, database }, new Date());
  }

  it("does not start what may call the source's database from another server", async () => {
    await shop.makeDatabase("db", "west");
    publish("west", 5433);
    // One is given its address, and another could have it in a file of its own.
    await shop.makeApp("web", "DATABASE_URL=postgres://app:hunter2@203.0.113.8:5433/app");
    await shop.makeApp("docs", "TITLE=Help", "south");
    // Next to the database, what calls it by its name finds the copy's.
    await shop.makeApp("admin", "DATABASE_URL=postgres://app:hunter2@shop_db:5432/app", "west");

    const action = await duplicated({ name: "stage" });

    expect(action.status).toBe("succeeded");
    expect(loadedOn("west")).toContain("from west");
    expect(await runs("west", "stage_db")).toBe(true);
    expect(await runs("west", "stage_admin")).toBe(true);
    expect(await shop.servers.on("main").docker.inspectService("stage_web")).toBeNull();
    expect(await shop.servers.on("south").docker.inspectService("stage_docs")).toBeNull();
    expect(action.log).toContain("web: DATABASE_URL gives the address of a database");
    expect(action.log).toContain("docs: without a private network, it may call db on west by a port");
    expect(action.log).toContain("web is not started: it would work in the data of shop");
    expect(action.log).toMatch(/stage is ready, but not started: (?:web, docs|docs, web)\./);
    expect(action.log).not.toContain("203.0.113.8");
    // They are there, and whoever knows better starts them.
    expect((await shop.servers.run("POST", "/projects/stage/services/docs/deploy")).status).toBe("succeeded");
  });

  it("knows a database by its image too, where it is an app of the project", async () => {
    await shop.makeApp("store", "", "west");
    const { db } = shop.servers.on("west").deps;
    const spec = findService(db, "shop", "store")?.spec;
    if (spec?.source?.type !== "image") {
      throw new Error("No store");
    }
    const ports = [{ protocol: "tcp" as const, published: 15433, target: 5432 }];
    const source = { ...spec.source, image: "postgres:18" };
    saveServiceSpec(db, "shop", "store", { ...spec, source, ports }, new Date());
    await shop.makeApp("docs", "TITLE=Help", "south");

    const action = await duplicated({ name: "stage" });

    expect(action.log).toContain("docs: without a private network, it may call store on west by a port");
    expect(await shop.servers.on("south").docker.inspectService("stage_docs")).toBeNull();
  });

  it("starts what calls a database by its name over the private network, open to others or not", async () => {
    await spreadOut();
    publish("west", 5433);

    const action = await duplicated({ name: "stage" });

    expect(action.error).toBeNull();
    expect(await runs("main", "stage_web")).toBe(true);
    expect(await runs("south", "stage_docs")).toBe(true);
    expect(action.log).toContain("stage is ready");
    expect(action.log).not.toContain("not started");
  });

  it("deploys nothing when the data of one service could not be copied there", async () => {
    await shop.makeShop("south");
    await shop.servers.ask("POST", "/projects/shop/services/web/storage/mounts", {
      type: "volume",
      name: "uploads",
      mountPath: "/data",
    });
    await shop.servers.deploy("web");
    mkdirSync(volumeOn("south", "shop", "web", "volumes", "uploads"), { recursive: true });
    const left = volumeOn("south", "stage", "web", "volumes", "uploads", "old.txt");
    const leave = () => {
      mkdirSync(dirname(left), { recursive: true });
      writeFileSync(left, "old");
    };
    // What an earlier project left under that name is seen there before there is any copy.
    leave();
    const refused = await ask({ name: "stage" });
    expect([refused.status, apiErrorOf(refused).code]).toEqual([409, "name_holds_kept_data"]);
    expect(findProject(shop.servers.on("main").deps.db, "stage")).toBeUndefined();
    rmSync(left);

    const { copyVolume } = copying;
    vi.spyOn(copying, "copyVolume").mockImplementationOnce((...asked) => {
      leave();
      return copyVolume(...asked);
    });
    const action = await duplicated({ name: "stage" });

    expect(action.status).toBe("failed");
    expect(action.error).toMatch(/web: its data could not be copied/);
    expect(await shop.servers.on("south").docker.inspectService("stage_db")).toBeNull();
    expect(existsSync(left)).toBe(true);
  });

  it("looks at the room of the server that runs it, and not at the panel's", async () => {
    await shop.makeShop("south");
    const expiry = { expiresAt: inFromNow(72 * HOUR), deleteVolumes: true };

    full("main", 97);
    full("south", 97);
    const gate = { enabled: true, memoryPercent: 80, cpuPercent: 80, diskPercent: 80 };
    expect((await shop.servers.send("PUT", "/nodes/south/server/capacity-gate", gate)).status).toBe(200);
    const refused = await ask({ name: "stage", expiry });
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused)).toMatchObject({
      code: "node_capacity_exceeded",
      params: { node: "south", disk: "97%" },
    });
    expect(findProject(shop.panelDb(), "stage")).toBeUndefined();

    full("south", 40);
    expect((await duplicated({ name: "stage", expiry })).status).toBe("succeeded");

    // From then on, its deployments wait for room there as well.
    full("south", 97);
    const held = await shop.servers.send("POST", "/projects/stage/services/web/deploy");
    expect(apiErrorOf(held).code).toBe("capacity_exceeded");
    // One that stays is never held back, and the node was never told when the other goes.
    expect((await shop.servers.run("POST", "/projects/shop/services/web/deploy")).status).toBe("succeeded");
    expect(findProject(dbOf("south"), "stage")?.expiresAt).toBeNull();

    await shop.servers.ask("DELETE", "/projects/stage/expiry");
    expect((await shop.servers.run("POST", "/projects/stage/services/web/deploy")).status).toBe("succeeded");
  });

  it("leaves what is on nodes out of a copy nobody asked for", async () => {
    await shop.makeApp("web", "TITLE=Shop");
    await shop.makeApp("docs", "TITLE=Help", "south");

    const row = await duplicateProject(
      shop.servers.context.deps,
      "shop",
      { name: "stage", data: "none", deploy: false },
      null,
      undefined,
    );

    expect((await shop.servers.finished(row.id)).log).toContain("docs is on south, and is not copied");
    expect(copiesOn("main")).toEqual(["web"]);
    expect(copiesOn("south")).toEqual([]);
  });

  it("stops what a node was copying when the copy is cancelled", async () => {
    await shop.makeShop("south");
    const engine = shop.engineOf("south");
    engine.holdDumps = true;
    const { body: started } = await ask({ name: "stage" });
    await until(engine.held, (held) => held > 0);

    expect((await shop.servers.send("POST", `/actions/${started.id}/cancel`)).status).toBeLessThan(300);

    expect((await shop.servers.finished(started.id)).status).toBe("cancelled");
    const there = () =>
      dbOf("south").select().from(actions).where(eq(actions.type, duplicateActionType)).get()?.status;
    await until(there, (status) => status === "cancelled");
    expect(await shop.servers.on("south").docker.inspectService("stage_db")).toBeNull();
  });

  it("takes from a node what it says of its own services, and refuses a copy without one of them", async () => {
    await shop.makeApp("web", "TITLE=Shop");
    await shop.makeApp("docs", "TITLE=Help", "south");
    const south = shop.servers.engines.get("south");
    if (south === undefined) {
      throw new Error("No south");
    }
    const claim = (name: string) => ({
      name,
      volumes: [],
      isDatabase: false,
      database: false,
      startable: false,
      upload: false,
      deploy: true,
      reachesServer: false,
      outside: false,
      published: false,
      formerNames: [],
      mailbox: null,
      notes: [],
    });
    let said = [claim("web")];
    impersonate(south, (path) =>
      path === operationPath("plan")
        ? new Response(`${JSON.stringify({ t: "done", value: { services: said } })}\n`)
        : undefined,
    );

    const refused = await ask({ name: "stage", deploy: false });
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused)).toMatchObject({ code: "node_out_of_step", params: { node: "south" } });
    expect(findProject(shop.panelDb(), "stage")).toBeUndefined();

    said = [claim("web"), claim("docs"), claim("docs")];
    const action = await duplicated({ name: "stage", deploy: false });
    expect(action.status).toBe("succeeded");
    expect(copiesOn("main")).toEqual(["web"]);
    expect(copiesOn("south")).toEqual(["docs"]);
    expect(await placed()).toEqual({ docs: "south", web: "main" });
  });
});
