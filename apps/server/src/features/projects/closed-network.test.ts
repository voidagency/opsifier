import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ActionEntry, ProjectSummary, ServiceDetail } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { FakeTools } from "../../core/tools";
import { apiErrorOf, type TestContext } from "../../testing/harness";
import { type DatabaseTestContext, setupDatabaseTests } from "../databases/testing";
import { isNetworked } from "../private-network/repo";
import { useShop } from "../project-move/shop-testing";
import { runSuite } from "../service-tabs/site-tests/suite";
import { findService, saveServiceSpec } from "../services/repo";
import { findProject } from "./repo";

const CLOSED = "lab";
const IMAGE = "traefik/whoami:v1.10";

describe("a project whose network is closed", () => {
  let suite: DatabaseTestContext;
  let context: TestContext;

  beforeEach(async () => {
    suite = await setupDatabaseTests();
    ({ context } = suite);
    const made = await suite.api<ProjectSummary>("/projects", "POST", { name: CLOSED, closedNetwork: true });
    expect(made.status).toBe(201);
  });

  afterEach(() => suite.close());

  const path = (service: string, project = CLOSED) => `/projects/${project}/services/${service}`;
  const networkOf = async (name: string) => (await context.docker.inspectNetwork(name))?.internal;
  const portsOf = async (name: string) =>
    (await context.docker.inspectService(name))?.spec.EndpointSpec?.Ports ?? [];

  async function app(name: string, project = CLOSED): Promise<void> {
    expect((await suite.api(`/projects/${project}/services`, "POST", { name })).status).toBe(201);
    expect((await suite.api(`${path(name, project)}/source`, "PUT", { image: IMAGE })).status).toBe(200);
  }

  it("has networks that lead nowhere, says so, and is the only one", async () => {
    expect(await networkOf("opsifier-lab")).toBe(true);
    expect(await networkOf("opsifier-lab_proxy")).toBe(true);
    expect(await networkOf("opsifier-shop")).toBe(false);
    expect(await networkOf("opsifier-shop_proxy")).toBe(false);

    const { body } = await suite.api<{ projects: ProjectSummary[] }>("/projects");
    expect(body.projects.map(({ name, closedNetwork }) => [name, closedNetwork])).toEqual([
      [CLOSED, true],
      ["shop", undefined],
    ]);
  });

  it("deploys as any other, and says on what", async () => {
    await app("web");
    const action = await suite.run(`${path("web")}/deploy`);

    expect(action.status).toBe("succeeded");
    expect(action.log).toContain("This network is closed: nothing on it reaches the outside.");
    expect(action.log).not.toContain("ports");
    const known = await context.docker.listNetworks();
    const joined = (await context.docker.inspectService("lab_web"))?.spec.TaskTemplate.Networks ?? [];
    expect(
      joined.map(({ Target }) => known.find(({ id, name }) => [id, name].includes(Target))?.name),
    ).toEqual(expect.arrayContaining(["opsifier-lab", "opsifier-lab_proxy"]));
    expect(joined).toHaveLength(2);
  });

  it("starts nothing on a network somebody made open in its place", async () => {
    await app("web");
    await context.docker.removeNetwork("opsifier-lab_proxy");
    await context.docker.createNetwork({ name: "opsifier-lab_proxy", driver: "overlay", attachable: true });

    const action = await suite.run(`${path("web")}/deploy`);

    expect(action.status).toBe("failed");
    expect(action.error).toContain("opsifier-lab_proxy leads out of the server");
    expect(await context.docker.inspectService("lab_web")).toBeNull();
  });

  it("is not made at all over a network that is there and open", async () => {
    await context.docker.createNetwork({ name: "opsifier-attic", driver: "overlay", attachable: true });

    const refused = await suite.api("/projects", "POST", { name: "attic", closedNetwork: true });

    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("network_closed");
    expect(findProject(context.deps.db, "attic")).toBeUndefined();
    // An open one is none the worse for it.
    expect((await suite.api("/projects", "POST", { name: "attic" })).status).toBe(201);
  });

  it("has its networks made closed again when they are missing, by its own work or another project's", async () => {
    await app("web");
    await context.docker.removeNetwork("opsifier-lab");
    await context.docker.removeNetwork("opsifier-lab_proxy");
    await suite.api("/projects/shop/services", "POST", { name: "site" });
    await suite.api(`${path("site", "shop")}/source`, "PUT", { image: IMAGE });
    expect((await suite.run(`${path("site", "shop")}/deploy`)).status).toBe("succeeded");
    expect(await networkOf("opsifier-lab_proxy")).toBe(true);

    expect((await suite.run(`${path("web")}/deploy`)).status).toBe("succeeded");
    expect(await networkOf("opsifier-lab")).toBe(true);
  });

  it("publishes no port of the server, for an app or a database", async () => {
    await app("web");
    const port = await suite.api(`${path("web")}/advanced/ports`, "POST", {
      published: 8080,
      target: 80,
      protocol: "tcp",
    });
    expect(port.status).toBe(409);
    expect(apiErrorOf(port)).toMatchObject({ code: "network_closed" });

    const created = await suite.api<ServiceDetail>(`/projects/${CLOSED}/databases`, "POST", {
      name: "db",
      engine: "redis",
    });
    await suite.waitFor(created.body.activeAction?.id ?? "");
    const exposed = await suite.api(`${path("db")}/expose`, "PUT", { port: 16379 });
    expect(exposed.status).toBe(409);
    expect(apiErrorOf(exposed).code).toBe("network_closed");
    // Taking a port away is never refused.
    expect((await suite.api(`${path("db")}/expose`, "PUT", { port: 0 })).status).toBe(200);
  });

  it("has nobody write packets that the proxy would pass on for them, be it an app or a database", async () => {
    const dropped = async (name: string) =>
      (await context.docker.inspectService(name))?.spec.TaskTemplate.ContainerSpec.CapabilityDrop;
    for (const project of [CLOSED, "shop"]) {
      await app("web", project);
      expect((await suite.run(`${path("web", project)}/deploy`)).status).toBe("succeeded");
      const made = await suite.api<ServiceDetail>(`/projects/${project}/databases`, "POST", {
        name: "db",
        engine: "redis",
      });
      await suite.waitFor(made.body.activeAction?.id ?? "");
    }
    expect([await dropped("lab_web"), await dropped("lab_db")]).toEqual([["NET_RAW"], ["NET_RAW"]]);
    expect([await dropped("shop_web"), await dropped("shop_db")]).toEqual([undefined, undefined]);

    // Nor does the web tool of a database, which is on the same networks.
    for (const project of [CLOSED, "shop"]) {
      const opened = await suite.run(`${path("db", project)}/companions/redis-commander`);
      expect(opened.status, opened.log).toBe("succeeded");
    }
    const tools = [await dropped("lab_db-redis-commander"), await dropped("shop_db-redis-commander")];
    expect(tools).toEqual([["NET_RAW"], undefined]);
  });

  it("leaves unpublished the ports of a service that comes from another project", async () => {
    await app("web", "shop");
    await suite.api(`${path("web", "shop")}/advanced/ports`, "POST", {
      published: 8080,
      target: 80,
      protocol: "tcp",
    });
    expect((await suite.run(`${path("web", "shop")}/deploy`)).status).toBe("succeeded");
    expect(await portsOf("shop_web")).toHaveLength(1);
    await suite.run(`${path("web", "shop")}/stop`);
    const brought = { projectName: CLOSED, name: "web" };
    expect((await suite.api(`${path("web", "shop")}/rename`, "POST", brought)).status).toBe(200);

    const action = await suite.run(`${path("web")}/deploy`);

    expect(action.status).toBe("succeeded");
    expect(action.log).toContain("Its ports are not published on the server.");
    expect(await context.docker.inspectService("lab_web")).not.toBeNull();
    expect(await portsOf("lab_web")).toEqual([]);
  });

  it("leaves unpublished the port of a database whose settings have one all the same", async () => {
    const created = await suite.api<ServiceDetail>(`/projects/${CLOSED}/databases`, "POST", {
      name: "db",
      engine: "redis",
    });
    await suite.waitFor(created.body.activeAction?.id ?? "");
    const { db } = context.deps;
    const record = findService(db, CLOSED, "db");
    if (record?.spec.database == null) {
      throw new Error("No database");
    }
    const database = { ...record.spec.database, exposedPort: 16379 };
    saveServiceSpec(db, CLOSED, "db", { ...record.spec, database }, new Date());

    expect((await suite.run(`${path("db")}/deploy`)).status).toBe("succeeded");
    expect(await portsOf("lab_db")).toEqual([]);
  });

  it("is not on the private network, which leads to other servers", async () => {
    const turned = await suite.api(`/projects/${CLOSED}/private-network`, "PUT", { enabled: true });
    expect(turned.status).toBe(409);
    expect(apiErrorOf(turned).code).toBe("network_closed");
    expect((await suite.api("/projects/shop/private-network", "PUT", { enabled: true })).status).toBe(200);
  });

  it("runs no suite that would open a public address", async () => {
    await app("web");
    await suite.run(`${path("web")}/deploy`);
    const target = { projectName: CLOSED, serviceName: "web" };
    const record = findService(context.deps.db, CLOSED, "web");
    if (record === undefined) {
      throw new Error("No app");
    }
    const run = {
      folder: ".",
      sent: null,
      playwright: null,
      projects: [],
      grep: null,
      files: [],
      address: "internal" as const,
      trace: false,
      env: { BASE_URL: "https://example.com" },
      pinnedConfig: "export default {}",
    };
    const ctx = { log: () => undefined, phase: () => undefined } as never;
    await expect(runSuite(context.deps, ctx, target, record, null, run, {} as never)).rejects.toMatchObject({
      code: "network_closed",
    });
  });

  describe("with a stack", () => {
    const STACK = path("stack");
    const FILE = `
services:
  web:
    image: ${IMAGE}
    networks: [front]
  cache:
    image: redis:7-alpine
networks:
  front:
    driver: bridge
`;
    const START = {
      driver: "bridge",
      internal: true,
      enable_ipv6: false,
      driver_opts: { "com.docker.network.bridge.inhibit_ipv4": "true" },
    };
    const save = (content: string) =>
      suite.api(`${STACK}/compose/source`, "PUT", { type: "inline", content });
    const tools = () => context.deps.tools as FakeTools;
    const started = () => tools().calls.some(({ args }) => args.includes("up"));
    const written = () =>
      parse(
        readFileSync(
          join(context.dataDir, "projects", CLOSED, "stack", "docker-compose.override.yml"),
          "utf8",
        ),
      ) as { networks: Record<string, unknown>; services: Record<string, Record<string, unknown>> };

    /** What Compose resolves the files into, from the nth time it is asked. */
    function resolving(change: (config: Record<string, unknown>) => Record<string, unknown>, from = 1): void {
      const simulate = tools().handler;
      let asked = 0;
      tools().handler = async (request) => {
        const answer = await simulate?.(request);
        const output = request.args.indexOf("--output");
        if (output !== -1) {
          asked += 1;
          const file = request.args[output + 1] ?? "";
          if (asked >= from) {
            writeFileSync(file, JSON.stringify(change(JSON.parse(readFileSync(file, "utf8")))));
          }
        }
        return answer;
      };
    }

    beforeEach(async () => {
      expect((await suite.api(`/projects/${CLOSED}/compose`, "POST", { name: "stack" })).status).toBe(201);
    });

    it("closes the networks the stack has of its own, on a kind the server has no address on", async () => {
      await save(FILE);

      const action = await suite.run(`${STACK}/deploy`);

      expect(action.error).toBeNull();
      expect(action.status).toBe("succeeded");
      const closed = { driver: "overlay", attachable: true, internal: true };
      expect(written().networks).toEqual({
        default: closed,
        front: closed,
        opsifier_start_network: START,
        opsifier_project_network: { name: "opsifier-lab", external: true },
        opsifier_proxy_network: { name: "opsifier-lab_proxy", external: true },
      });
      const { web, cache } = written().services;
      expect([web?.cap_drop, cache?.cap_drop]).toEqual([["NET_RAW"], ["NET_RAW"]]);
    });

    // Docker finds an overlay by its name only once something on the server is on it, and a child with several
    // networks may join another one first.
    it("starts each child on a network Docker always finds, and which leads nowhere either", async () => {
      await save(
        FILE.replace("\nnetworks:\n", `\n  alone:\n    image: ${IMAGE}\n    network_mode: none\nnetworks:\n`),
      );

      expect((await suite.run(`${STACK}/deploy`)).status).toBe("succeeded");

      const { web, cache, alone } = written().services;
      for (const child of [web, cache]) {
        expect(child?.networks).toMatchObject({ opsifier_start_network: { priority: 1_000_000 } });
      }
      expect(alone).not.toHaveProperty("networks");
    });

    it.each([
      [
        "a device of the server",
        { driver_opts: { ...START.driver_opts, "com.docker.network.bridge.name": "eth0" } },
      ],
      ["an address of the server", { driver_opts: {} }],
      ["addresses of the network around", { ipam: { config: [{ subnet: "192.168.1.0/24" }] } }],
      ["IPv6", { enable_ipv6: true }],
      ["a way out", { internal: false }],
      ["another kind of network", { driver: "macvlan" }],
      ["a network that is there already", { external: true }],
    ])("starts nothing when the file gives that network %s", async (_, added) => {
      await save(FILE);
      resolving(
        (config) => ({
          ...config,
          networks: { ...(config.networks as object), opsifier_start_network: { ...START, ...added } },
        }),
        2,
      );

      const action = await suite.run(`${STACK}/deploy`);

      expect(action.status).toBe("failed");
      expect(action.error).toContain("Compose would let this stack out through opsifier_start_network.");
      expect(started()).toBe(false);
    });

    it("closes those an included file brings in, once Compose has told of them", async () => {
      await save(FILE);
      resolving((config) => ({
        ...config,
        networks: {
          ...(config.networks as object),
          hidden: { name: "lab_stack_hidden", ...(written().networks.hidden as object) },
        },
      }));

      const action = await suite.run(`${STACK}/deploy`);

      expect(action.error).toBeNull();
      expect(written().networks.hidden).toEqual({ driver: "overlay", attachable: true, internal: true });
    });

    it("starts nothing when one of them would still lead out", async () => {
      await save(FILE);
      resolving(
        (config) => ({
          ...config,
          networks: { ...(config.networks as object), front: { driver: "bridge", internal: true } },
        }),
        2,
      );

      const action = await suite.run(`${STACK}/deploy`);

      expect(action.status).toBe("failed");
      expect(action.error).toContain("Compose would let this stack out through front. Nothing was started.");
      expect(started()).toBe(false);
    });

    it.each([
      ["a port of the server", "    ports: ['8080:80']\n", "web publishes a port on the server"],
      [
        "the network of the server",
        "    network_mode: host\n",
        "web asks for the network of the server itself",
      ],
    ])("doesn't run a child that asks for %s", async (_, line, reason) => {
      const content = `services:\n  web:\n    image: ${IMAGE}\n${line}`;
      await save(content);
      // Somebody who may give access to the server said yes: that is about the server, not about this network.
      await suite.api(`${STACK}/compose/acknowledge`, "POST", { content });

      const action = await suite.run(`${STACK}/deploy`);

      expect(action.status).toBe("failed");
      expect(action.error).toContain(reason);
      expect(started()).toBe(false);
    });

    it("changes nothing for the stack of another project", async () => {
      await suite.api("/projects/shop/compose", "POST", { name: "stack" });
      const other = path("stack", "shop");
      await suite.api(`${other}/compose/source`, "PUT", { type: "inline", content: FILE });

      expect((await suite.run(`${other}/deploy`)).status).toBe("succeeded");

      const override = parse(
        readFileSync(
          join(context.dataDir, "projects", "shop", "stack", "docker-compose.override.yml"),
          "utf8",
        ),
      ) as { networks: Record<string, unknown>; services: Record<string, unknown> };
      expect(override.networks).toEqual({
        default: {},
        opsifier_project_network: { name: "opsifier-shop", external: true },
        opsifier_proxy_network: { name: "opsifier-shop_proxy", external: true },
      });
      expect(override.services.web).not.toHaveProperty("cap_drop");
      expect(tools().calls.filter(({ args }) => args.includes("--output"))).toHaveLength(1);
    });
  });
});

describe("a closed project on several servers", () => {
  const shop = useShop();
  const internalOn = async (server: string, name: string) =>
    (await shop.servers.on(server).docker.inspectNetwork(name))?.internal;
  const knownOn = (server: string, name: string) =>
    findProject(shop.servers.on(server).deps.db, name)?.closedNetwork;

  it("is closed on each server that runs something of it, from the start", async () => {
    const { servers } = shop;
    await servers.ask("POST", "/projects", { name: CLOSED, closedNetwork: true });
    await servers.ask("POST", `/projects/${CLOSED}/services`, { name: "web", node: "south" });

    expect(knownOn("south", CLOSED)).toBe(true);
    expect(await internalOn("south", "opsifier-lab")).toBe(true);
    expect(await internalOn("south", "opsifier-lab_proxy")).toBe(true);
    // The projects next to it are as they were.
    await shop.makeShop("south");
    expect(knownOn("south", "shop")).toBe(false);
    expect(await internalOn("south", "opsifier-shop")).toBe(false);
  });

  it("is what a copy can be, whatever its original is, wherever it runs", async () => {
    const { servers } = shop;
    await shop.makeShop("south");

    const accepted = await servers.send<ActionEntry>("POST", "/projects/shop/duplicate", {
      name: "stage",
      closedNetwork: true,
    });
    expect(accepted.status).toBe(202);
    expect((await servers.finished(accepted.body.id)).status).toBe("succeeded");

    expect(await servers.ask<ProjectSummary>("GET", "/projects/stage")).toMatchObject({
      closedNetwork: true,
    });
    for (const server of ["main", "south"]) {
      expect(knownOn(server, "stage")).toBe(true);
      expect(await internalOn(server, "opsifier-stage")).toBe(true);
      expect(await internalOn(server, "opsifier-stage_proxy")).toBe(true);
    }
    expect(await internalOn("south", "opsifier-shop")).toBe(false);
    const site = await servers.on("south").docker.inspectService("stage_web");
    expect(site?.spec.Mode?.Replicated?.Replicas).toBe(1);
  });

  it("has a copy whose services keep to their own server, when the original's call each other", async () => {
    const { servers } = shop;
    await shop.makeDatabase("db");
    await shop.makeApp("web", "TITLE=Shop", "south");
    await servers.ask("PUT", "/projects/shop/private-network", { enabled: true });

    const accepted = await servers.send<ActionEntry>("POST", "/projects/shop/duplicate", {
      name: "stage",
      closedNetwork: true,
    });
    const action = await servers.finished(accepted.body.id);

    expect(action.status).toBe("succeeded");
    expect(action.log).toContain(
      "The network of stage is closed: nothing in it reaches the outside, nor what the copy has on another server",
    );
    expect(isNetworked(servers.on("main").deps.db, "stage")).toBe(false);
    expect(isNetworked(servers.on("main").deps.db, "shop")).toBe(true);
  });

  it("has copies that are closed too, unless one is asked open", async () => {
    const { servers } = shop;
    await servers.ask("POST", "/projects", { name: CLOSED, closedNetwork: true });
    const copy = async (body: Record<string, unknown>) => {
      const accepted = await servers.send<ActionEntry>("POST", `/projects/${CLOSED}/duplicate`, body);
      expect((await servers.finished(accepted.body.id)).status).toBe("succeeded");
    };
    await copy({ name: "stage" });
    await copy({ name: "open", closedNetwork: false });
    expect(knownOn("main", "stage")).toBe(true);
    expect(knownOn("main", "open")).toBe(false);
  });

  it("moves whole, and stays closed there; a service of it doesn't move alone", async () => {
    const { servers } = shop;
    await servers.ask("POST", "/projects", { name: CLOSED, closedNetwork: true });
    for (const name of ["web", "docs"]) {
      await servers.ask("POST", `/projects/${CLOSED}/services`, { name });
      await servers.ask("PUT", `/projects/${CLOSED}/services/${name}/source`, { image: "nginx:alpine" });
    }

    const alone = await servers.send("GET", `/projects/${CLOSED}/move?service=web&to=south`);
    expect(alone.status).toBe(409);
    expect(apiErrorOf(alone).code).toBe("network_closed");

    const whole = await servers.send<ActionEntry>("POST", `/projects/${CLOSED}/move`, {
      to: "south",
      confirm: CLOSED,
    });
    expect(whole.status).toBe(202);
    expect((await servers.finished(whole.body.id)).status).toBe("succeeded");
    expect(await internalOn("south", "opsifier-lab")).toBe(true);
    expect(await internalOn("south", "opsifier-lab_proxy")).toBe(true);
  });
});
