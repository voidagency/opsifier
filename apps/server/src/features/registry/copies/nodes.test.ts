import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ActionPage, RegistryCopies, RegistryOverview, ServiceDetail } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodes } from "../../../core/db/schema";
import {
  apiErrorOf,
  authPost,
  call,
  setupAdmin,
  signInMember,
  TEST_EMAIL,
  TEST_PASSWORD,
  type TestContext,
} from "../../../testing/harness";
import {
  as,
  impersonate,
  joinNode,
  loseAnswers,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  until,
  waitForNode,
} from "../../../testing/nodes";
import { nodesOf } from "../../nodes/manager";
import { registrySettingsDir } from "../../services/compile/registry";
import { findService } from "../../services/repo";
import { siteRelaysOf } from "../../site-relay/panel";
import { putSetting } from "../../system/repo";
import { SERVER_IP_KEY } from "../../system/service";
import { simulatedZotOf } from "../fake";
import { copierOf } from "./copier";
import { keeperOf } from "./keeper";
import { changeRegistry } from "./operations";
import { COPIES_PATH } from "./wire";

const DAY = 86_400_000;
const HERE = "192.0.2.1";
const FRONT = "203.0.113.7";
const BACK = "203.0.113.8";
const HOST = "images.example.com";

let panel: { context: TestContext; ssh: SimulatedSsh };
let admin: string;
let front: TestEngine;
let back: TestEngine;

const urlOf = (name: string) => `/projects/shop/services/${name}`;
const copiesOf = (name: string) => `${urlOf(name)}/registry/copies`;

const send = <T>(method: string, path: string, body?: unknown, cookie = admin) =>
  call<T>(panel.context.app, `/api/v1${path}`, {
    ...as(cookie),
    method,
    ...(body === undefined ? {} : { body }),
  });

/** The server that has a service, whichever it is. */
const homeOf = (name: string): TestContext => {
  const home = [panel.context, front.context, back.context].find(
    ({ deps }) => findService(deps.db, "shop", name) !== undefined,
  );
  if (home === undefined) {
    throw new Error(`There is no service named ${name}`);
  }
  return home;
};
const idOf = (name: string) => findService(homeOf(name).deps.db, "shop", name)?.id ?? "";
const zot = (name: string) => simulatedZotOf(homeOf(name).deps, idOf(name));
const tagsOf = (name: string, image = "team/site") =>
  (zot(name).images.get(image) ?? []).map(({ tag }) => tag).sort();
const ago = (days: number) => new Date(panel.context.deps.now() - days * DAY).toISOString();

async function look(name = "images", cookie = admin): Promise<RegistryCopies> {
  const { status, body } = await send<RegistryCopies>("GET", copiesOf(name), undefined, cookie);
  expect(status, JSON.stringify(body)).toBe(200);
  return body;
}

const isAnswering = (name: string) =>
  until(
    async () => (await send<RegistryOverview>("GET", `${urlOf(name)}/registry`)).body.state,
    (state) => state === "answering",
  );

/** Has a registry answer on this address and no other. */
async function answerOn(host: string | null) {
  const url = `${urlOf("images")}/domains`;
  const { domains } = (await send<{ domains: Array<{ id: string }> }>("GET", url)).body;
  for (const { id } of domains) {
    expect((await send("DELETE", `${url}/${id}`)).status).toBeLessThan(300);
  }
  if (host !== null) {
    const added = await send("POST", url, { host, port: 5000 });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
  }
  await hearNodes();
}

async function makeRegistry(node?: string, host: string | null = HOST) {
  const created = await send<ServiceDetail>("POST", "/projects/shop/registries", {
    name: "images",
    ...(node === undefined ? {} : { node }),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  await isAnswering("images");
  await answerOn(host);
  zot("images").push("team/site", "v1", { pushedAt: ago(9) });
  zot("images").push("team/site", "v2", { pushedAt: ago(1) });
}

/** Has the panel take in what its nodes say now, as it does by itself a moment later. */
async function hearNodes() {
  const { deps } = panel.context;
  await Promise.all(
    nodesOf(deps)
      .connected()
      .map((remote) => remote.refresh()),
  );
  await siteRelaysOf(deps).refresh();
}

/** What happens every five minutes, until the copy has done what comes of it. */
async function turn(name = "spare") {
  await keeperOf(panel.context.deps).run();
  await copierOf(homeOf(name).deps).settled(idOf(name));
}

async function makeCopy(node: string, name = "spare") {
  const made = await send<RegistryCopies>("POST", copiesOf("images"), { name, node });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  await isAnswering(name);
  await turn(name);
}

beforeEach(async () => {
  panel = await startPanel();
  const { deps } = panel.context;
  putSetting(deps.db, SERVER_IP_KEY, HERE, new Date());
  siteRelaysOf(deps).resolve = async (host) => ({
    addresses: [host === HOST ? HERE : FRONT],
    complete: true,
  });
  admin = await setupAdmin(panel.context.app);
  front = await joinNode(panel, admin, "front", FRONT);
  back = await joinNode(panel, admin, "back", BACK);
  await send("POST", "/projects", { name: "shop" });
});

afterEach(async () => {
  await Promise.all([front.close(), back.close()]);
  await panel.context.close();
});

describe("a copy on another server", () => {
  it.each([
    ["from the panel's server to a node", undefined, "front"],
    ["from a node to the panel's server", "front", "main"],
    ["from a node to another", "front", "back"],
  ])("gets what its original has, %s", async (_way, home, node) => {
    await makeRegistry(home);
    await makeCopy(node);
    expect(tagsOf("spare")).toEqual(["v1", "v2"]);
    expect(homeOf("spare")).not.toBe(homeOf("images"));

    const seen = await look();
    expect(seen).toMatchObject({
      role: "original",
      original: { service: "images", node: home ?? null, state: "answering", address: HOST, https: true },
      copies: [
        { service: "spare", node: node === "main" ? null : node, state: "current", sameServer: false },
      ],
    });
    expect({ ...(await look("spare")), places: [] }).toEqual({ ...seen, places: [], role: "copy" });

    zot("images").push("team/site", "v3", { pushedAt: ago(0) });
    await turn();
    expect(tagsOf("spare")).toEqual(["v1", "v2", "v3"]);
    const downloads = (zot("images").images.get("team/site") ?? []).map(({ downloads: count }) => count);
    expect(downloads).toEqual([1, 1, 1]);

    const { deps } = homeOf("spare");
    const source = join(registrySettingsDir(deps.config.dataDir, "shop", "spare"), "source.json");
    expect(statSync(source).mode & 0o777).toBe(0o600);
    expect(Object.keys(JSON.parse(readFileSync(source, "utf8")))).toEqual([HOST]);
  });

  it("never has its password leave its server, nor the panel know it", async () => {
    await makeRegistry();
    const heard: string[] = [];
    const { app } = front.context;
    const real = app.fetch.bind(app);
    app.fetch = async (request, ...rest) => {
      const answer = await real(request, ...rest);
      if (new URL(request.url).pathname.startsWith(COPIES_PATH)) {
        heard.push(await answer.clone().text());
      }
      return answer;
    };
    await makeCopy("front");
    const { deps } = front.context;
    const source = join(registrySettingsDir(deps.config.dataDir, "shop", "spare"), "source.json");
    const { password } = JSON.parse(readFileSync(source, "utf8"))[HOST] as { password: string };
    expect(password.length).toBeGreaterThanOrEqual(20);
    expect(heard.length).toBeGreaterThan(2);
    expect(heard.join()).not.toContain(password);
    expect(JSON.stringify(findService(panel.context.deps.db, "shop", "images"))).not.toContain(password);
  });

  it("is only made where the original can be read, with an address on HTTPS", async () => {
    await makeRegistry(undefined, null);
    const places = async () =>
      (await look()).places.map(({ node, sameServer, obstacle }) => [node, sameServer, obstacle]);
    expect(await places()).toEqual([
      ["main", true, null],
      ["back", false, "no-address"],
      ["front", false, "no-address"],
    ]);
    const refused = await send("POST", copiesOf("images"), { name: "spare", node: "front" });
    expect([refused.status, apiErrorOf(refused).code]).toEqual([409, "registry_no_address"]);

    await answerOn(HOST);
    expect((await places()).map(([, , obstacle]) => obstacle)).toEqual([null, null, null]);
  });

  it("says that it is late when the way to its original is lost, and picks up from there", async () => {
    await makeRegistry();
    await makeCopy("front");
    await answerOn(null);
    zot("images").push("team/site", "v3", { pushedAt: ago(0) });
    await turn();
    expect((await look()).copies).toMatchObject([{ state: "late", problem: "no-address" }]);
    await answerOn(HOST);
    await turn();
    expect((await look()).copies).toMatchObject([{ state: "current", problem: null }]);
    expect(tagsOf("spare")).toEqual(["v1", "v2", "v3"]);
  });

  it("reads its original on another of its addresses when nothing comes on the main one", async () => {
    await makeRegistry(undefined, "images.invalid");
    expect((await send("POST", `${urlOf("images")}/domains`, { host: HOST, port: 5000 })).status).toBe(201);
    await makeCopy("front");
    const read = () => findService(front.context.deps.db, "shop", "spare")?.spec.registry?.copyOf?.url;
    expect(await look()).toMatchObject({
      original: { address: "images.invalid" },
      copies: [{ state: "current", problem: null, versions: 2 }],
    });
    expect([read(), tagsOf("spare")]).toEqual([`https://${HOST}`, ["v1", "v2"]]);

    // It stays on that one.
    zot("images").push("team/site", "v3", { pushedAt: ago(0) });
    await turn();
    expect([read(), tagsOf("spare")]).toEqual([`https://${HOST}`, ["v1", "v2", "v3"]]);

    await answerOn("images.invalid");
    zot("images").push("team/site", "v4", { pushedAt: ago(0) });
    await turn();
    expect((await look()).copies).toMatchObject([
      { state: "late", problem: "unreachable", missing: { versions: 1 } },
    ]);
    await answerOn(HOST);
    await turn();
    expect((await look()).copies).toMatchObject([{ state: "current", problem: null, versions: 4 }]);
  });

  it("does not go from one address to the next for ever when a version comes on none", async () => {
    await makeRegistry();
    const url = `${urlOf("images")}/domains`;
    expect((await send("POST", url, { host: "other.example.com", port: 5000 })).status).toBe(201);
    await makeCopy("front");
    const read = () => findService(front.context.deps.db, "shop", "spare")?.spec.registry?.copyOf?.url;
    const original = zot("images");
    const answer = original.answer.bind(original);
    original.push("team/site", "v3", { pushedAt: ago(0) });
    original.answer = (request) =>
      request.path.endsWith("/manifests/v3") ? { status: 500 } : answer(request);
    const taken = [];
    for (let rounds = 0; rounds < 4; rounds += 1) {
      await turn();
      expect((await look()).copies).toMatchObject([{ state: "late", problem: "failed" }]);
      taken.push(read());
    }
    expect(new Set(taken.slice(1)).size).toBe(1);
    original.answer = answer;
    await turn();
    expect((await look()).copies).toMatchObject([{ state: "current", problem: null, versions: 3 }]);
  });

  it("gives its name to nothing else on another server, and takes none that is taken", async () => {
    await makeRegistry();
    await makeCopy("front");
    for (const node of ["main", "back", "front"]) {
      const taken = await send("POST", copiesOf("images"), { name: "spare", node });
      expect(taken.status, JSON.stringify(taken.body)).toBe(409);
    }
    const nowhere = await send("POST", copiesOf("images"), { name: "other", node: "nowhere" });
    expect(nowhere.status).toBe(404);
  });

  it("leaves its name to others when the answer was lost and nothing was made there", async () => {
    await makeRegistry();
    loseAnswers(front, `${COPIES_PATH}/create`);
    const lost = await send("POST", copiesOf("images"), { name: "spare", node: "front" });
    expect(lost.status).toBe(503);
    expect((await send("POST", copiesOf("images"), { name: "spare" })).status).toBe(409);

    panel.context.advance(10 * 60_000);
    await hearNodes();

    expect((await send("POST", copiesOf("images"), { name: "spare" })).status).toBeLessThan(300);
  });
});

describe("a server that is away", () => {
  it("keeps the account of its copy, and what the copy knew", async () => {
    await makeRegistry();
    await makeCopy("front");
    const accounts = () => {
      const { config } = panel.context.deps;
      return readFileSync(join(registrySettingsDir(config.dataDir, "shop", "images"), "htpasswd"), "utf8");
    };
    const user = `opsifier-copy-${idOf("spare")}`;
    expect(accounts()).toContain(user);

    await front.stop();
    await waitForNode(panel.context, admin, "front", "unreachable");
    zot("images").push("team/site", "v3", { pushedAt: ago(0) });
    await keeperOf(panel.context.deps).run();
    expect(accounts()).toContain(user);
    expect((await look()).copies).toMatchObject([
      { service: "spare", node: "front", state: "late", problem: "silent", versions: null },
    ]);
    const asked = await send("GET", copiesOf("spare"));
    expect([asked.status, apiErrorOf(asked).code]).toEqual([503, "node_unreachable"]);

    await front.restart();
    await waitForNode(panel.context, admin, "front", "connected");
    await turn();
    expect(tagsOf("spare")).toEqual(["v1", "v2", "v3"]);
  });

  it("leaves its registry's copies as they are, and never takes it for deleted", async () => {
    await makeRegistry("front");
    await makeCopy("back");
    await front.stop();
    await waitForNode(panel.context, admin, "front", "unreachable");
    await turn();
    panel.context.advance(9 * DAY);
    back.context.advance(9 * DAY);
    await turn();
    const login = await authPost(panel.context.app, "login", { email: TEST_EMAIL, password: TEST_PASSWORD });
    admin = login.cookie ?? "";
    expect(tagsOf("spare")).toEqual(["v1", "v2"]);
    const seen = await look("spare");
    expect(seen.original).toMatchObject({ service: "images", node: "front", state: "silent" });
    expect(seen.copies).toMatchObject([{ state: "late", problem: "original-silent", versions: 2 }]);
  });
});

describe("a node of another version", () => {
  /** What one that knows nothing of copies answers. */
  const forgetCopies = (engine: TestEngine) =>
    impersonate(engine, (path) =>
      path.startsWith(COPIES_PATH) ? new Response(null, { status: 404 }) : undefined,
    );
  const setVersion = (version: string) => panel.context.deps.db.update(nodes).set({ version }).run();

  it("makes no copy, and says that it needs an update", async () => {
    await makeRegistry();
    forgetCopies(front);
    expect((await look()).places.find(({ node }) => node === "front")).toMatchObject({
      obstacle: "outdated",
    });
    setVersion("0.1.0");
    const refused = await send("POST", copiesOf("images"), { name: "spare", node: "front" });
    expect(apiErrorOf(refused).code).toBe("node_outdated");
    // The name is free again, for one on another server.
    await makeCopy("main");
  });

  it("keeps the copies it has, which wait for it", async () => {
    await makeRegistry();
    await makeCopy("front");
    forgetCopies(front);
    zot("images").push("team/site", "v3", { pushedAt: ago(0) });
    await keeperOf(panel.context.deps).run();
    expect((await look()).copies).toMatchObject([{ state: "late", problem: "outdated", node: "front" }]);
    expect(tagsOf("spare")).toEqual(["v1", "v2"]);
  });
});

describe("what a node is believed about", () => {
  it("is not that one of its registries is a copy of another", async () => {
    await makeRegistry();
    const created = await send<ServiceDetail>("POST", "/projects/shop/registries", {
      name: "stranger",
      node: "front",
    });
    expect(created.status).toBe(201);
    await isAnswering("stranger");
    changeRegistry(front.context.deps, idOf("stranger"), (registry) => ({
      ...registry,
      copyOf: {
        id: idOf("images"),
        projectName: "shop",
        serviceName: "images",
        sealedPassword: registry.sealedPanelPassword,
        passwordHash: registry.panelPasswordHash,
        url: `https://${HOST}`,
        standby: null,
        currentAt: null,
        isNew: false,
        hadPlace: false,
        serving: null,
      },
    }));
    await keeperOf(panel.context.deps).run();
    const record = findService(panel.context.deps.db, "shop", "images");
    expect(record?.spec.registry?.copies).toEqual([]);
    expect((await look()).copies).toEqual([]);
    expect((await look("stranger")).copies).toMatchObject([{ state: "late", problem: "refused" }]);
  });
});

describe("who sees the copies of a registry", () => {
  it("is told of the servers a copy can go to only when they may use them", async () => {
    await makeRegistry();
    await makeCopy("front");
    const viewer = await signInMember(panel.context.app, admin, "view@example.com", [
      { project: "shop", role: "viewer" },
    ]);
    const seen = await look("images", viewer);
    expect(seen.copies).toMatchObject([{ service: "spare", node: "front" }]);
    expect(seen.places.map(({ node }) => node)).toEqual(["main", "front"]);
    const made = await send("POST", copiesOf("images"), { name: "more", node: "back" }, viewer);
    expect(made.status).toBe(403);
    const titles = (await send<ActionPage>("GET", "/actions?limit=100")).body.items.map(({ title }) => title);
    expect(titles).toContain("Create shop/spare, a copy of shop/images");
  });
});
