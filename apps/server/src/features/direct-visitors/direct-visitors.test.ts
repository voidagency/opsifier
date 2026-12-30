import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ActionDetail,
  ActionPage,
  CreatedApiKey,
  DirectServer,
  DirectSite,
  DirectVisitorsState,
  DnsChangeList,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HANDED_CERTIFICATES_FILE } from "../../core/proxy";
import { apiErrorOf, call, setupAdmin, signInMember, type TestContext } from "../../testing/harness";
import { as, joinNode, startPanel, type TestEngine, until } from "../../testing/nodes";
import { listHanded } from "../certificates/handed";
import { makeCertificate } from "../certificates/testing";
import { nodesOf } from "../nodes/manager";
import { seedProtection } from "../server-purpose/repo";
import { siteRelaysOf } from "../site-relay/panel";
import { listSiteRelays } from "../site-relay/repo";
import { ELSEWHERE, HERE, KEY, StandInDns } from "./testing";
import { directVisitorsOf } from "./visitors";

/** What a node says of itself. */
const NODE = "203.0.113.10";

let context: TestContext;
let engine: TestEngine;
let admin: string;
let dns: StandInDns;
/** What the node shows visitors, as host names. Null stands for whatever its proxy was given. */
let shows: ReadonlySet<string> | null;
let isWebOpen: boolean;

const recordsOf = (name: string) => dns.recordsOf(name);

beforeEach(async () => {
  shows = null;
  isWebOpen = true;
  const panel = await startPanel();
  context = panel.context;
  dns = new StandInDns(context, [NODE]);
  directVisitorsOf(context.deps).probes = {
    web: async () => isWebOpen,
    serves: async (address, host) => address === NODE && (shows ?? (await handedThere())).has(host),
    timing: { askEveryMs: 2, serveLimitMs: 60 },
  };
  admin = await setupAdmin(context.app);
  engine = await joinNode(panel, admin, "front", "203.0.113.7");
  await send("POST", "/projects", { name: "shop" });
  await makeService("here", null, ["here.example.com"]);
  await makeService("far", "front", ["far.example.com"]);
  await makeService("own", "front", ["own.example.com"]);
  await heard();
});

afterEach(async () => {
  await context.close();
  await engine.close();
});

const send = <T>(method: string, path: string, body?: unknown, credentials: object = as(admin)) =>
  call<T>(context.app, `/api/v1${path}`, { ...credentials, method, ...(body === undefined ? {} : { body }) });

async function makeService(name: string, node: string | null, hosts: string[]): Promise<void> {
  const made = await send("POST", "/projects/shop/services/definition", {
    name,
    ...(node === null ? {} : { node }),
    source: { type: "image", image: "nginx:1" },
    domains: hosts.map((host) => ({ host, port: 80 })),
    deploy: false,
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
}

/** Once the panel has heard of the services of its nodes and looked at where their names lead. */
async function heard(): Promise<void> {
  await Promise.all(
    nodesOf(context.deps)
      .connected()
      .map((remote) => remote.refresh()),
  );
  await siteRelaysOf(context.deps).refresh();
}

async function connect(): Promise<void> {
  const made = await send("POST", "/dns/accounts", { name: "Domains", ...KEY });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
}

/** Certificates as the proxy of the panel's server keeps those it was given. */
function certify(...each: string[][]): void {
  mkdirSync(join(context.dataDir, "traefik"), { recursive: true });
  const stored = each.map((names) => {
    const { certificate, key } = makeCertificate({ names });
    return {
      domain: { main: names[0], ...(names.length > 1 ? { sans: names.slice(1) } : {}) },
      certificate: Buffer.from(certificate).toString("base64"),
      key: Buffer.from(key).toString("base64"),
    };
  });
  writeFileSync(
    join(context.dataDir, "traefik", "acme.json"),
    JSON.stringify({ letsencrypt: { Certificates: stored } }),
  );
}

/** The hosts the node's proxy was handed a certificate for. */
async function handedThere(): Promise<Set<string>> {
  const { deps } = engine.context;
  const files = await deps.proxy.readAll();
  const isGiven = files.some(({ file }) => file === HANDED_CERTIFICATES_FILE);
  return new Set(isGiven ? listHanded(deps.db).flatMap(({ names }) => names) : []);
}

/** Without the address each service is given to begin with. */
const serverIn = ({ servers }: DirectVisitorsState): DirectServer => {
  const [server] = servers;
  if (server === undefined) {
    throw new Error("No node is listed.");
  }
  return { ...server, sites: server.sites.filter(({ name }) => /\.example\.(com|net)$/.test(name)) };
};
const serverNow = async () => serverIn((await send<DirectVisitorsState>("GET", "/direct-visitors")).body);
const siteOf = ({ sites }: DirectServer, name: string): DirectSite | undefined =>
  sites.find((site) => site.name === name);
const siteNow = async (name: string) => siteOf(await serverNow(), name);

const setServer = (body: object, credentials: object = as(admin)) =>
  send<DirectVisitorsState>("PUT", "/direct-visitors/front", body, credentials);
const setName = (name: string, body: object) =>
  send<DirectVisitorsState>("PUT", `/direct-visitors/front/names/${encodeURIComponent(name)}`, body);

/** What was asked for is done, with nothing left to do about it. */
async function done(answer: { status: number; body: unknown }): Promise<DirectServer> {
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return quiet();
}

/** Every resolver has forgotten where a name led before. */
async function later(): Promise<DirectServer> {
  context.advance(20 * 60_000);
  return quiet();
}

const quiet = (): Promise<DirectServer> =>
  until(
    async () => {
      await directVisitorsOf(context.deps).refresh();
      return serverNow();
    },
    ({ actionId }) => actionId === null,
  );

async function lastAction(type: string): Promise<ActionDetail> {
  const { body } = await send<ActionPage>("GET", "/actions");
  const found = body.items.find((action) => action.type === `direct-visitors.${type}`);
  return (await send<ActionDetail>("GET", `/actions/${found?.id}`)).body;
}

const changes = async () => (await send<DnsChangeList>("GET", "/dns/changes")).body.changes;

describe("the visitors of a node's sites", () => {
  it("come through the panel's server until somebody says otherwise", async () => {
    await connect();
    await directVisitorsOf(context.deps).refresh();
    const server = await serverNow();
    expect(server).toMatchObject({ node: "front", on: false, address: NODE, problem: null, actionId: null });
    expect(server.sites).toEqual([
      expect.objectContaining({ name: "far.example.com", path: "panel", obstacle: null, choice: null }),
      expect.objectContaining({ name: "own.example.com", path: "panel", obstacle: null, choice: null }),
    ]);
    expect(await changes()).toEqual([]);
  });

  it("go straight to it once asked, those of a site to come included", async () => {
    await connect();
    const asked = await setServer({ on: true });
    // The answer already says what is under way.
    expect(serverIn(asked.body)).toMatchObject({ on: true, actionId: expect.any(String) });
    // For a while some are still sent where the names led before.
    expect((await done(asked)).sites.map(({ path }) => path)).toEqual(["changing", "changing"]);
    expect((await later()).sites.map(({ path }) => path)).toEqual(["direct", "direct"]);
    expect(recordsOf("far.example.com")).toEqual({ A: [NODE] });
    expect(recordsOf("own.example.com")).toEqual({ A: [NODE] });
    expect(recordsOf("here.example.com")).toEqual({});
    expect(await lastAction("send")).toMatchObject({ status: "succeeded" });

    await makeService("later", "front", ["later.example.com"]);
    await heard();
    await quiet();
    await until(
      () => recordsOf("later.example.com"),
      ({ A }) => A?.[0] === NODE,
    );
  });

  it("come back as they came, when it is turned off", async () => {
    await connect();
    await done(await setServer({ on: true }));
    await later();
    await done(await setServer({ on: false }));
    const server = await later();
    expect(server.sites.map(({ path }) => path)).toEqual(["panel", "panel"]);
    // One had a record, and the other took after the wildcard.
    expect(recordsOf("own.example.com")).toEqual({ A: [HERE] });
    expect(recordsOf("far.example.com")).toEqual({});
    expect(await lastAction("bring")).toMatchObject({ status: "succeeded" });
    expect((await changes()).length).toBe(4);
  });

  it("only come back once the proxy of the panel's server knows their way", async () => {
    await connect();
    await done(await setServer({ on: true }));
    await later();
    const led: string[] = [];
    siteRelaysOf(context.deps).isRouted = async ({ host }) => {
      led.push(...(recordsOf("own.example.com").A ?? []));
      return host !== "own.example.com" || led.length > 3;
    };
    await done(await setServer({ on: false }));
    // Asked more than once, and the name still led to the node each time.
    expect(led.length).toBeGreaterThan(3);
    expect(new Set(led)).toEqual(new Set([NODE]));
    expect(recordsOf("own.example.com")).toEqual({ A: [HERE] });
  });

  it("are passed on for a day more, for those told where the names led before", async () => {
    const passedOn = () => listSiteRelays(context.deps.db).map(({ host }) => host);
    await connect();
    await done(await setName("far.example.com", { direct: true }));
    expect((await later()).sites.map(({ path }) => path)).toEqual(["direct", "panel"]);
    expect(passedOn().sort()).toEqual(expect.arrayContaining(["far.example.com", "own.example.com"]));
    context.advance(24 * 60 * 60_000);
    await siteRelaysOf(context.deps).refresh();
    expect(passedOn()).toContain("own.example.com");
    expect(passedOn()).not.toContain("far.example.com");
  });

  it("can take another way for one site", async () => {
    await connect();
    await done(await setName("far.example.com", { direct: true }));
    expect(recordsOf("far.example.com")).toEqual({ A: [NODE] });
    expect(recordsOf("own.example.com")).toEqual({ A: [HERE] });
    await later();
    expect(await siteNow("far.example.com")).toMatchObject({ path: "direct", choice: "direct" });

    await done(await setServer({ on: true }));
    await done(await setName("own.example.com", { direct: false }));
    expect(recordsOf("own.example.com")).toEqual({ A: [HERE] });
    expect(recordsOf("far.example.com")).toEqual({ A: [NODE] });
    expect(await siteNow("own.example.com")).toMatchObject({ path: "panel", choice: "panel" });
    await done(await setName("own.example.com", { direct: true }));
    await later();
    expect(await siteNow("own.example.com")).toMatchObject({ path: "direct", choice: null });

    const missing = await setName("nothing.example.com", { direct: true });
    expect(missing.status).toBe(404);
  });

  it("are for an administrator who signed in to decide about", async () => {
    const { body } = await send<CreatedApiKey>("POST", "/me/api-keys", { name: "robot", level: "write" });
    const robot = { headers: { authorization: `Bearer ${body.token}` } };
    expect((await setServer({ on: true }, robot)).status).toBe(403);
    const member = await signInMember(context.app, admin, "member@example.com", []);
    expect((await setServer({ on: true }, as(member))).status).toBe(403);
    expect((await send("GET", "/direct-visitors", undefined, as(member))).status).toBe(403);
    expect((await call(context.app, "/api/v1/direct-visitors")).status).toBe(401);
    expect((await serverNow()).on).toBe(false);
  });
});

describe("the certificate of a site", () => {
  it("is on its server before the first visitor", async () => {
    await connect();
    certify(["far.example.com"]);
    const atWriting: boolean[] = [];
    dns.aws.instead.push(
      ...Array.from({ length: 60 }, () => ({ method, body }: { method: string; body: string }) => {
        if (method === "POST" && body.includes("far.example.com")) {
          void handedThere().then((hosts) => atWriting.push(hosts.has("far.example.com")));
        }
        return undefined;
      }),
    );
    await done(await setServer({ on: true }));
    expect(recordsOf("far.example.com")).toEqual({ A: [NODE] });
    expect(atWriting).toEqual([true]);
    expect([...(await handedThere())]).toEqual(["far.example.com"]);
  });

  it("keeps the site where it is when its server does not show it", async () => {
    await connect();
    certify(["far.example.com"]);
    shows = new Set();
    const server = await done(await setServer({ on: true }));
    expect(recordsOf("far.example.com")).toEqual({});
    expect(siteOf(server, "far.example.com")).toMatchObject({
      path: "panel",
      problem: expect.stringContaining("does not show visitors the certificate"),
    });
    // The others don't wait for it, and it isn't tried over and over.
    expect(recordsOf("own.example.com")).toEqual({ A: [NODE] });
    const { id, status } = await lastAction("send");
    expect(status).toBe("failed");
    await quiet();
    expect((await lastAction("send")).id).toBe(id);

    shows = null;
    await done(await setName("far.example.com", { direct: true }));
    await later();
    expect(await siteNow("far.example.com")).toMatchObject({ path: "direct", problem: null });
  });

  it("never goes along when it also stands for a site that stays", async () => {
    await connect();
    certify(["far.example.com", "here.example.com"], ["own.example.com"]);
    const server = await done(await setServer({ on: true }));
    expect([...(await handedThere())]).toEqual(["own.example.com"]);
    expect(siteOf(server, "far.example.com")).toMatchObject({
      path: "panel",
      problem: expect.stringContaining("also stands for names that stay here"),
    });
  });
});

describe("a name", () => {
  it("is left to whoever points it elsewhere afterwards", async () => {
    await connect();
    await done(await setServer({ on: true }));
    const pointed = await send("POST", "/dns/names/far.example.com/point", { to: { address: ELSEWHERE } });
    expect(pointed.status).toBe(202);
    await until(
      () => recordsOf("far.example.com"),
      ({ A }) => A?.[0] === ELSEWHERE,
    );
    await later();
    expect(await siteNow("far.example.com")).toMatchObject({ path: "elsewhere", choice: "panel" });
    await done(await setServer({ on: false }));
    expect(recordsOf("far.example.com")).toEqual({ A: [ELSEWHERE] });
    expect(recordsOf("own.example.com")).toEqual({ A: [HERE] });
  });

  it("stays on the panel's server once somebody put it back by hand", async () => {
    await connect();
    await done(await setServer({ on: true }));
    const [change] = (await changes()).filter(({ name }) => name === "far.example.com");
    expect((await send("POST", `/dns/changes/${change?.id}/undo`)).status).toBe(202);
    await until(
      () => recordsOf("far.example.com"),
      (records) => Object.keys(records).length === 0,
    );
    await quiet();
    expect(await siteNow("far.example.com")).toMatchObject({ path: "panel", choice: "panel" });
    expect(recordsOf("far.example.com")).toEqual({});
  });

  it("says what keeps it where it leads", async () => {
    await connect();
    await makeService("many", "front", ["a.example.net"]);
    await makeService("deep", "front", ["a.deep.example.com"]);
    await makeService("above", null, ["deep.example.com"]);
    await heard();
    const server = await done(await setServer({ on: true }));
    const obstacles = Object.fromEntries(server.sites.map(({ name, obstacle }) => [name, obstacle]));
    expect(obstacles).toMatchObject({
      "a.example.net": "no_account",
      "a.deep.example.com": "hides_another",
      "far.example.com": null,
    });
    expect(recordsOf("a.deep.example.com")).toEqual({});
    const refused = await setName("a.deep.example.com", { direct: true });
    expect(apiErrorOf(refused)).toMatchObject({
      code: "direct_not_possible",
      params: { reason: "hides_another" },
    });
  });

  it("goes nowhere while its server is closed to visitors, and goes by itself once it opens", async () => {
    await connect();
    isWebOpen = false;
    const server = await done(await setServer({ on: true }));
    expect(server).toMatchObject({ on: true, problem: "http_closed" });
    expect(await changes()).toEqual([]);
    isWebOpen = true;
    await quiet();
    await until(
      () => recordsOf("far.example.com"),
      ({ A }) => A?.[0] === NODE,
    );
  });
});

describe("the password visitors are asked for", () => {
  const usersThere = async (): Promise<string> =>
    JSON.stringify((await engine.context.deps.proxy.readAll()).map(({ config }) => config));

  const giveUser = async (username: string) => {
    const made = await send("POST", "/server-purpose/users", { username, password: "a long password" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
  };

  it("is the same one on the server they go straight to", async () => {
    await connect();
    seedProtection(context.deps.db, "staging", new Date());
    seedProtection(engine.context.deps.db, "staging", new Date());
    await giveUser("visitor");
    expect((await serverNow()).password).toBe("same");
    expect(await usersThere()).not.toContain("visitor:");
    await done(await setServer({ on: true }));
    expect(await usersThere()).toContain("visitor:");

    await giveUser("another");
    await until(usersThere, (text) => text.includes("another:"));
    await done(await setServer({ on: false }));
    expect(recordsOf("own.example.com")).toEqual({ A: [HERE] });
    // Some are still sent there for a while, and gave this password a moment ago.
    await later();
    await giveUser("latecomer");
    await until(usersThere, (text) => text.includes("latecomer:"));
    expect(await usersThere()).toContain("visitor:");
    // A day later nobody is any more: it goes with the next thing that is written on the panel.
    context.advance(24 * 60 * 60_000);
    context.deps.actions.record({ type: "backup.volume", title: "Anything" });
    nodesOf(context.deps).changed();
    await until(usersThere, (text) => !text.includes("visitor:"));
    expect(await usersThere()).not.toMatch(/(another|latecomer):/);
  });

  it("is never lost by surprise", async () => {
    await connect();
    seedProtection(context.deps.db, "staging", new Date());
    expect((await serverNow()).password).toBe("lost");
    for (const refused of [
      await setServer({ on: true }),
      await setName("far.example.com", { direct: true }),
    ]) {
      expect([refused.status, apiErrorOf(refused).code]).toEqual([409, "direct_password_lost"]);
    }
    expect((await serverNow()).on).toBe(false);
    await done(await setServer({ on: true, withoutPassword: true }));
    expect(recordsOf("far.example.com")).toEqual({ A: [NODE] });
  });
});
