import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type {
  ActionEntry,
  ActionPage,
  CreatedApiKey,
  RegistryCleanupPreview,
  RegistryCopies,
  ServiceDetail,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  joinNode,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  until,
  waitForNode,
} from "../../../testing/nodes";
import { listNodeServices } from "../../nodes/directory";
import { nodesOf } from "../../nodes/manager";
import { findNodeByName as findNode } from "../../nodes/repo";
import { saveExpiry } from "../../project-expiry/repo";
import { sweepExpiries } from "../../project-expiry/service";
import { findLastMove } from "../../project-move/repo";
import { listServiceDomains } from "../../service-tabs/domains/repo";
import { registrySettingsDir } from "../../services/compile/registry";
import { enqueueDestroy } from "../../services/lifecycle";
import { findService } from "../../services/repo";
import { siteRelaysOf } from "../../site-relay/panel";
import { listSiteRelays, relayedHosts } from "../../site-relay/repo";
import { putSetting } from "../../system/repo";
import { SERVER_IP_KEY } from "../../system/service";
import { installRegistrySimulation, simulatedZotOf } from "../fake";
import { REGISTRY_SERVICES_PASSWORD_CONTEXT, type StoredRegistry } from "../spec";
import { copierOf, stopCopying } from "./copier";
import { keeperOf, stopKeeping } from "./keeper";
import { OPERATIONS, type OperationName } from "./operations";
import { readPairs } from "./pairs";
import { answerAddressesWith, askAddress } from "./source";
import { listSwitches } from "./switches";
import { Switching } from "./switching";

/** A disk with room for any image here, whatever this machine has left. */
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    statfs: async (path: string) => ({ ...(await actual.statfs(path)), bavail: 1e13, bsize: 1 }),
  };
});

// Each of these goes through several servers, some of them many times.
vi.setConfig({ testTimeout: 30_000 });

const DAY = 86_400_000;
const HERE = "192.0.2.1";
const FRONT = "203.0.113.7";
const BACK = "203.0.113.8";
const HOST = "images.example.com";
const MANIFEST = "/v2/team/site/manifests/v1";
const UPLOADS = "/v2/team/site/blobs/uploads/";

type Server = "main" | "front" | "back";

let panel: { context: TestContext; ssh: SimulatedSsh };
let admin: string;
let front: TestEngine;
let back: TestEngine;
/** Of somebody who pushes to the registry, as the panel showed it once. */
let password: string;
let passwordThen: string | null;

const contextOf = (server: Server): TestContext =>
  server === "main" ? panel.context : (server === "front" ? front : back).context;
const urlOf = (name: string) => `/projects/shop/services/${name}`;

const send = <T>(method: string, path: string, body?: unknown, cookie = admin) =>
  call<T>(panel.context.app, `/api/v1${path}`, {
    ...as(cookie),
    method,
    ...(body === undefined ? {} : { body }),
  });

const serverOf = (name: string): Server => {
  const found = (["main", "front", "back"] as const).find(
    (server) => findService(contextOf(server).deps.db, "shop", name) !== undefined,
  );
  if (found === undefined) {
    throw new Error(`There is no service named ${name}`);
  }
  return found;
};
const homeOf = (name: string) => contextOf(serverOf(name));
const serviceOf = (name: string) => findService(homeOf(name).deps.db, "shop", name);
const idOf = (name: string) => serviceOf(name)?.id ?? "";
const registryOf = (name: string) => serviceOf(name)?.spec.registry as StoredRegistry;
const zot = (name: string) => simulatedZotOf(homeOf(name).deps, idOf(name));
const tagsOf = (name: string, image = "team/site") =>
  (zot(name).images.get(image) ?? []).map(({ tag }) => tag).sort();
const digestOf = (name: string, tag: string) =>
  zot(name)
    .images.get("team/site")
    ?.find((one) => one.tag === tag)?.digest;
const addressesOf = (name: string) =>
  listServiceDomains(homeOf(name).deps.db, "shop", name).map(({ host }) => host);
const ago = (days: number) => new Date(panel.context.deps.now() - days * DAY).toISOString();

async function look(name = "images"): Promise<RegistryCopies> {
  const { status, body } = await send<RegistryCopies>("GET", `${urlOf(name)}/registry/copies`);
  expect(status, JSON.stringify(body)).toBe(200);
  return body;
}

const isAnswering = (name: string) =>
  until(
    async () => (await send<{ state: string }>("GET", `${urlOf(name)}/registry`)).body.state,
    (state) => state === "answering",
  );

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

/** On every server, whether it runs or not. Nobody stays signed in for that long. */
async function letDaysGoBy(days: number) {
  for (const { context } of [panel, front, back]) {
    context.advance(days * DAY);
  }
  const login = await authPost(panel.context.app, "login", { email: TEST_EMAIL, password: TEST_PASSWORD });
  admin = login.cookie ?? "";
  await waitForNode(panel.context, admin, "front", "connected");
  await hearNodes();
}

/** What happens every five minutes, until each copy has done what comes of it. */
async function turn(...names: string[]) {
  await keeperOf(panel.context.deps).run();
  await Promise.all(names.map((name) => copierOf(homeOf(name).deps).settled(idOf(name))));
}

async function makeRegistry(server: Server, host: string | null = HOST) {
  const created = await send<ServiceDetail>("POST", "/projects/shop/registries", {
    name: "images",
    ...(server === "main" ? {} : { node: server }),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  await isAnswering("images");
  const url = `${urlOf("images")}/domains`;
  for (const { id } of (await send<{ domains: Array<{ id: string }> }>("GET", url)).body.domains) {
    await send("DELETE", `${url}/${id}`);
  }
  if (host !== null) {
    expect((await send("POST", url, { host, port: 5000 })).status).toBe(201);
  }
  await hearNodes();
  const access = await send<{ password: string }>("POST", `${urlOf("images")}/registry/accesses`, {
    name: "ci",
    level: "push",
    images: ["team/*"],
    expiresAt: null,
  });
  expect(access.status, JSON.stringify(access.body)).toBe(201);
  password = access.body.password;
  const opened = { project: null, images: ["team/*"] };
  const shared = await send("PUT", `${urlOf("images")}/registry/projects`, opened);
  expect(shared.status, JSON.stringify(shared.body)).toBe(200);
  passwordThen = servicesPassword("images");
  zot("images").push("team/site", "v1", { pushedAt: ago(9) });
  zot("images").push("team/site", "v2", { pushedAt: ago(1) });
}

async function makeCopy(server: Server, name = "spare") {
  const made = await send<RegistryCopies>("POST", `${urlOf("images")}/registry/copies`, {
    name,
    node: server,
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  await isAnswering(name);
  await turn(name);
}

/** Somebody at the address, with the password they were given at the start. */
async function atAddress(method: "GET" | "HEAD" | "POST", path: string, user = "ci") {
  // Only what reads is asked by the panel itself: for the rest, whoever answers there is found by it.
  if (method !== "POST") {
    const question = { host: HOST, path, method, as: { user, password } };
    return (await askAddress(panel.context.deps, question))?.status ?? null;
  }
  const answering = whoAnswers();
  return answering === null ? null : pushTo(answering, path, user);
}

const pushTo = (name: string, path = UPLOADS, user = "ci") =>
  zot(name).answer({
    method: "POST",
    path,
    headers: { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}` },
    body: "",
  }).status;

/** The registry that the address leads to from this panel's server. */
function whoAnswers(): string | null {
  const { db } = panel.context.deps;
  const names = ["images", "spare", "third"].filter((name) =>
    (["main", "front", "back"] as const).some(
      (server) => findService(contextOf(server).deps.db, "shop", name) !== undefined,
    ),
  );
  const passed = listSiteRelays(db).find(({ host }) => host === HOST);
  if (passed !== undefined) {
    return names.find((name) => idOf(name) === passed.serviceId) ?? null;
  }
  return (
    names.find((name) => serverOf(name) === "main" && addressesOf(name).includes(HOST)) ??
    names.find((name) => addressesOf(name).includes(HOST)) ??
    null
  );
}

const canPull = async () => (await atAddress("HEAD", MANIFEST)) === 200;
const canPush = async () => (await atAddress("POST", UPLOADS)) === 202;

/** What the panel asks a registry about this takes as long to get there. */
function delay(name: string, about: string, ms: number) {
  const { docker } = homeOf(name);
  const converse = docker.execConversation;
  docker.execConversation = (options) => {
    const conversation = converse?.(options);
    return conversation === undefined || !options.command.includes(`shop_${name}`)
      ? conversation
      : {
          heard: (piece, io) => {
            const isAbout = piece.toString("latin1").includes(about);
            setTimeout(() => conversation.heard(piece, io), isAbout ? ms : 0);
          },
        };
  };
}

/** Its own server deletes it, which knows of no switch. This panel has heard of it by the end. */
async function destroyOnItsNode(name: string) {
  const { deps } = homeOf(name);
  enqueueDestroy(deps, { projectName: "shop", serviceName: name }, name, undefined);
  await until(
    () => Promise.resolve(findService(deps.db, "shop", name)),
    (service) => service === undefined,
  );
  await hearNodes();
}

const finished = (id: string) =>
  until(
    async () => (await send<ActionEntry>("GET", `/actions/${id}`)).body,
    ({ status }) => !["queued", "running"].includes(status),
    20_000,
  );

const askSwitch = (name = "spare", body: object = {}, cookie = admin) =>
  send<ActionEntry>("POST", `${urlOf(name)}/registry/copy/switch`, { confirm: name, ...body }, cookie);

async function switchTo(name = "spare", body: object = {}): Promise<ActionEntry> {
  const asked = await askSwitch(name, body);
  expect(asked.status, JSON.stringify(asked.body)).toBe(202);
  return finished(asked.body.id);
}

const activity = async () =>
  (await send<ActionPage>("GET", "/actions?limit=100")).body.items.filter(
    ({ type }) => type === "registry.switch",
  );

/** What the services of the panel sign in to a registry with, as its own server keeps it. */
function servicesPassword(name: string): string | null {
  const { services } = registryOf(name);
  return services === null
    ? null
    : contextOf(serverOf(name)).deps.secrets.unseal(
        services.sealedPassword,
        REGISTRY_SERVICES_PASSWORD_CONTEXT,
      );
}

/** Where a copy has the password it reads its original with. */
const passwordFileOf = (name: string): string =>
  join(registrySettingsDir(homeOf(name).deps.config.dataDir, "shop", name), "source.json");

/** One registry answers at the address and takes pushes, and the other is a closed copy of it. */
async function expectOne(original: string, copy: string) {
  expect(whoAnswers()).toBe(original);
  expect([await canPull(), await canPush()]).toEqual([true, true]);
  expect(addressesOf(original)).toEqual([HOST]);
  expect(addressesOf(copy)).toEqual([]);
  expect(registryOf(original)).toMatchObject({ copyOf: null, heldUntil: null });
  expect(registryOf(original).accesses.map(({ name }) => name)).toEqual(["ci"]);
  // Its services have nothing to change either: what is open to them, and what they sign in with.
  expect(registryOf(original).shares).toMatchObject([{ project: null, images: ["team/*"] }]);
  expect(servicesPassword(original)).toBe(passwordThen);
  expect(registryOf(copy)).toMatchObject({
    accesses: [],
    shares: [],
    services: null,
    copies: [],
    copyOf: { id: idOf(original), serving: null },
  });
  const { db } = panel.context.deps;
  expect(readPairs(db)).toEqual(new Map([[idOf(copy), idOf(original)]]));
  expect(listSwitches(db)).toEqual([]);
  // The panel's own list of what its nodes have says so already, without waiting to be read again.
  for (const name of [original, copy].filter((one) => serverOf(one) !== "main")) {
    const listed = JSON.stringify(listNodeServices(db).filter(({ serviceId }) => serviceId === idOf(name)));
    expect([name, listed.includes(HOST)]).toEqual([name, name === original]);
  }
  expect(existsSync(passwordFileOf(original))).toBe(false);
}

beforeEach(async () => {
  panel = await startPanel();
  const { deps } = panel.context;
  putSetting(deps.db, SERVER_IP_KEY, HERE, new Date());
  siteRelaysOf(deps).resolve = async (host) => ({
    addresses: [host === HOST ? HERE : host === BACK ? BACK : FRONT],
    complete: true,
  });
  admin = await setupAdmin(panel.context.app);
  front = await joinNode(panel, admin, "front", FRONT);
  back = await joinNode(panel, admin, "back", BACK);
  await send("POST", "/projects", { name: "shop" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([front.close(), back.close()]);
  await panel.context.close();
});

const WAYS: Array<[string, Server, Server]> = [
  ["from the panel's server to a node", "main", "front"],
  ["from a node to the panel's server", "front", "main"],
  ["from a node to another", "front", "back"],
  ["on the panel's own server", "main", "main"],
  ["on one node", "front", "front"],
];

describe("a copy that takes the place of its original", () => {
  it.each(WAYS)("answers on its address with the same passwords, %s", async (_way, home, place) => {
    await makeRegistry(home);
    await makeCopy(place);
    // What was pushed since the last round is there as well.
    zot("images").push("team/site", "v3", { pushedAt: ago(0) });
    zot("images").push("team/other", "v1", { pushedAt: ago(0) });
    const action = await switchTo();
    expect(action, JSON.stringify(action)).toMatchObject({ status: "succeeded", serviceName: "spare" });

    await expectOne("spare", "images");
    expect([tagsOf("spare"), tagsOf("spare", "team/other")]).toEqual([["v1", "v2", "v3"], ["v1"]]);
    expect(await look("spare")).toMatchObject({
      role: "original",
      original: {
        service: "spare",
        node: place === "main" ? null : place,
        state: "answering",
        address: HOST,
      },
      copies: [{ service: "images", node: home === "main" ? null : home }],
      switching: null,
    });

    // The one that was left goes on as its copy, from what it had.
    zot("spare").push("team/site", "v4", { pushedAt: ago(0) });
    await turn("images");
    expect(tagsOf("images")).toEqual(["v1", "v2", "v3", "v4"]);
    expect((await look()).copies).toMatchObject([{ service: "images", state: "current", onlyHereTotal: 0 }]);

    // And can have its place back the same way.
    expect((await switchTo("images")).status).toBe("succeeded");
    await expectOne("images", "spare");
  });

  it.each([
    ["", 0],
    [", even when a large one is still under way", 3500],
  ])("has all of each version first, however sure it was of it%s", async (_also, ms) => {
    await makeRegistry("main");
    zot("images").push("team/site", "v3", { pushedAt: ago(0), arch: ["amd64", "arm64"], attested: true });
    await makeCopy("front");
    const { manifests } = zot("spare").contentsOf("team/site");
    const all = [...manifests.keys()].sort();
    const list =
      zot("spare")
        .images.get("team/site")
        ?.find(({ tag }) => tag === "v3")?.digest ?? "";
    const named = JSON.parse(manifests.get(list)?.text ?? "") as { manifests: Array<{ digest: string }> };
    const lost = named.manifests[1]?.digest ?? "";
    expect(manifests.delete(lost)).toBe(true);
    await turn("spare");
    expect(manifests.has(lost)).toBe(false);

    if (ms > 0) {
      // Longer than one look at how far the copy is waits for it.
      const large = zot("images").push("team/site", "large", { pushedAt: ago(0), bytes: 4_000_000_000 });
      all.push(large.digest);
      delay("spare", "/manifests/large", ms);
      await keeperOf(panel.context.deps).run();
    }
    expect((await switchTo()).status).toBe("succeeded");
    expect([...manifests.keys()].sort()).toEqual(all.sort());
    await expectOne("spare", "images");
  });

  it("no longer has the password it read the other with, which then has one of its own", async () => {
    await makeRegistry("main");
    await makeCopy("front");
    expect(statSync(passwordFileOf("spare")).mode & 0o777).toBe(0o600);
    expect((await switchTo()).status).toBe("succeeded");
    await expectOne("spare", "images");
    await turn("images");
    expect(statSync(passwordFileOf("images")).mode & 0o777).toBe(0o600);
    await expectOne("spare", "images");
  });

  it("can be pulled from all along, and pushed to again as soon as it is done", async () => {
    await makeRegistry("main");
    await makeCopy("front");
    const seen: Array<[string, boolean, boolean]> = [];
    for (const name of ["settle", "serve", "assign", "promote", "demote"] as const) {
      const { run } = OPERATIONS[name];
      vi.spyOn(OPERATIONS[name], "run").mockImplementation((async (deps: never, input: never) => {
        seen.push([name, await canPull(), await canPush()]);
        return (run as (...args: unknown[]) => unknown)(deps, input);
      }) as never);
    }
    expect((await switchTo()).status).toBe("succeeded");
    expect(seen.map(([, pull]) => pull)).not.toContain(false);
    expect(seen.map(([name, , push]) => [name, push])).toEqual([
      ["settle", true],
      ["settle", false],
      ["serve", false],
      ["assign", false],
      ["promote", false],
      ["demote", true],
    ]);
  });

  it("goes by the dates of what it copied, and not by the day it did", async () => {
    await makeRegistry("main");
    zot("images").push("team/site", "old", { pushedAt: ago(200), downloads: 4, downloadedAt: ago(40) });
    await makeCopy("front");
    const read = async (name: string) => {
      const url = `${urlOf(name)}/registry`;
      const { tags } = (
        await send<{ tags: Array<{ tag: string; pushedAt: string }> }>("GET", `${url}/image?name=team/site`)
      ).body;
      const { images } = (await send<{ images: Array<{ pushedAt: string }> }>("GET", `${url}/images`)).body;
      const { lastPushedAt } = (await send<{ lastPushedAt: string }>("GET", url)).body;
      return {
        tags: tags.map(({ tag, pushedAt }) => [tag, pushedAt]),
        images: images.map(({ pushedAt }) => pushedAt),
        lastPushedAt,
      };
    };
    const before = await read("images");
    expect(before.tags.map(([tag]) => tag)).toEqual(["v2", "v1", "old"]);
    expect((await switchTo()).status).toBe("succeeded");
    expect(await read("spare")).toEqual(before);

    // The rules by which versions leave go by them too.
    const rules = { rules: [{ images: "*", tags: "*", keep: { type: "days", days: 30 } }] };
    const preview = await until(
      async () =>
        (
          await send<RegistryCleanupPreview>("POST", `${urlOf("spare")}/registry/cleanup/preview`, {
            downloadedDays: 0,
            ...rules,
          })
        ).body,
      ({ status }) => status === "ready",
    );
    expect(preview).toMatchObject({ leaving: [{ image: "team/site", tag: "old", pushedAt: ago(200) }] });

    // So do those of the next copy.
    await turn("images");
    expect((await switchTo("images")).status).toBe("succeeded");
    expect(await read("images")).toEqual(before);
  });

  it("takes the other copies along", async () => {
    await makeRegistry("main");
    await makeCopy("front");
    await makeCopy("back", "third");
    expect((await switchTo()).status).toBe("succeeded");
    zot("spare").push("team/site", "v3", { pushedAt: ago(0) });
    await turn("images", "third");
    expect([tagsOf("images"), tagsOf("third")]).toEqual([
      ["v1", "v2", "v3"],
      ["v1", "v2", "v3"],
    ]);
    const { original, copies } = await look("third");
    expect(original.service).toBe("spare");
    expect(copies.map(({ service, state }) => [service, state])).toEqual([
      ["images", "current"],
      ["third", "current"],
    ]);
  });

  it("goes on with the others where they are, also with a tag they were behind with", async () => {
    await makeRegistry("main");
    zot("images").push("team/site", "dev", { pushedAt: ago(5) });
    await makeCopy("front");
    await makeCopy("back", "third");
    // Sent before the last one was copied there, and it does not come to that copy.
    const dev = zot("images").push("team/site", "dev", { pushedAt: ago(0.5) }).digest;
    const third = zot("third");
    const answer = third.answer.bind(third);
    third.answer = (request) => (request.path.endsWith("/manifests/dev") ? { status: 500 } : answer(request));
    await turn("spare", "third");
    expect([digestOf("spare", "dev") === dev, digestOf("third", "dev") === dev]).toEqual([true, false]);
    expect((await switchTo()).status).toBe("succeeded");
    third.answer = answer;
    await turn("third");
    expect(digestOf("third", "dev")).toBe(dev);
    const { copies } = await look("spare");
    expect(copies.find(({ service }) => service === "third")).toMatchObject({
      state: "current",
      onlyHereTotal: 0,
    });
  });

  it("has the others let go of what had left the one before, all the same", async () => {
    await makeRegistry("main");
    zot("images").push("team/site", "old", { pushedAt: ago(9) });
    await makeCopy("front");
    await makeCopy("back", "third");
    const old = { image: "team/site", tag: "old", confirm: "old" };
    expect((await send("DELETE", `${urlOf("images")}/registry/tags`, old)).status).toBe(200);
    await turn("spare", "third");
    // The server of the last one is away on the day it would have let go of it.
    await back.stop();
    await waitForNode(panel.context, admin, "back", "unreachable");
    await letDaysGoBy(8);
    await turn("spare");
    expect([tagsOf("spare"), tagsOf("third")]).toEqual([
      ["v1", "v2"],
      ["old", "v1", "v2"],
    ]);
    await back.restart();
    await waitForNode(panel.context, admin, "back", "connected");
    await hearNodes();
    expect((await switchTo()).status).toBe("succeeded");
    await turn("third");
    expect(tagsOf("third")).toEqual(["v1", "v2"]);
    const { copies } = await look("spare");
    expect(copies.find(({ service }) => service === "third")).toMatchObject({
      state: "current",
      onlyHereTotal: 0,
    });
  });

  it("asks for the name of the copy, and for a maintainer who is signed in", async () => {
    await makeRegistry("main");
    await makeCopy("front");
    const wrong = await askSwitch("spare", { confirm: "images" });
    expect([wrong.status, apiErrorOf(wrong).code]).toEqual([409, "confirmation_mismatch"]);
    const notOne = await askSwitch("images");
    expect([notOne.status, apiErrorOf(notOne).code]).toEqual([409, "registry_not_copy"]);
    const operator = await signInMember(panel.context.app, admin, "operator@example.com", [
      { project: "shop", role: "operator" },
    ]);
    expect((await askSwitch("spare", {}, operator)).status).toBe(403);
    const key = await send<CreatedApiKey>("POST", "/me/api-keys", { name: "program", level: "write" });
    const byKey = await call(panel.context.app, `/api/v1${urlOf("spare")}/registry/copy/switch`, {
      method: "POST",
      headers: { authorization: `Bearer ${key.body.token}` },
      body: { confirm: "spare" },
    });
    expect(byKey.status).toBe(403);
    await expectOne("images", "spare");
  });
});

/** Stands for the panel stopping right before or after something it has a server do, the n-th time it does. */
function stopAt(name: OperationName | "refresh", when: "before" | "after", nth = 1): void {
  const { db } = panel.context.deps;
  let count = 0;
  const wrap =
    (run: (...args: unknown[]) => unknown) =>
    async (...args: unknown[]) => {
      // What comes before the switch is written down is not a part of it.
      count += listSwitches(db).length === 0 ? 0 : 1;
      if (count >= nth && when === "before") {
        throw new Error("The panel stopped.");
      }
      const answer = await run(...args);
      if (count >= nth) {
        throw new Error("The panel stopped.");
      }
      return answer;
    };
  // Nothing is left to put anything back.
  vi.spyOn(Switching.prototype, "run").mockImplementation(function (this: Switching) {
    return this.carryOut();
  });
  if (name === "refresh") {
    const relays = siteRelaysOf(panel.context.deps);
    const refresh = relays.refresh.bind(relays);
    vi.spyOn(relays, "refresh").mockImplementation(wrap(refresh) as never);
  } else {
    const { run } = OPERATIONS[name];
    vi.spyOn(OPERATIONS[name], "run").mockImplementation(wrap(run as never) as never);
  }
}

type Cut = [name: OperationName | "refresh", when: "before" | "after", nth?: number];

const EARLY: Cut[] = [
  ["settle", "after"],
  ["hold", "before"],
  ["hold", "after"],
  ["settle", "after", 2],
  ["serve", "before"],
  ["serve", "after"],
];
const PASSING: Cut[] = [
  ["assign", "before"],
  ["assign", "after"],
  ["refresh", "before"],
  ["refresh", "after"],
];
const LATE: Cut[] = [
  ["promote", "before"],
  ["promote", "after"],
  // The third time, it is the one that has the place now that takes pushes again.
  ["hold", "before", 3],
  ["hold", "after", 3],
  ["demote", "before"],
  ["demote", "after"],
];

describe("a panel that stops in the middle of it", () => {
  it.each<[string, Server, Server, Cut[]]>([
    ["from the panel's server to a node", "main", "front", [...EARLY, ...PASSING, ...LATE]],
    ["from a node to the panel's server", "front", "main", [["refresh", "before"], ...LATE]],
    ["from a node to another", "front", "back", [...PASSING, ...LATE]],
    ["on the panel's own server", "main", "main", [["refresh", "before"], ...LATE]],
    ["on one node", "front", "front", [...PASSING, ...LATE]],
  ])(
    "leaves one registry in place, open to all it lets in, %s",
    async (_way, home, place, cuts) => {
      await makeRegistry(home);
      await makeCopy(place);
      let [original, copy] = ["images", "spare"];
      for (const cut of cuts) {
        const [name, when, nth] = cut;
        const where = `${when} ${name} ${nth ?? 1}, from ${original}`;
        stopAt(name, when, nth);
        const action = await switchTo(copy);
        vi.restoreAllMocks();
        const isInPlace = LATE.includes(cut);
        const wasReached = action.status === "failed";
        if (!wasReached) {
          // Nothing is asked of a proxy that has nothing to pass on.
          expect([where, name]).toEqual([where, "refresh"]);
        }
        expect([where, await canPull()]).toEqual([where, true]);

        // The next one to start knows only what was written down.
        stopKeeping(panel.context.deps);
        await turn("images", "spare");
        if (isInPlace || !wasReached) {
          [original, copy] = [copy, original];
        }
        await expectOne(original, copy);
        zot(original).push("team/site", `after-${name}-${when}-${nth ?? 1}`, { pushedAt: ago(0) });
        await turn("images", "spare");
        expect([where, (await look()).copies.map(({ state }) => state)]).toEqual([where, ["current"]]);
        expect([where, tagsOf(copy)]).toEqual([where, tagsOf(original)]);
      }
      const titles = (await activity()).map(({ title }) => title);
      expect(titles.some((title) => title.startsWith("Finish putting"))).toBe(true);
    },
    120_000,
  );
});

describe("a switch that can't be done", () => {
  it("puts everything back when the copy does not answer on the address", async () => {
    await makeRegistry("main");
    await makeCopy("front");
    answerAddressesWith(panel.context.deps, async () => ({ status: 502, digest: null }));
    const action = await switchTo();
    installRegistrySimulation(panel.context.deps);
    expect(action).toMatchObject({
      status: "failed",
      error: "shop/spare does not answer on images.example.com.",
    });
    await expectOne("images", "spare");
    await turn("spare");
    expect((await look()).copies).toMatchObject([{ state: "current" }]);
    expect((await switchTo()).status).toBe("succeeded");
  });

  it("puts everything back when somebody calls it off", async () => {
    await makeRegistry("front");
    await makeCopy("back");
    const { run } = OPERATIONS.serve;
    vi.spyOn(OPERATIONS.serve, "run").mockImplementation(async (deps, input) => {
      const { items } = (await send<ActionPage>("GET", "/actions?limit=100")).body;
      const id = items.find(({ status }) => status === "running")?.id;
      expect((await send("POST", `/actions/${id}/cancel`)).status).toBeLessThan(300);
      return run(deps, input);
    });
    expect((await switchTo()).status).toBe("cancelled");
    await expectOne("images", "spare");
  });

  it("leaves the place to the original when the copy's server goes at the last moment", async () => {
    await makeRegistry("main");
    await makeCopy("front");
    const { run } = OPERATIONS.promote;
    vi.spyOn(OPERATIONS.promote, "run").mockImplementation(async (deps, input) => {
      void front.stop();
      await new Promise((resolve) => setTimeout(resolve, 50));
      return run(deps, input);
    });
    const action = await switchTo();
    expect(action.status).toBe("failed");
    expect(action.error).toContain("has its place as before");
    expect(whoAnswers()).toBe("images");
    expect([await canPull(), await canPush()]).toEqual([true, true]);

    await front.restart();
    await waitForNode(panel.context, admin, "front", "connected");
    await hearNodes();
    await turn("spare");
    await expectOne("images", "spare");
  });

  it("takes nothing in a copy that has the place before the panel has heard that it does", async () => {
    await makeRegistry("main");
    await makeCopy("front");
    const { run } = OPERATIONS.promote;
    const pushes: number[] = [];
    vi.spyOn(OPERATIONS.promote, "run").mockImplementation(async (deps, input) => {
      const answer = await run(deps, input);
      expect(registryOf("spare").copyOf).toBeNull();
      pushes.push(pushTo("spare"));
      // It did what it was asked, and nobody will know.
      void front.stop();
      await new Promise((resolve) => setTimeout(resolve, 50));
      return answer;
    });
    const action = await switchTo();
    expect(pushes).toEqual([403]);
    expect(action.status).toBe("failed");
    expect(action.error).toContain("has its place as before");
    expect([whoAnswers(), await canPull(), await canPush()]).toEqual(["images", true, true]);

    await front.restart();
    await waitForNode(panel.context, admin, "front", "connected");
    await hearNodes();
    await turn("spare");
    await expectOne("images", "spare");
  });

  it("goes on by itself when the copy's server goes before it takes pushes again", async () => {
    await makeRegistry("main");
    await makeCopy("front");
    const spare = idOf("spare");
    const { run } = OPERATIONS.hold;
    vi.spyOn(OPERATIONS.hold, "run").mockImplementation(async (deps, input) => {
      if (input.id === spare) {
        void front.stop();
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return run(deps, input);
    });
    const action = await switchTo();
    vi.restoreAllMocks();
    expect(action.status).toBe("failed");
    expect(action.error).toContain("This is finished as soon as it is back.");
    expect(listSwitches(panel.context.deps.db)).toMatchObject([{ step: "admit" }]);
    await turn("images");
    expect(whoAnswers()).toBe("spare");

    await front.restart();
    await waitForNode(panel.context, admin, "front", "connected");
    await hearNodes();
    await turn("images");
    await expectOne("spare", "images");
  });

  it("says at once what is surely in the way", async () => {
    await makeRegistry("front");
    await makeCopy("main");
    const { deps } = panel.context;
    const relays = siteRelaysOf(deps);
    relays.resolve = async (host) => ({ addresses: [host === BACK ? BACK : FRONT], complete: true });
    const straight = await askSwitch();
    expect([straight.status, apiErrorOf(straight).code]).toEqual([409, "registry_leads_elsewhere"]);
    relays.resolve = async (host) => ({ addresses: [host === HOST ? HERE : FRONT], complete: true });

    vi.spyOn(OPERATIONS.settle, "run").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      throw new Error("Not now.");
    });
    const [first, second] = [await askSwitch(), await askSwitch()];
    expect([first.status, second.status, apiErrorOf(second).code]).toEqual([202, 409, "registry_switching"]);
    expect((await look()).switching).toBe(first.body.id);
    const another = await send("POST", `${urlOf("images")}/registry/copies`, { name: "third", node: "back" });
    expect([another.status, apiErrorOf(another).code]).toEqual([409, "registry_switching"]);
    const move = await send("POST", "/projects/shop/move", {
      from: "front",
      to: "back",
      confirm: "shop",
      privateNetwork: false,
    });
    expect([move.status, apiErrorOf(move).code]).toEqual([409, "registry_switching"]);
    expect(findLastMove(deps.db, "shop")).toBeUndefined();
    expect((await finished(first.body.id)).status).toBe("failed");
    await expectOne("images", "spare");
  });

  it("lets nothing be changed meanwhile that would be lost", async () => {
    await makeRegistry("main");
    await makeCopy("front");
    const refused: Array<[string, number, string]> = [];
    const { run } = OPERATIONS.serve;
    vi.spyOn(OPERATIONS.serve, "run").mockImplementation(async (deps, input) => {
      const url = urlOf("images");
      const access = { name: "late", level: "pull", images: ["*"], expiresAt: null };
      for (const [method, path, body] of [
        ["POST", `${url}/registry/accesses`, access],
        ["DELETE", `${url}/registry/tags`, { image: "team/site", tag: "v1", confirm: "v1" }],
        ["POST", `${url}/domains`, { host: "other.example.com", port: 5000 }],
      ] as const) {
        const answer = await send(method, path, body);
        refused.push([path.slice(url.length), answer.status, apiErrorOf(answer).code]);
      }
      return run(deps, input);
    });
    expect((await switchTo()).status).toBe("succeeded");
    expect(refused).toEqual([
      ["/registry/accesses", 409, "registry_switching"],
      ["/registry/tags", 409, "registry_switching"],
      ["/domains", 409, "registry_switching"],
    ]);
  });

  it.each(["serve", "promote"] as const)(
    "lets neither of the two go away meanwhile, nor what holds them (%s)",
    async (moment) => {
      await makeRegistry("main");
      await makeCopy("front");
      const { deps } = panel.context;
      const answers: Array<[string, number]> = [];
      const { run } = OPERATIONS[moment];
      const meanwhile = async (...args: unknown[]) => {
        for (const [path, confirm] of [
          [urlOf("images"), "images"],
          [urlOf("spare"), "spare"],
          ["/nodes/front", "front"],
          ["/projects/shop", "shop"],
        ] as const) {
          const answer = await send("DELETE", path, { confirm });
          answers.push([apiErrorOf(answer).code, answer.status]);
        }
        // Nor does its date take either of them.
        const expiresAt = new Date(deps.now() - 1000);
        saveExpiry(deps.db, "shop", { expiresAt, deleteVolumes: true }, expiresAt);
        await sweepExpiries(deps);
        saveExpiry(deps.db, "shop", null, expiresAt);
        return (run as (...all: unknown[]) => unknown)(...args);
      };
      vi.spyOn(OPERATIONS[moment], "run").mockImplementation(meanwhile as never);
      expect((await switchTo()).status).toBe("succeeded");
      expect(answers).toEqual([
        ["registry_switching", 409],
        ["registry_switching", 409],
        ["registry_switching", 409],
        ["project_not_empty", 409],
      ]);
      const { items } = (await send<ActionPage>("GET", "/actions?limit=100")).body;
      expect(items.filter(({ type }) => type.endsWith(".destroy"))).toEqual([]);
      await expectOne("spare", "images");

      // Once it is over, the one without the place can go.
      expect((await send("DELETE", urlOf("images"), { confirm: "images" })).status).toBe(202);
    },
  );

  it.each<[string, Server, Server]>([
    ["from the panel's server to a node", "main", "front"],
    ["from a node to another", "front", "back"],
    ["on one node", "front", "front"],
  ])("gives the place back when the copy is gone all the same, %s", async (_way, home, place) => {
    await makeRegistry(home);
    await makeCopy(place);
    stopAt("promote", "before");
    expect((await switchTo()).status).toBe("failed");
    vi.restoreAllMocks();
    await destroyOnItsNode("spare");
    stopKeeping(panel.context.deps);
    await turn("images");

    expect([whoAnswers(), await canPull(), await canPush()]).toEqual(["images", true, true]);
    expect(addressesOf("images")).toEqual([HOST]);
    expect(registryOf("images")).toMatchObject({ copyOf: null, heldUntil: null });
    expect(listSwitches(panel.context.deps.db)).toEqual([]);
    expect(await look()).toMatchObject({ role: "original", copies: [], switching: null });
    expect((await activity()).map(({ title }) => title)).toContain(
      "Put shop/images back in its place: shop/spare is not there any more",
    );
  });

  it("gives the place back at once when the copy goes right before it has it", async () => {
    await makeRegistry("main");
    await makeCopy("front");
    const { deps } = panel.context;
    answerAddressesWith(deps, async ({ path }) => {
      const digest = digestOf("spare", path.split("/").at(-1) ?? "") ?? null;
      await destroyOnItsNode("spare");
      installRegistrySimulation(deps);
      return { status: 200, digest };
    });
    const action = await switchTo();
    expect(action).toMatchObject({ status: "failed", error: "shop/spare is not there any more." });
    expect([whoAnswers(), await canPull(), await canPush()]).toEqual(["images", true, true]);
    expect(listSwitches(deps.db)).toEqual([]);
  });

  it("tells both nodes that the name leads to the panel's server meanwhile", async () => {
    await makeRegistry("front");
    await makeCopy("back");
    const heard: unknown[] = [];
    const { run } = OPERATIONS.assign;
    vi.spyOn(OPERATIONS.assign, "run").mockImplementation(async (deps, input) => {
      const { db } = panel.context.deps;
      heard.push(...["front", "back"].map((name) => relayedHosts(db, findNode(db, name)?.id ?? "")));
      return run(deps, input);
    });
    expect((await switchTo()).status).toBe("succeeded");
    const told = [{ host: HOST, wildcard: false, direct: false }];
    expect(heard).toEqual([told, told]);
  });
});

/** The server of the first registry goes, and a copy takes the place without asking it for anything. */
async function loseFrontTo(name = "spare") {
  await front.stop();
  await waitForNode(panel.context, admin, "front", "unreachable");
  expect(await switchTo(name, { withoutOriginal: true })).toMatchObject({ status: "succeeded" });
}

async function bringFrontBack(...copies: string[]) {
  await front.restart();
  await waitForNode(panel.context, admin, "front", "connected");
  await hearNodes();
  await turn(...copies);
  await turn(...copies);
}

describe("an original that is lost", () => {
  it("is replaced by what the copy has, once somebody says so, and is its copy when it comes back", async () => {
    await makeRegistry("front");
    await makeCopy("back");
    zot("images").push("team/site", "late", { pushedAt: ago(0) });
    await front.stop();
    await waitForNode(panel.context, admin, "front", "unreachable");
    const careful = await askSwitch();
    expect([careful.status, apiErrorOf(careful).code]).toEqual([409, "registry_original_silent"]);

    expect(await switchTo("spare", { withoutOriginal: true })).toMatchObject({ status: "succeeded" });
    expect(whoAnswers()).toBe("spare");
    expect([await canPull(), await canPush()]).toEqual([true, true]);
    zot("spare").push("team/site", "v3", { pushedAt: ago(0) });

    await front.restart();
    await waitForNode(panel.context, admin, "front", "connected");
    await hearNodes();
    expect(whoAnswers()).toBe("spare");
    await turn("images");
    await turn("images");
    await expectOne("spare", "images");
    expect(tagsOf("images")).toEqual(["late", "v1", "v2", "v3"]);
    expect((await look()).copies).toMatchObject([
      { state: "current", onlyHereTotal: 1, onlyHere: [{ image: "team/site", tag: "late" }] },
    ]);
    expect((await activity())[0]?.title).toBe("Make shop/images a copy of shop/spare, which has its place");
  });

  it("keeps what was sent to it last under a tag the other one has as well, until that is deleted", async () => {
    await makeRegistry("front");
    zot("images").push("team/site", "dev", { pushedAt: ago(5) });
    zot("images").push("team/site", "next", { pushedAt: ago(5) });
    await makeCopy("back");
    const dev = zot("images").push("team/site", "dev", { pushedAt: ago(0.5) }).digest;
    zot("images").push("team/site", "next", { pushedAt: ago(0.5) });
    await loseFrontTo("spare");
    // Somebody has sent this one again since.
    const next = zot("spare").push("team/site", "next", { pushedAt: ago(-0.01) }).digest;
    await bringFrontBack("images");
    const expected = {
      state: "current",
      missing: { versions: 0, bytes: 0 },
      onlyHereTotal: 1,
      onlyHereDiffering: 1,
      onlyHere: [{ image: "team/site", tag: "dev", pushedAt: ago(0.5), differs: true }],
    };
    expect([digestOf("images", "dev"), digestOf("images", "next")]).toEqual([dev, next]);
    expect((await look()).copies).toMatchObject([expected]);

    stopCopying(front.context.deps);
    await turn("images");
    expect(digestOf("images", "dev")).toBe(dev);
    expect((await look()).copies).toMatchObject([expected]);

    const version = { image: "team/site", tag: "dev", confirm: "dev" };
    expect((await send("DELETE", `${urlOf("images")}/registry/tags`, version)).status).toBe(200);
    await turn("images");
    expect(digestOf("images", "dev")).toBe(digestOf("spare", "dev"));
    expect((await look()).copies).toMatchObject([{ state: "current", onlyHereTotal: 0 }]);
  });

  it("says what changes under such a tag before it has its place back", async () => {
    await makeRegistry("front");
    zot("images").push("team/site", "dev", { pushedAt: ago(5) });
    await makeCopy("back");
    const dev = zot("images").push("team/site", "dev", { pushedAt: ago(0) }).digest;
    await loseFrontTo("spare");
    await bringFrontBack("images");
    // Its server has just started again, and knows nothing of the two yet.
    stopCopying(front.context.deps);
    const { id, status } = await switchTo("images");
    expect(status).toBe("succeeded");
    const { log } = (await send<{ log: string }>("GET", `/actions/${id}`)).body;
    expect(log).toContain("Under team/site:dev, shop/images has another version than shop/spare.");
    await expectOne("images", "spare");
    await turn("spare");
    expect([digestOf("images", "dev"), digestOf("spare", "dev")]).toEqual([dev, dev]);
    expect((await look()).copies).toMatchObject([{ state: "current", onlyHereTotal: 0 }]);
  });

  it("keeps what was sent to it since it was a copy itself, of which its file says nothing", async () => {
    await makeRegistry("front");
    await makeCopy("back");
    expect((await switchTo("spare")).status).toBe("succeeded");
    zot("spare").push("team/site", "dev", { pushedAt: ago(-0.01) });
    await turn("images");
    expect((await switchTo("images")).status).toBe("succeeded");
    await turn("spare");
    const former = digestOf("spare", "dev");
    expect(digestOf("images", "dev")).toBe(former);
    const dev = zot("images").push("team/site", "dev", { pushedAt: ago(-0.02) }).digest;
    await loseFrontTo("spare");
    await bringFrontBack("images");
    expect([digestOf("images", "dev"), digestOf("spare", "dev")]).toEqual([dev, former]);
    expect((await look()).copies).toMatchObject([
      { state: "current", onlyHereTotal: 1, onlyHere: [{ tag: "dev", differs: true }] },
    ]);
  });

  it("leaves what another copy got from it, and the one that took its place never did", async () => {
    await makeRegistry("front");
    zot("images").push("team/site", "dev", { pushedAt: ago(5) });
    await makeCopy("back");
    await makeCopy("main", "third");
    await back.stop();
    await waitForNode(panel.context, admin, "back", "unreachable");
    const dev = zot("images").push("team/site", "dev", { pushedAt: ago(1) }).digest;
    await turn("third");
    expect(digestOf("third", "dev")).toBe(dev);
    await front.stop();
    await waitForNode(panel.context, admin, "front", "unreachable");
    await back.restart();
    await waitForNode(panel.context, admin, "back", "connected");
    await hearNodes();
    expect(await switchTo("spare", { withoutOriginal: true })).toMatchObject({ status: "succeeded" });
    await turn("third");
    await turn("third");
    expect(digestOf("third", "dev")).toBe(dev);
    const third = (await look("spare")).copies.find(({ service }) => service === "third");
    // Dated from when it was sent, and not from when this one copied it.
    expect(third).toMatchObject({
      state: "current",
      onlyHereTotal: 1,
      onlyHere: [{ tag: "dev", pushedAt: ago(1), differs: true }],
    });
  });

  it("can be a registry of the panel's own server that does not start any more", async () => {
    await makeRegistry("main");
    await makeCopy("front");
    const stopped = await send<ActionEntry>("POST", `${urlOf("images")}/stop`);
    await finished(stopped.body.id);
    expect(apiErrorOf(await askSwitch()).code).toBe("registry_original_silent");
    expect((await switchTo("spare", { withoutOriginal: true })).status).toBe("succeeded");
    await expectOne("spare", "images");
  });

  it("can go in the middle of a switch, which then goes on without it", async () => {
    await makeRegistry("front");
    await makeCopy("back");
    const { run } = OPERATIONS.serve;
    vi.spyOn(OPERATIONS.serve, "run").mockImplementationOnce(async (deps, input) => {
      await front.stop();
      await waitForNode(panel.context, admin, "front", "unreachable");
      return run(deps, input);
    });
    const cut = await switchTo();
    expect(cut.status).toBe("failed");
    expect(listSwitches(panel.context.deps.db)).toMatchObject([{ step: "hold" }]);
    await turn("spare");
    expect(listSwitches(panel.context.deps.db)).toHaveLength(1);
    expect((await switchTo("spare", { withoutOriginal: true })).status).toBe("succeeded");
    expect([whoAnswers(), await canPull(), await canPush()]).toEqual(["spare", true, true]);
    await front.restart();
    await waitForNode(panel.context, admin, "front", "connected");
    await hearNodes();
    await turn("images");
    await expectOne("spare", "images");
  });

  it.each([
    ["", false],
    [", even when that one had the address and this panel heard of it", true],
  ])(
    "leaves the place to another copy when the first to take it was lost with it%s",
    async (_also, isHeard) => {
      await makeRegistry("front");
      await makeCopy("front");
      await makeCopy("back", "third");
      stopAt("assign", "after");
      expect((await switchTo()).status).toBe("failed");
      vi.restoreAllMocks();
      if (isHeard) {
        await hearNodes();
        expect(whoAnswers()).toBe("spare");
      }
      await front.stop();
      await waitForNode(panel.context, admin, "front", "unreachable");
      expect((await switchTo("third", { withoutOriginal: true })).status).toBe("succeeded");
      expect([whoAnswers(), await canPull(), await canPush()]).toEqual(["third", true, true]);

      await front.restart();
      await waitForNode(panel.context, admin, "front", "connected");
      await hearNodes();
      await turn("images", "spare");
      await turn("images", "spare");
      expect(whoAnswers()).toBe("third");
      expect([addressesOf("images"), addressesOf("spare"), addressesOf("third")]).toEqual([[], [], [HOST]]);
      expect(listSwitches(panel.context.deps.db)).toEqual([]);
      const { original, copies } = await look("third");
      expect(original.service).toBe("third");
      expect(copies.map(({ service, state }) => [service, state])).toEqual([
        ["images", "current"],
        ["spare", "current"],
      ]);
    },
  );

  it.each([
    ["had its addresses", "assign", true],
    ["was to be told that it has the place", "promote", false],
  ] as const)(
    "leaves another copy all it needs when the first to take the place %s",
    async (_when, name, isDone) => {
      await makeRegistry("front");
      await makeCopy("front");
      await makeCopy("back", "third");
      const { run } = OPERATIONS[name];
      vi.spyOn(OPERATIONS[name], "run").mockImplementationOnce((async (deps: never, input: never) => {
        if (isDone) {
          await run(deps, input);
        }
        // The copies are gone through at this very moment, and nobody hears of their server again.
        await turn("third");
        await front.stop();
        await waitForNode(panel.context, admin, "front", "unreachable");
        throw new Error("The server stopped.");
      }) as never);
      expect((await switchTo()).status).toBe("failed");
      expect((await switchTo("third", { withoutOriginal: true })).status).toBe("succeeded");
      expect([whoAnswers(), await canPull(), await canPush()]).toEqual(["third", true, true]);
    },
  );

  it("can be one that has just taken the place, before the other copies heard anything of it", async () => {
    await makeRegistry("main");
    await makeCopy("front");
    await makeCopy("back", "third");
    vi.spyOn(keeperOf(panel.context.deps), "runSoon").mockImplementation(() => {});
    expect((await switchTo()).status).toBe("succeeded");
    await front.stop();
    await waitForNode(panel.context, admin, "front", "unreachable");
    await turn("third");
    expect((await switchTo("third", { withoutOriginal: true })).status).toBe("succeeded");
    expect([whoAnswers(), await canPull(), await canPush()]).toEqual(["third", true, true]);
  });
});
