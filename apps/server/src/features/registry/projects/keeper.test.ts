import type { RegistryOverview } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settings } from "../../../core/db/schema";
import { LINK_PREFIX } from "../../../core/link/protocol";
import { apiErrorOf, call, signInMember, TEST_ORIGIN } from "../../../testing/harness";
import { allTold, until, waitForNode } from "../../../testing/nodes";
import { nodesOf } from "../../nodes/manager";
import { Servers } from "../../project-move/testing";
import { findProject } from "../../projects/repo";
import { findService } from "../../services/repo";
import { simulatedZotOf } from "../fake";
import { REGISTRY_SERVICES_PASSWORD_CONTEXT } from "../spec";
import { registryKeeperOf } from "./keeper";
import { passwordsLeft, printOf, registriesElsewhere } from "./known";
import { PROJECTS_PATH } from "./operations";
import { fill, type SharingTests, sharing } from "./testing";

const FRONT = "203.0.113.7";
const BACK = "203.0.113.8";
const HOST = "images.example.com";
const REGISTRY = "tools/images";

let servers: Servers;
let admin: SharingTests;

const keeper = () => registryKeeperOf(servers.context.deps);
const on = (server: string) => (server === "main" ? {} : { node: server });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Has the panel hear of what its nodes have by now. */
async function settle() {
  const remotes = nodesOf(servers.context.deps).connected();
  await Promise.all(remotes.map((remote) => remote.refresh()));
  await keeper().run();
}

async function makeRegistry(server: string, project = "tools", host = HOST) {
  await servers.send("POST", "/projects", { name: project });
  await servers.ask("POST", `/projects/${project}/registries`, { name: "images", ...on(server) });
  const url = `/projects/${project}/services/images`;
  await until(
    async () => (await servers.send<RegistryOverview>("GET", `${url}/registry`)).body.state,
    (state) => state === "answering",
  );
  const { domains } = await servers.ask<{ domains: Array<{ id: string }> }>("GET", `${url}/domains`);
  for (const { id } of domains) {
    await servers.ask("DELETE", `${url}/domains/${id}`);
  }
  await servers.ask("POST", `${url}/domains`, { host, port: 5000 });
  const { deps } = servers.on(server);
  const id = findService(deps.db, project, "images")?.id ?? "";
  fill(simulatedZotOf(deps, id), deps.now(), "team/site", "v1", "v2");
  await settle();
}

async function makeApp(server: string, path: string) {
  const [project = "", name = ""] = path.split("/");
  await servers.send("POST", "/projects", { name: project });
  await servers.ask("POST", `/projects/${project}/services`, { name, ...on(server) });
  await settle();
}

async function lose(name: string, address: string) {
  servers.ssh.servers.delete(address);
  servers.ssh.cut(address);
  await waitForNode(servers.context, servers.admin, name, "unreachable");
}

const passwordNow = () => {
  const { deps } = servers.context;
  const sealed = findService(deps.db, "tools", "images")?.spec.registry?.services?.sealedPassword ?? "";
  return deps.secrets.unseal(sealed, REGISTRY_SERVICES_PASSWORD_CONTEXT);
};

beforeEach(async () => {
  servers = await Servers.start({ front: FRONT, back: BACK });
  admin = sharing((method, path, body) => servers.send(method, path, body));
});

afterEach(async () => {
  vi.restoreAllMocks();
  keeper().stop();
  await servers.close();
});

describe("a password a removed server knew", () => {
  it("waits for the server of its registry without asking all the time", async () => {
    await makeRegistry("back");
    await makeApp("front", "site/web");
    await admin.open(REGISTRY, "site", "team/*");
    await lose("back", BACK);

    const rounds = vi.spyOn(keeper() as unknown as { round(): Promise<void> }, "round");
    keeper().start();
    expect((await servers.send("DELETE", "/nodes/front", { confirm: "front" })).status).toBe(200);
    await wait(1_000);
    const early = rounds.mock.calls.length;
    await wait(2_500);
    expect(rounds.mock.calls.length - early).toBeLessThanOrEqual(1);
    expect(passwordsLeft(servers.context.deps.db)).toHaveLength(1);
  });

  it("is replaced again when a second server leaves while it is being replaced", async () => {
    await makeRegistry("main");
    await makeApp("front", "site/web");
    await makeApp("back", "lab/web");
    await admin.open(REGISTRY, null, "team/*");
    await allTold();
    const first = passwordNow();

    // The registry takes its time to read its files again, and the round waits for it.
    const { docker, deps } = servers.context;
    const real = docker.inspectService.bind(docker);
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let isHeld = false;
    docker.inspectService = async (name) => {
      if (name === "tools_images" && passwordNow() !== first) {
        isHeld = true;
        await held;
      }
      return real(name);
    };
    expect((await servers.send("DELETE", "/nodes/front", { confirm: "front" })).status).toBe(200);
    await until(
      () => isHeld,
      (yes) => yes,
    );
    await allTold();
    const second = passwordNow();
    expect(registriesElsewhere(servers.on("back").deps)).toMatchObject([{ password: second }]);
    expect((await servers.send("DELETE", "/nodes/back", { confirm: "back" })).status).toBe(200);
    expect(passwordsLeft(deps.db)).toContain(printOf(second));
    release();
    docker.inspectService = real;
    await keeper().run();
    await keeper().run();
    expect(passwordNow()).not.toBe(second);
    expect(passwordsLeft(deps.db)).toEqual([]);
  });
});

describe("what a panel and its nodes tell each other of a registry", () => {
  it("is not undone by an answer from before it changed", async () => {
    await makeRegistry("front");
    await makeApp("back", "site/web");
    await makeRegistry("back", "slow", "slow.example.com");
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let isAsked = false;
    const { app } = servers.on("back");
    const real = app.fetch.bind(app);
    app.fetch = async (request, ...rest) => {
      if (new URL(request.url).pathname === `${PROJECTS_PATH}/tell`) {
        isAsked = true;
        await held;
      }
      return real(request, ...rest);
    };
    const round = keeper().run();
    await until(
      () => isAsked,
      (yes) => yes,
    );
    await wait(300);
    await admin.open(REGISTRY, "site", "team/*");
    release();
    await round;
    const known = registriesElsewhere(servers.context.deps).find(({ project }) => project === "tools");
    expect(known?.shares).toHaveLength(1);
    expect((await admin.setImage("site/web", `${HOST}/team/site:v1`)).status).toBe(200);
  });

  it("is sent again to a node that was updated, which knows of more than it did", async () => {
    await makeRegistry("main");
    await makeApp("front", "site/web");
    await allTold();

    // The version it runs leaves out what it doesn't know, and keeps no trace of which version it is.
    const { app, deps } = servers.on("front");
    const real = app.fetch.bind(app);
    app.fetch = async (request, ...rest) => {
      const { method, headers, url } = request;
      if (method !== "PUT" || new URL(url).pathname !== `${LINK_PREFIX}/state`) {
        return real(request, ...rest);
      }
      const { registries: _, ...body } = (await request.clone().json()) as Record<string, unknown>;
      return real(new Request(url, { method, headers, body: JSON.stringify(body) }), ...rest);
    };
    await admin.open(REGISTRY, "site", "team/*");
    await allTold();
    expect(registriesElsewhere(deps).some(({ password }) => password !== null)).toBe(false);
    deps.db.delete(settings).where(eq(settings.key, "link_state_version")).run();

    app.fetch = real;
    servers.ssh.cut(FRONT);
    await until(
      () => nodesOf(servers.context.deps).connected().length,
      (count) => count === 1,
    ).catch(() => undefined);
    await waitForNode(servers.context, servers.admin, "front", "connected");
    await allTold();
    expect(registriesElsewhere(deps)).toMatchObject([{ password: passwordNow() }]);
    expect((await admin.setImage("site/web", `${HOST}/team/site:v1`)).status).toBe(200);
    const deployed = await servers.run("POST", "/projects/site/services/web/deploy");
    expect(deployed.status, deployed.log).toBe("succeeded");
  });
});

describe("a registry on another server", () => {
  it("keeps its address from every other registry, wherever that one is", async () => {
    await makeRegistry("front");
    for (const server of ["main", "back"]) {
      const project = `lab-${server}`;
      await servers.send("POST", "/projects", { name: project });
      await servers.ask("POST", `/projects/${project}/registries`, { name: "mine", ...on(server) });
      const url = `/projects/${project}/services/mine/domains`;
      const refused = await servers.send("POST", url, { host: HOST, port: 5000 });
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(apiErrorOf(refused).code).toBe("registry_address_taken");
    }
  });

  it("has its addresses changed by whoever gives out its accesses", async () => {
    await makeRegistry("front");
    const cookie = await signInMember(servers.context.app, servers.admin, "op@example.com", [
      { project: "tools", role: "operator" },
    ]);
    const refused = await call(servers.context.app, "/api/v1/projects/tools/services/images/domains", {
      method: "POST",
      cookie,
      origin: TEST_ORIGIN,
      body: { host: "other.example.com", port: 5000 },
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(apiErrorOf(refused).code).toBe("maintainer_required");
  });

  it("is opened to the copy of a project it is open to, which is not made while it is away", async () => {
    await makeRegistry("front");
    await makeApp("main", "site/web");
    await admin.open(REGISTRY, "site", "team/*");
    expect((await admin.setImage("site/web", `${HOST}/team/site:v1`)).status).toBe(200);
    const url = "/projects/site/duplicate";
    const copied = await servers.run("POST", url, { name: "site-copy" });
    expect(copied.status, copied.log).toBe("succeeded");
    expect((await admin.shares(REGISTRY)).shares).toMatchObject([
      { project: "site", images: ["team/*"] },
      { project: "site-copy", images: ["team/*"] },
    ]);
    const deployed = await servers.run("POST", "/projects/site-copy/services/web/deploy");
    expect(deployed.status, deployed.log).toBe("succeeded");

    await lose("front", FRONT);
    const refused = await servers.send("POST", url, { name: "site-again" });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(refused.body)).toContain("front");
    expect(findProject(servers.context.deps.db, "site-again")).toBeUndefined();
  });
});
