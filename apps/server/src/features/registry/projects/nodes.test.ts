import type {
  ActionEntry,
  CreatedApiKey,
  RegistryCopies,
  RegistryOverview,
  ServiceDetail,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiErrorOf, call, setupAdmin, signInMember, type TestContext } from "../../../testing/harness";
import {
  allTold,
  as,
  impersonate,
  joinNode,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  until,
  waitForNode,
} from "../../../testing/nodes";
import { nodesOf } from "../../nodes/manager";
import { findNodeByName } from "../../nodes/repo";
import { buildState } from "../../nodes/state";
import { findService } from "../../services/repo";
import { siteRelaysOf } from "../../site-relay/panel";
import { putSetting } from "../../system/repo";
import { SERVER_IP_KEY } from "../../system/service";
import { copierOf } from "../copies/copier";
import { keeperOf } from "../copies/keeper";
import { OPERATIONS as COPYING, type Operation } from "../copies/operations";
import { simulatedZotOf } from "../fake";
import { REGISTRY_SERVICES_PASSWORD_CONTEXT } from "../spec";
import { registryKeeperOf } from "./keeper";
import { registriesElsewhere } from "./known";
import { describeRegistries, PROJECTS_PATH } from "./operations";
import { type Finished, fill, type SharingTests, sharing, watchPulls } from "./testing";

const HERE = "192.0.2.1";
const FRONT = "203.0.113.7";
const BACK = "203.0.113.8";
const HOST = "images.example.com";
const IMAGE = `${HOST}/team/site`;
const ACCOUNT = "opsifier-services";

let panel: { context: TestContext; ssh: SimulatedSsh };
let cookie: string;
let front: TestEngine;
let back: TestEngine;
let admin: SharingTests;

const send = <T>(method: string, path: string, body?: unknown, by = cookie) =>
  call<T>(panel.context.app, `/api/v1${path}`, {
    ...as(by),
    method,
    ...(body === undefined ? {} : { body }),
  });

const servers = () => ({ main: panel.context, front: front.context, back: back.context });
type Server = keyof ReturnType<typeof servers>;
const nodeIdOf = (name: string) => findNodeByName(panel.context.deps.db, name)?.id ?? "";
const registryOf = (server: Server, name = "images") => {
  const record = findService(servers()[server].deps.db, "tools", name);
  if (record?.id == null || record.spec.registry === null) {
    throw new Error(`There is no registry ${name} on ${server}`);
  }
  return { id: record.id, ...record.spec.registry };
};
const passwordOn = (server: Server, name?: string) =>
  servers()[server].deps.secrets.unseal(
    registryOf(server, name).services?.sealedPassword ?? "",
    REGISTRY_SERVICES_PASSWORD_CONTEXT,
  );
/** What a registry answers whoever comes as a service, with this password. */
const answerTo = (password: string, server: Server, name?: string): number =>
  simulatedZotOf(servers()[server].deps, registryOf(server, name).id).answer({
    method: "GET",
    path: "/v2/team/site/manifests/v1",
    headers: { authorization: `Basic ${Buffer.from(`${ACCOUNT}:${password}`).toString("base64")}` },
    body: "",
  }).status;
const toldTo = (node: "front" | "back") => buildState(panel.context.deps, nodeIdOf(node)).registries;

/** Has the panel hear what its nodes have now, and they what it decided, as happens by itself. */
async function settle() {
  const { deps } = panel.context;
  await Promise.all(
    nodesOf(deps)
      .connected()
      .map((remote) => remote.refresh()),
  );
  await siteRelaysOf(deps).refresh();
  await registryKeeperOf(deps).run();
}

async function run(path: string, method = "POST", body?: unknown): Promise<Finished> {
  const accepted = await send<ActionEntry>(method, path, body);
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
  return until(
    async () => (await send<Finished>("GET", `/actions/${accepted.body.id}`)).body,
    ({ status }) => status !== "queued" && status !== "running",
  );
}

const on = (server: Server) => (server === "main" ? {} : { node: server });

async function makeRegistry(server: Server) {
  await send("POST", "/projects", { name: "tools" });
  const made = await send<ServiceDetail>("POST", "/projects/tools/registries", {
    name: "images",
    ...on(server),
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const url = "/projects/tools/services/images";
  await until(
    async () => (await send<RegistryOverview>("GET", `${url}/registry`)).body.state,
    (state) => state === "answering",
  );
  const { domains } = (await send<{ domains: Array<{ id: string }> }>("GET", `${url}/domains`)).body;
  for (const { id } of domains) {
    await send("DELETE", `${url}/domains/${id}`);
  }
  const added = await send("POST", `${url}/domains`, { host: HOST, port: 5000 });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  const { deps } = servers()[server];
  const zot = simulatedZotOf(deps, registryOf(server).id);
  const digests = fill(zot, deps.now(), "team/site", "v1", "v2");
  await settle();
  return { digests, zot };
}

async function makeApp(path: string, server: Server) {
  const [project = "", name = ""] = path.split("/");
  await send("POST", "/projects", { name: project });
  const made = await send("POST", `/projects/${project}/services`, { name, ...on(server) });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  await settle();
}

const deploy = (path: string) => run(`/projects/${path.replace("/", "/services/")}/deploy`);

beforeEach(async () => {
  panel = await startPanel();
  const { deps } = panel.context;
  putSetting(deps.db, SERVER_IP_KEY, HERE, new Date());
  siteRelaysOf(deps).resolve = async () => ({ addresses: [HERE], complete: true });
  cookie = await setupAdmin(panel.context.app);
  front = await joinNode(panel, cookie, "front", FRONT);
  back = await joinNode(panel, cookie, "back", BACK);
  admin = sharing(send);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([front.close(), back.close()]);
  await panel.context.close();
});

describe("a service on another server than the registry its image is in", () => {
  it.each<[string, Server, Server]>([
    ["a node, from the panel's own", "main", "front"],
    ["the panel's own, from a node", "front", "main"],
    ["a node, from another", "front", "back"],
    ["a node, from that one", "front", "front"],
  ])("has it with no password given: on %s", async (_way, home, away) => {
    const { digests } = await makeRegistry(home);
    await makeApp("site/web", away);
    const saved = await admin.open("tools/images", "site", "team/*");
    expect(saved).toMatchObject({ settings: "applied", missing: [], shares: [{ project: "site" }] });

    const listed = await admin.imagesFor("site");
    expect(listed).toMatchObject({
      images: [{ image: IMAGE, newestTag: "v2" }],
      registries: [{ address: HOST, state: "answering", service: "images" }],
    });
    const tags = await send("GET", `/projects/site/images-to-pull/tags?image=${encodeURIComponent(IMAGE)}`);
    expect(tags.body).toMatchObject({ tags: [{ tag: "v2", digest: digests[1] }, { tag: "v1" }] });

    const pulls = watchPulls(servers()[away].docker);
    const set = await admin.setImage("site/web", `${IMAGE}:v2`);
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const deployed = await deploy("site/web");
    expect(deployed.status, deployed.log).toBe("succeeded");
    expect(pulls).toEqual([{ image: `${IMAGE}:v2`, as: ACCOUNT }]);
    expect(findService(servers()[away].deps.db, "site", "web")?.deployed?.digest).toBe(
      `${IMAGE}@${digests[1]}`,
    );
    expect(deployed.log).not.toContain(passwordOn(home));

    const shares = await admin.shares("tools/images");
    expect(shares).toMatchObject({
      shares: [{ project: "site", services: 1, relying: 1 }],
      addresses: [{ host: HOST, services: 1 }],
      missing: [],
    });
  });

  it("is refused where its project has no right, before it is saved and as it is deployed", async () => {
    await makeRegistry("front");
    await makeApp("site/web", "back");
    const refused = await admin.setImage("site/web", `${IMAGE}:v2`);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(apiErrorOf(refused)).toMatchObject({
      code: "image_not_shared",
      params: { registry: `tools/images (${HOST})`, image: "team/site", project: "site" },
    });
    // Whoever does not see the registry's project is told of an address, and of no node either.
    const guest = await signInMember(panel.context.app, cookie, "guest@example.com", [
      { project: "site", role: "maintainer" },
    ]);
    await allTold();
    const unseen = await sharing((method, path, body) => send(method, path, body, guest)).setImage(
      "site/web",
      `${IMAGE}:v2`,
    );
    expect(apiErrorOf(unseen).params).toEqual({ registry: HOST, image: "team/site", project: "site" });

    await admin.open("tools/images", "site", "team/*");
    expect((await admin.setImage("site/web", `${IMAGE}:v2`)).status).toBe(200);
    expect((await deploy("site/web")).status).toBe("succeeded");
    await admin.close("tools/images", "site");
    const late = await deploy("site/web");
    expect(late.status).toBe("failed");
    expect(late.error).toContain("not open to the project site");
  });

  it("is deployed again while the server of the registry is away, when its digest is written", async () => {
    const { digests } = await makeRegistry("front");
    await makeApp("site/web", "back");
    await admin.open("tools/images", "site", "team/*");
    expect((await admin.setImage("site/web", `${IMAGE}:v1@${digests[0]}`)).status).toBe(200);
    expect((await deploy("site/web")).status).toBe("succeeded");

    panel.ssh.cut(FRONT);
    await front.stop();
    await waitForNode(panel.context, cookie, "front", "unreachable");
    await registryKeeperOf(panel.context.deps).run();
    const again = await deploy("site/web");
    expect(again.status, again.log).toBe("succeeded");
    expect(again.log).toContain("is on this server already");
    // The page of a source opens all the same, and says which registry is silent.
    expect(await admin.imagesFor("site")).toMatchObject({
      images: [],
      registries: [{ address: HOST, state: "silent" }],
    });
    const shares = await send("GET", "/projects/tools/services/images/registry/projects");
    expect(shares.status).toBe(503);
  });
});

describe("the password the services of a panel take their images with", () => {
  it("goes to the servers of the projects a registry is open to, and to no other", async () => {
    await makeRegistry("main");
    await makeApp("site/web", "front");
    await makeApp("lab/web", "back");
    expect(toldTo("front")).toMatchObject([{ addresses: [{ host: HOST }], shares: [], password: null }]);
    await admin.open("tools/images", "site", "team/*");
    const password = passwordOn("main");
    expect(toldTo("front")).toMatchObject([{ shares: [{ project: "site" }], password }]);
    expect(toldTo("back")).toMatchObject([{ shares: [], password: null }]);

    await allTold();
    const [held] = registriesElsewhere(front.context.deps);
    expect(held).toMatchObject({ project: "tools", service: "images", password });
    expect(registriesElsewhere(back.context.deps)).toMatchObject([{ password: null }]);

    await admin.close("tools/images", "site");
    await allTold();
    expect(registriesElsewhere(front.context.deps)).toMatchObject([{ shares: [], password: null }]);
  });

  it("is told to a node of the others' registries only, and forgotten when it leaves its panel", async () => {
    await makeRegistry("front");
    await makeApp("site/web", "front");
    await admin.open("tools/images", null, "*");
    await allTold();
    expect(toldTo("front")).toEqual([]);
    // Every project is open to it, and this server has none to give it to.
    expect(toldTo("back")).toMatchObject([{ shares: [], password: null }]);
  });

  it("is another one once a server that knew it was removed from the panel", async () => {
    await makeRegistry("main");
    await makeApp("site/web", "front");
    await makeApp("lab/web", "back");
    await admin.open("tools/images", null, "team/*");
    await allTold();
    const before = passwordOn("main");
    expect(registriesElsewhere(front.context.deps)).toMatchObject([{ password: before }]);

    expect((await send("DELETE", "/nodes/front", { confirm: "front" })).status).toBe(200);
    await until(
      () => passwordOn("main"),
      (password) => password !== before,
    );
    await until(
      () => answerTo(before, "main"),
      (status) => status === 401,
    );
    expect(answerTo(passwordOn("main"), "main")).toBe(200);

    // The servers that stay hear of it, and go on as if nothing had happened.
    await settle();
    await allTold();
    expect(registriesElsewhere(back.context.deps)).toMatchObject([{ password: passwordOn("main") }]);
    expect((await admin.setImage("lab/web", `${IMAGE}:v1`)).status).toBe(200);
    expect((await deploy("lab/web")).status).toBe("succeeded");
    const kept = passwordOn("main");
    await registryKeeperOf(panel.context.deps).run();
    expect(passwordOn("main")).toBe(kept);
  });

  it("is replaced later when the server of the registry was away", async () => {
    await makeRegistry("back");
    await makeApp("site/web", "front");
    await admin.open("tools/images", "site", "team/*");
    const before = passwordOn("back");

    panel.ssh.servers.delete(BACK);
    panel.ssh.cut(BACK);
    await waitForNode(panel.context, cookie, "back", "unreachable");
    expect((await send("DELETE", "/nodes/front", { confirm: "front" })).status).toBe(200);
    await registryKeeperOf(panel.context.deps).run();
    expect(passwordOn("back")).toBe(before);

    panel.ssh.servers.set(BACK, back.server);
    await waitForNode(panel.context, cookie, "back", "connected");
    await registryKeeperOf(panel.context.deps).run();
    expect(passwordOn("back")).not.toBe(before);
  });
});

describe("what a node says of its registries", () => {
  it("is taken in for the services this panel lists there, under the names it gives them", async () => {
    await makeRegistry("main");
    await makeApp("site/web", "back");
    const { deps } = front.context;
    const lie = {
      id: registryOf("main").id,
      project: "tools",
      service: "images",
      addresses: [{ host: "elsewhere.example.com", https: true }],
      shares: [{ project: null, images: ["*"], since: new Date(0).toISOString() }],
      password: "made-up",
      node: null,
      copyOf: null,
    };
    impersonate(front, (path) =>
      path === `${PROJECTS_PATH}/tell`
        ? Response.json({ registries: [lie, { ...lie, id: "x" }] })
        : undefined,
    );
    // It has to have a registry of its own to be asked at all.
    const made = await send("POST", "/projects/site/registries", { name: "own", node: "front" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    await settle();
    expect(registriesElsewhere(panel.context.deps)).toEqual([]);

    // Its own, with an address another registry had before it: that one keeps it.
    const id = findService(deps.db, "site", "own")?.id ?? "";
    impersonate(front, (path) =>
      path === `${PROJECTS_PATH}/tell`
        ? Response.json({
            registries: [{ ...lie, id, project: "tools", addresses: [{ host: HOST, https: true }] }],
          })
        : undefined,
    );
    await settle();
    expect(registriesElsewhere(panel.context.deps)).toMatchObject([
      { id, project: "site", service: "own", addresses: [], node: nodeIdOf("front") },
    ]);
  });

  it("follows the addresses and the projects that are gone", async () => {
    await makeRegistry("front");
    await makeApp("site/web", "back");
    await admin.open("tools/images", "site", "team/*");
    const url = "/projects/tools/services/images/domains";
    expect((await send("POST", url, { host: "second.example.com", port: 5000 })).status).toBe(201);
    await settle();
    expect(registriesElsewhere(panel.context.deps)[0]?.addresses.map(({ host }) => host)).toEqual([
      HOST,
      "second.example.com",
    ]);

    expect((await run("/projects/site/services/web", "DELETE", { confirm: "web" })).status).toBe("succeeded");
    await settle();
    expect((await run("/projects/site", "DELETE", { confirm: "site" })).status).toBe("succeeded");
    await settle();
    expect(registryOf("front")).toMatchObject({ shares: [], services: null });
    expect(describeRegistries(front.context.deps)).toMatchObject([{ shares: [], password: null }]);
  });

  it("is waited for when it runs a version that knows nothing of this", async () => {
    await makeRegistry("front");
    await makeApp("site/web", "back");
    impersonate(front, (path) =>
      path.startsWith(PROJECTS_PATH) ? new Response(null, { status: 404 }) : undefined,
    );
    const refused = await send("PUT", "/projects/tools/services/images/registry/projects", {
      project: "site",
      images: ["team/*"],
    });
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("node_outdated");
    expect((await admin.imagesFor("site")).registries).toEqual([]);
  });
});

describe("a registry whose place its copy takes", () => {
  const SPARE = "/projects/tools/services/spare/registry";
  const SLOW = 40_000;

  async function makeCopy(server: Server) {
    const asked = { name: "spare", node: server };
    const made = await send<RegistryCopies>("POST", "/projects/tools/services/images/registry/copies", asked);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    await until(
      async () => (await send<RegistryOverview>("GET", SPARE)).body.state,
      (state) => state === "answering",
    );
    await keeperOf(panel.context.deps).run();
    await copierOf(servers()[server].deps).settled(registryOf(server, "spare").id);
  }

  async function switchOver(more: object = {}): Promise<Finished> {
    const accepted = await send<ActionEntry>("POST", `${SPARE}/copy/switch`, { confirm: "spare", ...more });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
    return until(
      async () => (await send<Finished>("GET", `/actions/${accepted.body.id}`)).body,
      ({ status }) => status !== "queued" && status !== "running",
      SLOW / 2,
    );
  }

  /** Has something done just before the server of a copy does its part of a switch, or just after. */
  function meanwhile(part: "serve" | "promote", when: "before" | "after", what: () => Promise<unknown>) {
    const operation = COPYING[part] as unknown as Operation<unknown, unknown>;
    const { run } = operation;
    vi.spyOn(operation, "run").mockImplementationOnce(async (deps, input) => {
      if (when === "before") {
        await what();
      }
      const answer = await run(deps, input);
      if (when === "after") {
        await what();
      }
      return answer;
    });
  }

  it.each<[string, Server, Server]>([
    ["from the panel's server to a node", "main", "front"],
    ["from a node to the panel's server", "front", "main"],
    ["from a node to another", "front", "back"],
    ["on the panel's own server", "main", "main"],
    ["on one node", "front", "front"],
  ])(
    "changes nothing for the services of any server, during it or after, %s",
    async (_way, home, place) => {
      await makeRegistry(home);
      const apps: Array<[string, Server]> = [
        ["site/web", "main"],
        ["lab/web", "front"],
        ["den/web", "back"],
      ];
      for (const [app, server] of apps) {
        await makeApp(app, server);
      }
      await admin.open("tools/images", null, "team/*");
      await allTold();
      await makeCopy(place);
      const password = passwordOn(home);
      const deployAll = async (tag: string) => {
        const outcomes: string[] = [];
        for (const [app] of apps) {
          const saved = await admin.setImage(app, `${IMAGE}:${tag}`);
          const { status, error } = await deploy(app);
          outcomes.push(`${app} ${saved.status} ${status} ${error ?? ""}`.trim());
        }
        return outcomes;
      };
      const allGood = apps.map(([app]) => `${app} 200 succeeded`);
      expect(await deployAll("v1")).toEqual(allGood);

      // The address leads to the copy by then, which does not have the place yet.
      const during: string[] = [];
      meanwhile("promote", "before", async () => during.push(...(await deployAll("v2"))));
      const action = await switchOver();
      expect(action.status, action.log).toBe("succeeded");
      expect(during).toEqual(allGood);
      expect(await deployAll("v1")).toEqual(allGood);

      expect(registryOf(place, "spare")).toMatchObject({
        copyOf: null,
        shares: [{ project: null, images: ["team/*"] }],
      });
      expect(registryOf(home)).toMatchObject({ shares: [], services: null });
      expect([answerTo(password, place, "spare"), answerTo(password, home)]).toEqual([200, 401]);
      expect(await admin.shares("tools/spare")).toMatchObject({
        shares: [{ project: null, services: 3, relying: 3 }],
        addresses: [{ host: HOST, services: 3 }],
      });
    },
    SLOW,
  );

  it.each<[Server]>([["main"], ["front"]])(
    "is not opened to a project meanwhile, on %s, and its copy is right after",
    async (home) => {
      await makeRegistry(home);
      await makeApp("site/web", "main");
      await makeCopy("back");
      const refused: unknown[] = [];
      meanwhile("serve", "before", async () => {
        const path = "/projects/tools/services/images/registry/projects";
        const answer = await send("PUT", path, { project: "site", images: ["*"] });
        refused.push([answer.status, apiErrorOf(answer).code]);
      });
      expect((await switchOver()).status).toBe("succeeded");
      expect(refused).toEqual([[409, "registry_switching"]]);

      expect(registryOf("back", "spare")).toMatchObject({ shares: [], services: null });
      await admin.open("tools/spare", "site", "team/*");
      expect((await admin.setImage("site/web", `${IMAGE}:v1`)).status).toBe(200);
      expect((await deploy("site/web")).status).toBe("succeeded");
    },
    SLOW,
  );

  it(
    "is followed by what the panel knew of it when it is lost, and counts for nothing from then on",
    async () => {
      await makeRegistry("front");
      await makeApp("site/web", "main");
      await admin.open("tools/images", "site", "team/*");
      await makeCopy("back");
      const password = passwordOn("front");
      await front.stop();
      await waitForNode(panel.context, cookie, "front", "unreachable");

      expect((await switchOver({ withoutOriginal: true })).status).toBe("succeeded");
      expect((await admin.setImage("site/web", `${IMAGE}:v2`)).status).toBe(200);
      const action = await deploy("site/web");
      expect(action.status, action.log).toBe("succeeded");
      expect(answerTo(password, "back", "spare")).toBe(200);
      expect(await admin.shares("tools/spare")).toMatchObject({
        shares: [{ project: "site", services: 1, relying: 1 }],
        addresses: [{ host: HOST }],
      });
      await admin.close("tools/spare", "site");
      expect((await deploy("site/web")).error).toContain("not open to the project site");
    },
    SLOW,
  );

  it.each<[Server, Server]>([
    ["main", "front"],
    ["front", "main"],
  ])(
    "gets another password for a server that left meanwhile only once it has its place, from %s to %s",
    async (home, place) => {
      await makeRegistry(home);
      await makeApp("site/web", "back");
      await admin.open("tools/images", "site", "team/*");
      await makeCopy(place);
      const before = passwordOn(home);
      const keeper = registryKeeperOf(panel.context.deps);
      const during: string[] = [];
      meanwhile("serve", "after", async () => {
        keeper.serverLeft();
        await keeper.run();
        during.push(passwordOn(home), passwordOn(place, "spare"));
      });
      expect((await switchOver()).status).toBe("succeeded");
      expect(during).toEqual([before, before]);
      await settle();
      expect(answerTo(before, place, "spare")).toBe(401);
      await allTold();
      expect((await admin.setImage("site/web", `${IMAGE}:v2`)).status).toBe(200);
      expect((await deploy("site/web")).status).toBe("succeeded");
    },
    SLOW,
  );
});

describe("a copy of a project whose service is on a node", () => {
  it("is opened the images it counts on, by somebody signed in", async () => {
    await makeRegistry("main");
    await makeApp("site/web", "front");
    await admin.open("tools/images", "site", "team/*");
    expect((await admin.setImage("site/web", `${IMAGE}:v2`)).status).toBe(200);
    expect((await deploy("site/web")).status).toBe("succeeded");

    const key = await send<CreatedApiKey>("POST", "/me/api-keys", { name: "ci", level: "write" });
    const refused = await call(panel.context.app, "/api/v1/projects/site/duplicate", {
      headers: { authorization: `Bearer ${key.body.token}` },
      body: { name: "site-copy" },
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(apiErrorOf(refused).code).toBe("copy_needs_person");

    const pulls = watchPulls(front.context.docker);
    const copied = await run("/projects/site/duplicate", "POST", { name: "site-copy" });

    expect(copied.status, copied.log).toBe("succeeded");
    expect(pulls).toEqual([{ image: `${IMAGE}:v2`, as: ACCOUNT }]);
    await settle();
    expect(await admin.shares("tools/images")).toMatchObject({
      shares: [
        { project: "site", services: 1, relying: 1 },
        { project: "site-copy", services: 1, relying: 1 },
      ],
    });
  });
});
