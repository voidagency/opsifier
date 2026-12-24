import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ActionEntry, PrivateNetworkState, ProjectNetworkState } from "@opsifier/contract";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { services } from "../../core/db/schema";
import type { ExecOptions } from "../../core/docker";
import type { LinkInfo, LinkService } from "../../core/link/protocol";
import { apiErrorOf, call, signInMember, type TestContext } from "../../testing/harness";
import { as, until } from "../../testing/nodes";
import { nodesOf } from "../nodes/manager";
import { listNodeRows, updateNodeRow } from "../nodes/repo";
import { Servers } from "../project-move/testing";
import { networkIdentity } from "./identity";
import { GATEWAY_CONTAINER, LOCAL_NETWORK, PROGRAMS_LABEL, STAND_IN_LABEL } from "./names";
import { privateNetworkOf } from "./network";

const HERE = "192.0.2.1";
const SOUTH = "203.0.113.7";
const WEST = "203.0.113.8";
const IMAGE = "opsifier/helper:test";

let servers: Servers;

beforeEach(async () => {
  servers = await Servers.start({ south: SOUTH, west: WEST }, { env: { OPSIFIER_HELPER_IMAGE: IMAGE } });
  await servers.ask("POST", "/projects", { name: "shop" });
  await addDatabase("shop", { name: "db", engine: "postgres" });
  await servers.ask("POST", "/projects/shop/services", { name: "site", node: "south" });
});

afterEach(() => servers.close());

async function addDatabase(project: string, body: Record<string, string>): Promise<void> {
  const { activeAction } = await servers.ask<{ activeAction: ActionEntry }>(
    "POST",
    `/projects/${project}/databases`,
    body,
  );
  await servers.finished(activeAction.id);
}

const turn = (enabled: boolean, project = "shop") =>
  servers.ask<ProjectNetworkState>("PUT", `/projects/${project}/private-network`, { enabled });

/** Once every server heard of what was decided and did its part. */
async function settled(): Promise<void> {
  for (const remote of nodesOf(servers.context.deps).connected()) {
    await remote.refresh();
    await remote.sync();
  }
  for (const name of ["main", "south", "west"]) {
    await privateNetworkOf(servers.on(name).deps).ensure();
  }
}

/** The names each stand-in of a server answers to in its project, by the name of the project. */
async function standInsOn(server: string): Promise<Record<string, string[]>> {
  const { docker } = servers.on(server);
  const found = (await docker.listContainers()).filter(({ labels }) => STAND_IN_LABEL in labels);
  return Object.fromEntries(
    found.map(({ name, labels }) => {
      const project = labels["opsifier.project"] ?? "";
      const names = [...docker.aliasesOf(name, `opsifier-${project}`)];
      return [`${project}: ${names[0]}`, names];
    }),
  );
}

const fileOf = (server: string, name: string) =>
  readFileSync(join(servers.on(server).dataDir, "private-network", "config", name), "utf8");

/** Has the gateway of a server say that it met these addresses, each so many seconds ago. */
function meets(server: string, seen: Record<string, number>, problem = ""): void {
  const { docker } = servers.on(server);
  docker.execHandler = (options: ExecOptions) => {
    if (!options.command.join(" ").includes("latest-handshakes")) {
      return undefined;
    }
    const keys = [...fileOf(server, "wg.conf").matchAll(/PublicKey = (\S+)\nAllowedIPs = ([\d.]+)\/32/g)];
    const lines = keys.map(([, key, address = ""]) => `${key}\t${seen[address] ? 1000 - seen[address] : 0}`);
    return { output: `${problem}=1000\n${lines.join("\n")}\nopsifier-ok\n`, exitCode: 0 };
  };
}

const addressOf = (server: string) => fileOf(server, "address").trim();

describe("a project on two servers", () => {
  it("has nothing between them until somebody turns it on", async () => {
    await settled();
    expect(await standInsOn("main")).toEqual({});
    expect(await servers.context.docker.inspectPlainContainer(GATEWAY_CONTAINER)).toBeNull();
    expect(await servers.context.docker.inspectNetwork(LOCAL_NETWORK)).toBeNull();
    const state = await servers.ask<ProjectNetworkState>("GET", "/projects/shop/private-network");
    expect(state).toMatchObject({ enabled: false, links: [] });
    expect(state.servers.map(({ server, state }) => [server, state])).toEqual([
      ["main", "off"],
      ["south", "off"],
    ]);
    expect(state.endpoints).toEqual([
      expect.objectContaining({ service: "db", server: "main", host: "shop_db", port: 5432 }),
      expect.objectContaining({ service: "site", server: "south", host: "shop_site", port: 80 }),
    ]);
    expect(state.endpoints.map(({ reachableFrom }) => reachableFrom)).toEqual([["main"], ["south"]]);
  });

  it("then finds each service under the same names on both", async () => {
    await turn(true);
    await settled();

    expect(await standInsOn("main")).toEqual({ "shop: shop_site": ["shop_site", "shop-site", "site"] });
    expect(await standInsOn("south")).toEqual({ "shop: shop_db": ["shop_db", "shop-db", "db"] });
    expect(await standInsOn("west")).toEqual({});
    expect(await servers.on("west").docker.inspectPlainContainer(GATEWAY_CONTAINER)).toBeNull();

    // Each lets the other call its own service, and nobody else.
    expect(fileOf("main", "exports")).toMatch(
      new RegExp(`^10\\.213\\.\\d+\\.\\d+ shop_db\\.opsifier-shop ${addressOf("south")}\n$`),
    );
    expect(fileOf("south", "exports")).toMatch(
      new RegExp(`^10\\.213\\.\\d+\\.\\d+ shop_site\\.opsifier-shop ${addressOf("main")}\n$`),
    );
    expect(fileOf("main", "wg.conf")).toContain(`Endpoint = ${SOUTH}:51820`);
    expect(fileOf("south", "wg.conf")).toContain(`Endpoint = ${HERE}:51820`);
    const [database = ""] = fileOf("main", "exports").split(" ");
    expect(fileOf("south", "wg.conf")).toContain(`AllowedIPs = ${addressOf("main")}/32, ${database}/32`);
  });

  it("keeps the key of each server to that server", async () => {
    await turn(true);
    await settled();
    const keyOf = (server: string) => /PrivateKey = (\S+)/.exec(fileOf(server, "wg.conf"))?.[1] ?? "";
    expect(keyOf("main")).not.toBe(keyOf("south"));
    for (const file of ["wg.conf", "exports", "address"]) {
      expect(statSync(join(servers.context.dataDir, "private-network", "config", file)).mode & 0o777).toBe(
        0o600,
      );
    }
    const gateway = await servers.context.docker.inspectPlainContainer(GATEWAY_CONTAINER);
    expect(JSON.stringify(gateway)).not.toContain(keyOf("main"));
    const { body } = await servers.send("GET", "/private-network");
    expect(JSON.stringify(body)).not.toContain(keyOf("main"));
  });

  it("puts the gateway on the networks of the projects it serves, at an address the others count on", async () => {
    await turn(true);
    await settled();
    const { docker } = servers.context;
    const gateway = await docker.inspectPlainContainer(GATEWAY_CONTAINER);
    expect(gateway).toMatchObject({ state: "running", image: IMAGE, udpPorts: [51820] });
    expect(gateway?.networks.map(({ name }) => name)).toEqual([LOCAL_NETWORK, "opsifier-shop"]);
    expect(gateway?.networks[0]?.address).toBe("10.212.0.2");
  });

  it("changes nothing that is as it should be, and puts back what went", async () => {
    await turn(true);
    await settled();
    const { docker } = servers.context;
    const ids = async () => (await docker.listContainers()).map(({ id }) => id).sort();
    const before = await ids();
    await settled();
    expect(await ids()).toEqual(before);

    docker.crashPlainContainer(GATEWAY_CONTAINER);
    await settled();
    expect((await docker.inspectPlainContainer(GATEWAY_CONTAINER))?.state).toBe("running");
  });

  it("goes through an update of Opsifier untouched, until what it runs changes", async () => {
    await turn(true);
    await settled();
    const { docker, deps } = servers.context;
    const own = async (): Promise<Record<string, string>> => {
      const found = (await docker.listContainers()).filter(({ labels }) => PROGRAMS_LABEL in labels);
      const all = await Promise.all(found.map(({ name }) => docker.inspectPlainContainer(name)));
      return Object.fromEntries(all.map((one) => [one?.name ?? "", `${one?.id} from ${one?.image}`]));
    };
    const before = await own();
    expect(Object.keys(before)).toHaveLength(2);
    deps.config.helperImage = "opsifier/helper:next";
    await settled();
    expect(await own()).toEqual(before);

    // What is made later comes from the same image as the rest, and another port makes a gateway only.
    await servers.ask("POST", "/projects/shop/services", { name: "queue", node: "south" });
    await servers.ask("PUT", "/private-network/servers/main", { port: 51999 });
    await settled();
    const after = await own();
    expect(Object.keys(after)).toHaveLength(3);
    expect(after).toMatchObject({ ...before, [GATEWAY_CONTAINER]: expect.any(String) });
    expect(after[GATEWAY_CONTAINER]).not.toBe(before[GATEWAY_CONTAINER]);
    expect(Object.values(after).filter((one) => one.endsWith(` from ${IMAGE}`))).toHaveLength(3);

    for (const name of Object.keys(after)) {
      docker.relabelPlainContainer(name, { [PROGRAMS_LABEL]: "what an earlier version ran" });
    }
    await settled();
    const next = Object.values(await own());
    expect(next.filter((one) => one.endsWith(" from opsifier/helper:next"))).toHaveLength(3);
  });

  it("says from where each service answers, as long as the two servers meet", async () => {
    await turn(true);
    await settled();
    meets("main", { [addressOf("south")]: 40 });
    meets("south", { [addressOf("main")]: 41 });
    const read = () => servers.ask<ProjectNetworkState>("GET", "/projects/shop/private-network");
    const state = await read();
    expect(state.links).toEqual([
      { servers: ["main", "south"], connected: true, lastSeenAt: expect.any(String) },
    ]);
    expect(state.endpoints.map(({ service, reachableFrom }) => [service, reachableFrom])).toEqual([
      ["db", ["main", "south"]],
      ["site", ["main", "south"]],
    ]);
    expect(state.endpoints[0]?.otherHosts).toEqual(["shop-db", "db"]);

    meets("main", { [addressOf("south")]: 500 });
    meets("south", {});
    const cut = await read();
    expect(cut.links[0]?.connected).toBe(false);
    expect(cut.endpoints.map(({ reachableFrom }) => reachableFrom)).toEqual([["main"], ["south"]]);
  });

  it("gives servers that have just started a moment to find each other", async () => {
    await turn(true);
    await settled();
    meets("main", {});
    meets("south", {});
    const statesOf = async () => {
      const { servers: all } = await servers.ask<ProjectNetworkState>(
        "GET",
        "/projects/shop/private-network",
      );
      return all.map(({ state }) => state);
    };
    expect(await statesOf()).toEqual(["starting", "starting"]);

    // The other end may take longer to say so: one that has met everybody is there.
    meets("main", { [addressOf("south")]: 2 });
    expect(await statesOf()).toEqual(["up", "starting"]);

    meets("main", {});
    for (const name of ["main", "south"]) {
      servers.on(name).advance(60_000);
    }
    expect(await statesOf()).toEqual(["up", "up"]);
  });

  it("says why a server can't be on it", async () => {
    await turn(true);
    await settled();
    meets("main", {}, "no_wireguard\nError: Unknown device type.\n");
    const { servers: all } = await servers.ask<PrivateNetworkState>("GET", "/private-network");
    expect(all.find(({ server }) => server === "main")).toMatchObject({
      state: "failed",
      problem: { code: "no_wireguard", detail: "Error: Unknown device type." },
      port: 51820,
      address: HERE,
    });
    expect(all.map(({ server }) => server)).toEqual(["main", "south", "west"]);

    const { docker } = servers.on("south");
    docker.crashPlainContainer(GATEWAY_CONTAINER);
    docker.failNext("startContainer", new Error("Bind for 0.0.0.0:51820 failed: port is already allocated"));
    await expect(privateNetworkOf(servers.on("south").deps).ensure()).rejects.toThrow("already allocated");
    const after = await servers.ask<PrivateNetworkState>("GET", "/private-network");
    expect(after.servers.find(({ server }) => server === "south")?.problem?.code).toBe("port_taken");
  });

  it("leaves nothing behind once it is turned off", async () => {
    await turn(true);
    await settled();
    await turn(false);
    await settled();
    for (const name of ["main", "south"]) {
      const { docker, dataDir } = servers.on(name);
      expect(await standInsOn(name)).toEqual({});
      expect(await docker.inspectPlainContainer(GATEWAY_CONTAINER)).toBeNull();
      expect(await docker.inspectNetwork(LOCAL_NETWORK)).toBeNull();
      expect(existsSync(join(dataDir, "private-network"))).toBe(false);
    }
  });

  it("takes its stand-ins away with the project", async () => {
    await turn(true);
    await settled();
    await servers.run("DELETE", "/projects/shop/services/db", { confirm: "db" });
    await servers.run("DELETE", "/projects/shop/services/site", { confirm: "site" });
    await servers.ask("DELETE", "/projects/shop", { confirm: "shop" });
    await settled();
    expect(await standInsOn("main")).toEqual({});
    expect(await servers.context.docker.inspectNetwork("opsifier-shop")).toBeNull();
  });
});

describe("several projects", () => {
  it("only bring together the servers they share, for the services they share", async () => {
    await servers.ask("POST", "/projects", { name: "blog" });
    await addDatabase("blog", { name: "cache", engine: "redis", node: "south" });
    await servers.ask("POST", "/projects/blog/services", { name: "web", node: "west" });
    await servers.ask("POST", "/projects", { name: "alone" });
    await addDatabase("alone", { name: "db", engine: "mysql", node: "south" });
    await turn(true);
    await turn(true, "blog");
    await turn(true, "alone");
    await settled();

    expect(await standInsOn("south")).toEqual({
      "blog: blog_web": ["blog_web", "blog-web", "web"],
      "shop: shop_db": ["shop_db", "shop-db", "db"],
    });
    expect(await standInsOn("west")).toEqual({ "blog: blog_cache": ["blog_cache", "blog-cache", "cache"] });
    // The two that share nothing don't know each other.
    expect(fileOf("west", "wg.conf").match(/\[Peer\]/g)).toHaveLength(1);
    expect(fileOf("west", "wg.conf")).not.toContain(HERE);
    expect(fileOf("main", "wg.conf")).not.toContain(WEST);
    const exported = fileOf("south", "exports");
    // Each is looked for among its own project: another one's could go by the same name, as a copy does.
    expect(exported).toContain(`shop_site.opsifier-shop ${addressOf("main")}\n`);
    expect(exported).toContain(`blog_cache.opsifier-blog ${addressOf("west")}\n`);
    expect(exported).not.toContain("alone");

    const { links } = await servers.ask<PrivateNetworkState>("GET", "/private-network");
    expect(links.map((link) => link.servers.join(" ")).sort()).toEqual(["main south", "south west"]);
  });
});

describe("what a node says of itself", () => {
  /** Has a node answer this in the place of what its engine would. */
  const say = (server: string, what: string, answer: (own: never) => unknown) => {
    const { app } = servers.on(server);
    const real = app.fetch.bind(app);
    app.fetch = async (request, ...rest) => {
      const response = await real(request, ...rest);
      return new URL(request.url).pathname.endsWith(`/link${what}`)
        ? Response.json(answer((await response.json()) as never))
        : response;
    };
  };
  /** Says that its one service goes by these names as well, for being a copy. */
  const alsoCalled = (server: string, names: string[]) =>
    say(server, "/services", ({ services }: { services: LinkService[] }) => ({
      services: services.map((own) => ({ ...own, endpoint: { formerNames: names, port: 80 } })),
    }));

  it("takes no name from this server's services, nor from another node's", async () => {
    await servers.ask("POST", "/projects/shop/services", { name: "aaa", node: "west" });
    servers.context.deps.db
      .update(services)
      .set({
        spec: sql`json_set(${services.spec}, '$.copyOf', json('[{"project":"live","service":"db"}]'))`,
      })
      .where(eq(services.name, "db"))
      .run();
    alsoCalled("west", ["shop_db", "live_db", "live_site", "live_aaa"]);
    alsoCalled("south", ["live_site"]);
    await turn(true);
    await settled();
    // Its own names, then what nobody else claims.
    expect((await standInsOn("main"))["shop: shop_aaa"]).toEqual(["shop_aaa", "shop-aaa", "aaa", "live_aaa"]);
    expect((await standInsOn("west"))["shop: shop_site"]).toEqual(["shop_site", "shop-site", "site"]);
    expect((await standInsOn("west"))["shop: shop_db"]).toEqual([
      "shop_db",
      "shop-db",
      "db",
      "live_db",
      "live-db",
    ]);
  });

  it("does not show the key of another server for its own", async () => {
    await servers.ask("POST", "/projects/shop/services", { name: "api", node: "west" });
    await turn(true);
    await settled();
    const keyOf = (server: string) =>
      listNodeRows(servers.context.deps.db).find(({ name }) => name === server)?.networkKey ?? null;
    const [south, west] = [keyOf("south"), keyOf("west")];
    expect(south).not.toBe(west);

    for (const shown of [south, networkIdentity(servers.context.deps).publicKey]) {
      say("west", "/info", (own: LinkInfo) => ({ ...own, networkKey: shown }));
      servers.ssh.cut(WEST);
      await until(
        async () => keyOf("west"),
        (key) => key === null,
      );
      await until(
        async () => nodesOf(servers.context.deps).connected().length,
        (count) => count === 2,
      );
      expect(keyOf("south")).toBe(south);
      await settled();
      expect(Object.keys(await standInsOn("main"))).toEqual(["shop: shop_site"]);
      updateNodeRow(
        servers.context.deps.db,
        listNodeRows(servers.context.deps.db).find(({ name }) => name === "west")?.id ?? "",
        { networkKey: west },
      );
    }
  });

  it("can't use up the addresses of everybody", async () => {
    await servers.ask("POST", "/projects/shop/services", { name: "api", node: "west" });
    await turn(true);
    await settled();
    const { deps } = servers.context;
    const [south] = listNodeRows(deps.db);
    deps.db.$client.exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4096)
      INSERT INTO private_addresses (owner, node) SELECT 'gone-' || i, '${south?.id}' FROM n;
    `);
    const added = await servers.ask<{ name: string }>("POST", "/projects/shop/services", {
      name: "late",
      node: "south",
    });
    expect(added.name).toBe("late");
    await servers.ask("POST", "/projects/shop/services", { name: "own" });
    await settled();
    // One more service of that server has none, and everything else goes on.
    expect(Object.keys(await standInsOn("main")).sort()).toEqual(["shop: shop_api", "shop: shop_site"]);
    expect(Object.keys(await standInsOn("west")).sort()).toEqual([
      "shop: shop_db",
      "shop: shop_own",
      "shop: shop_site",
    ]);

    // Nor does anything fail once there is none left at all.
    deps.db.$client.exec("INSERT INTO private_addresses (number, owner) VALUES (65534, 'last')");
    await servers.ask("POST", "/projects/shop/services", { name: "later" });
    await settled();
    expect(Object.keys(await standInsOn("west"))).not.toContain("shop: shop_later");
    expect(Object.keys(await standInsOn("west"))).toContain("shop: shop_own");
  });
});

describe("a stack that has a child of the same name", () => {
  it("keeps that name to its child on its server", async () => {
    const { docker } = servers.context;
    docker.composeContainers.push({
      id: "child",
      name: "shop_tools-site-1",
      image: "nginx:1.28",
      project: "shop_tools",
      child: "Site",
      number: 1,
      state: "running",
      status: "Up 2 seconds",
      exitCode: null,
      health: null,
      ports: [],
      labels: { "opsifier.project": "shop" },
    });
    await turn(true);
    await settled();
    expect(await standInsOn("main")).toEqual({ "shop: shop_site": ["shop_site", "shop-site"] });

    docker.composeContainers.pop();
    await settled();
    expect(await standInsOn("main")).toEqual({ "shop: shop_site": ["shop_site", "shop-site", "site"] });
  });
});

describe("the port a server is met on", () => {
  it("changes there and on the others", async () => {
    await turn(true);
    await settled();
    await servers.ask("PUT", "/private-network/servers/south", { port: 40000 });
    await servers.ask("PUT", "/private-network/servers/main", { port: 40001 });
    await settled();
    expect(fileOf("main", "wg.conf")).toContain(`Endpoint = ${SOUTH}:40000`);
    expect(fileOf("main", "wg.conf")).toContain("ListenPort = 40001");
    expect(fileOf("south", "wg.conf")).toContain(`Endpoint = ${HERE}:40001`);
    const south = await servers.on("south").docker.inspectPlainContainer(GATEWAY_CONTAINER);
    expect(south?.udpPorts).toEqual([40000]);
    expect((await servers.send("PUT", "/private-network/servers/nowhere", { port: 1 })).status).toBe(404);
    expect((await servers.send("PUT", "/private-network/servers/main", { port: 0 })).status).toBe(400);
  });
});

describe("who sees what", () => {
  let context: TestContext;
  beforeEach(() => {
    ({ context } = servers);
  });
  const memberOf = (role: "viewer" | "operator") =>
    signInMember(context.app, servers.admin, `${role}@example.com`, [{ project: "shop", role }]);

  it("shows where services answer to those who work on them, and changes to administrators alone", async () => {
    await turn(true);
    await settled();
    meets("main", {}, "no_wireguard\nError: Unknown device type.\n");
    const operator = await memberOf("operator");
    const path = "/api/v1/projects/shop/private-network";
    const seen = await call<ProjectNetworkState>(context.app, path, as(operator));
    expect(seen.status).toBe(200);
    expect(seen.body.endpoints.map(({ host }) => host)).toEqual(["shop_db", "shop_site"]);
    expect(seen.body.servers.every(({ address }) => address === null)).toBe(true);
    expect(seen.body.servers[0]?.problem).toEqual({ code: "no_wireguard", detail: null });

    const change = await call(context.app, path, {
      ...as(operator),
      method: "PUT",
      body: { enabled: false },
    });
    expect(change.status).toBe(403);
    expect(apiErrorOf(change).code).toBe("admin_required");
    expect((await call(context.app, "/api/v1/private-network", as(operator))).status).toBe(403);
    const viewer = await memberOf("viewer");
    expect((await call(context.app, path, as(viewer))).status).toBe(403);
  });
});

describe("a node that is let go of", () => {
  it("takes its part down, and the others theirs", async () => {
    await turn(true);
    await settled();
    await servers.ask("DELETE", "/nodes/south", { confirm: "south" });
    for (const name of ["main", "south"]) {
      const { docker } = servers.on(name);
      await until(
        () => docker.inspectPlainContainer(GATEWAY_CONTAINER),
        (gateway) => gateway === null,
      );
      expect(await standInsOn(name)).toEqual({});
    }
  });
});
