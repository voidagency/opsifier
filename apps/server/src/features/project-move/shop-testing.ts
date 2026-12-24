import type { ActionEntry, ProjectMovePlan } from "@opsifier/contract";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { STOPPED_MIDDLEWARE } from "../../core/proxy";
import { waitForNode } from "../../testing/nodes";
import { type FakeEngine, fakeEngine } from "../backups/testing";
import { standInContainer } from "../private-network/names";
import { reachTiming } from "../private-network/reach";
import { isNetworked } from "../private-network/repo";
import { findService, listServiceRecords, saveServiceSpec } from "../services/repo";
import { listOpenMoves } from "./repo";
import { moveTiming } from "./run";
import { type Answers, answerPages, Carrier, type FinishedAction, Servers } from "./testing";

const ADDRESSES = { south: "203.0.113.7", west: "203.0.113.8" };
const ALL = ["main", ...Object.keys(ADDRESSES)];

/**
 * A project named `shop`, empty, on a panel with two nodes that meet each other, `south` and `west`. Made anew
 * for each test of the file that asks for it.
 */
export function useShop() {
  const timing = { move: { ...moveTiming }, reach: { ...reachTiming } };
  let servers: Servers;
  let sites: Record<string, Answers>;
  let databases: Record<string, FakeEngine>;
  let carrier: Carrier;

  beforeEach(async () => {
    Object.assign(reachTiming, { meetMs: 300, reachMs: 300, askEveryMs: 5 });
    Object.assign(moveTiming, { askEveryMs: 5, backLimitMs: 30, meetLimitMs: 50 });
    servers = await Servers.start(ADDRESSES, { env: { OPSIFIER_HELPER_IMAGE: "opsifier/helper:test" } });
    sites = {};
    databases = {};
    for (const name of ALL) {
      sites[name] = {};
      databases[name] = fakeEngine(servers.on(name), {
        dump: `CREATE TABLE orders (); -- from ${name}\n`,
        sizeBytes: 5_000_000,
      });
      answerPages(servers.on(name), sites[name]);
    }
    carrier = new Carrier(servers, ALL);
    await servers.ask("POST", "/projects", { name: "shop" });
  });

  afterEach(async () => {
    Object.assign(moveTiming, timing.move);
    Object.assign(reachTiming, timing.reach);
    await servers.close();
  });

  const panelDb = () => servers.context.deps.db;
  const engineOf = (server: string): FakeEngine => {
    const engine = databases[server];
    if (engine === undefined) {
      throw new Error("No database");
    }
    return engine;
  };
  const answerAs = (server: string, answers: Answers) => Object.assign(sites[server] ?? {}, answers);
  const swarmOf = (server: string, name: string) => servers.on(server).docker.inspectService(`shop_${name}`);
  const isUp = async (server: string, name: string) =>
    ((await swarmOf(server, name))?.spec.Mode?.Replicated?.Replicas ?? 0) > 0;
  const namesOn = (server: string) =>
    listServiceRecords(servers.on(server).deps.db, "shop")
      .map(({ name }) => name)
      .sort();
  const idOf = (name: string): string => {
    const id = findService(panelDb(), "shop", name)?.id;
    if (id == null) {
      throw new Error(`No ${name} on this server`);
    }
    return id;
  };
  /** Whether something on a server answers for a service that another one runs. */
  const hasStandIn = async (server: string, id: string) =>
    (await servers.on(server).docker.inspectPlainContainer(standInContainer(id)))?.state === "running";
  const routesOf = async (server: string, name: string) =>
    JSON.stringify(
      (await servers.on(server).deps.proxy.readAll()).find(({ file }) => file === `shop__${name}.yaml`)
        ?.config,
    );
  const isOpen = async (server: string, name: string) =>
    !(await routesOf(server, name)).includes(STOPPED_MIDDLEWARE);
  const isNetworkOn = () => isNetworked(panelDb(), "shop");

  async function makeDatabase(name: string, node?: string, engine = "postgres"): Promise<void> {
    const { activeAction } = await servers.ask<{ activeAction: ActionEntry }>(
      "POST",
      "/projects/shop/databases",
      { name, engine, databaseName: "app", ...(node === undefined ? {} : { node }) },
    );
    expect((await servers.finished(activeAction.id)).status).toBe("succeeded");
    // Docker makes it when the database first runs, which the simulated one leaves out.
    await servers.on(node ?? "main").docker.createVolume({ name: `shop_${name}_data`, labels: {} });
  }

  async function makeApp(name: string, env: string, node?: string): Promise<void> {
    await servers.ask("POST", "/projects/shop/services", { name, ...(node === undefined ? {} : { node }) });
    await servers.ask("PUT", `/projects/shop/services/${name}/source`, { image: "nginx:alpine" });
    await servers.ask("PUT", `/projects/shop/services/${name}/environment`, { env });
    await servers.ask("POST", `/projects/shop/services/${name}/domains`, {
      host: `${name}.example.com`,
      port: 80,
      https: true,
    });
    await servers.deploy(name);
  }

  /** A site and its database on one server, next to something that has nothing to do with either. */
  async function makeShop(node?: string): Promise<void> {
    await makeDatabase("db", node);
    await makeApp("web", "DATABASE_URL=postgres://app:hunter2@shop_db:5432/app", node);
    await makeApp("docs", "TITLE=Help", node);
  }

  /** Has the panel give `web` the password of `db`, as an app made from a template is given its database's. */
  async function referToDatabase(
    env = "DB_PASSWORD=$(db.main.password)\nDB_URL=$(db.main.url)",
  ): Promise<void> {
    const web = findService(panelDb(), "shop", "web");
    if (web === undefined) {
      throw new Error("No app");
    }
    const references = { secrets: {}, databases: { main: { service: "db" } } };
    saveServiceSpec(panelDb(), "shop", "web", { ...web.spec, references }, new Date());
    await servers.ask("PUT", "/projects/shop/services/web/environment", { env });
    await servers.deploy("web");
  }

  const plan = (service: string, to: string, more = "") =>
    servers.ask<ProjectMovePlan>("GET", `/projects/shop/move?service=${service}&to=${to}${more}`);
  const move = (service: string, to: string, more: Record<string, unknown> = {}) =>
    servers.move(to, { service, confirm: service, ...more });
  const begin = async (service: string, to: string): Promise<string> =>
    (await servers.ask<ActionEntry>("POST", "/projects/shop/move", { service, to, confirm: service })).id;

  /** Every time a service was stopped, started or changed in Docker from now on. */
  function watch(server: string): string[] {
    const { docker } = servers.on(server);
    const seen: string[] = [];
    const update = docker.updateService.bind(docker);
    vi.spyOn(docker, "updateService").mockImplementation(async (name, ...rest) => {
      seen.push(name);
      return update(name, ...rest);
    });
    return seen;
  }

  /** Has a node go away, until what this answers is called. */
  async function lose(name: keyof typeof ADDRESSES): Promise<() => void> {
    const address = ADDRESSES[name];
    const server = servers.ssh.servers.get(address);
    servers.ssh.servers.delete(address);
    servers.ssh.cut(address);
    await waitForNode(servers.context, servers.admin, name, "unreachable");
    return () => {
      if (server !== undefined) {
        servers.ssh.servers.set(address, server);
      }
    };
  }

  function succeeded(action: FinishedAction): void {
    expect(action.error).toBeNull();
    expect(action.status).toBe("succeeded");
    expect(listOpenMoves(panelDb())).toEqual([]);
  }

  return {
    get servers() {
      return servers;
    },
    get carrier() {
      return carrier;
    },
    panelDb,
    engineOf,
    answerAs,
    swarmOf,
    isUp,
    namesOn,
    idOf,
    hasStandIn,
    isOpen,
    isNetworkOn,
    makeDatabase,
    makeApp,
    makeShop,
    referToDatabase,
    plan,
    move,
    begin,
    watch,
    lose,
    succeeded,
  };
}
