import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ActionDetail,
  type ActionEntry,
  type CreatedApiKey,
  type DnsAccount,
  type DnsAccountList,
  type DnsChangeList,
  type DnsNameDetail,
  type DnsNameList,
  route53Policy,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { apiErrorOf, call, setupAdmin, signInMember, type TestContext } from "../../testing/harness";
import { as, joinNode, startPanel, type TestEngine, until } from "../../testing/nodes";
import { Route53StandIn, STAND_IN_SERVERS, type StandInRecord } from "../../testing/route53";
import { makeCertificate } from "../certificates/testing";
import { Callers, liveAt, refusalOf, type Send } from "../pipeline/testing";
import type { Resolve } from "../site-relay/dns";
import { siteRelaysOf } from "../site-relay/panel";
import { listSiteRelays } from "../site-relay/repo";
import { putSetting } from "../system/repo";
import { SERVER_IP_KEY } from "../system/service";
import { dnsAccountsOf } from "./accounts";
import { findAccountRow, listAccountRows, listChangeRows } from "./repo";
import { Route53 } from "./route53";

const HERE = "192.0.2.1";
/** What a node says of itself, which isn't the address its panel reaches it at. */
const NODE = "203.0.113.10";
const OLD = "198.51.100.9";
const KEY = { accessKeyId: "AKIAEXAMPLEEXAMPLE00", secretAccessKey: "not/a+real=secret" };
const ZONE = "Z0EXAMPLE";

let context: TestContext;
let admin: string;
let engine: TestEngine;
let aws: Route53StandIn;
/** The name servers each domain says it uses. Null for a DNS that doesn't answer. */
let servers: Record<string, string[] | null>;
/** What a resolver that remembers answers, whatever the zone says by now. */
let remembered: Record<string, string[]>;
/** Whether the servers of a zone can be asked themselves. */
let isOpen: boolean;

beforeEach(async () => {
  aws = new Route53StandIn({ ...KEY });
  aws.zones = [
    {
      id: ZONE,
      name: "example.com",
      records: [
        { name: "example.com", type: "SOA", ttl: 900, values: ["ns-1. host. 1 7200 900 1209600 300"] },
        { name: "example.com", type: "A", ttl: 300, values: [OLD] },
        { name: "example.com", type: "MX", ttl: 3600, values: ["10 mail.example.net."] },
        { name: "*.example.com", type: "A", ttl: 600, values: [OLD] },
        { name: "shop.example.com", type: "CNAME", ttl: 60, values: ["Front.Example.net."] },
      ],
    },
  ];
  servers = { "example.com": STAND_IN_SERVERS };
  remembered = { "front.example.net": [OLD] };
  isOpen = false;
  const panel = await startPanel();
  context = panel.context;
  const { deps } = context;
  putSetting(deps.db, SERVER_IP_KEY, HERE, new Date());
  siteRelaysOf(deps).resolve = async (host) => ({
    addresses: remembered[host] ?? (host === NODE ? [NODE] : []),
    complete: true,
  });
  const accounts = dnsAccountsOf(deps);
  accounts.access = {
    open: ({ zoneIds, ...key }) => new Route53({ key, zoneIds, http: aws.fetch, retryDelaysMs: [] }),
    nameServers: async (domain) => servers[domain] ?? null,
    atServers: (): Resolve => async (host) => {
      const addresses = isOpen ? recordsOf(host).A : undefined;
      return addresses === undefined ? null : { addresses, complete: true };
    },
  };
  siteRelaysOf(deps).atSource = () => accounts.atSource();
  accounts.timing = {
    askEveryMs: 2,
    spreadLimitMs: 200,
    certificateAskedAtMs: [0, 30],
    certificateLimitMs: 80,
  };
  admin = await setupAdmin(context.app);
  engine = await joinNode(panel, admin, "front", "203.0.113.7");
  await send("POST", "/projects", { name: "shop" });
  await makeService("web", null, ["web.example.com"]);
  await makeService("far", "front", ["far.example.com"]);
});

afterEach(async () => {
  await context.close();
  await engine.close();
});

const send = <T>(method: string, path: string, body?: unknown, credentials = as(admin)) =>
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

async function connect(fields: object = {}): Promise<DnsAccount> {
  const made = await send<DnsAccount>("POST", "/dns/accounts", { name: "Domains", ...KEY, ...fields });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body;
}

const namesNow = async (): Promise<DnsNameList> => (await send<DnsNameList>("GET", "/dns/names")).body;
const nameNow = async (name: string): Promise<DnsNameDetail> =>
  (await send<DnsNameDetail>("GET", `/dns/names/${encodeURIComponent(name)}`)).body;
const changesNow = async () => (await send<DnsChangeList>("GET", "/dns/changes")).body.changes;
const recordsOf = (name: string) => aws.recordsOf("example.com", name);

const ended = (id: string): Promise<ActionDetail> =>
  until(
    async () => (await send<ActionDetail>("GET", `/actions/${id}`)).body,
    ({ status }) => !["queued", "running"].includes(status),
  );

const point = (name: string, to: object, more: object = {}, credentials = as(admin)) =>
  send<ActionEntry>("POST", `/dns/names/${encodeURIComponent(name)}/point`, { to, ...more }, credentials);

async function pointed(name: string, to: object): Promise<ActionDetail> {
  const asked = await point(name, to);
  expect(asked.status, JSON.stringify(asked.body)).toBe(202);
  return ended(asked.body.id);
}

async function newKey(): Promise<{ headers: Record<string, string> }> {
  const { body } = await send<CreatedApiKey>("POST", "/me/api-keys", { name: "robot", level: "write" });
  return { headers: { authorization: `Bearer ${body.token}` } };
}

describe("DNS accounts", () => {
  it("keeps what a key reaches, and never says its secret", async () => {
    const account = await connect();
    expect(account).toMatchObject({
      name: "Domains",
      kind: "aws-route53",
      accessKeyId: KEY.accessKeyId,
      zones: [{ id: ZONE, name: "example.com", nameServers: STAND_IN_SERVERS, inCharge: true }],
      lastCheckError: null,
    });
    const listed = await send<DnsAccountList>("GET", "/dns/accounts");
    expect(JSON.stringify(listed.body)).not.toContain(KEY.secretAccessKey);
    expect(findAccountRow(context.deps.db, account.id)?.sealedSecret).not.toContain(KEY.secretAccessKey);
  });

  it("keeps nothing of a key that doesn't work", async () => {
    const refused = await send("POST", "/dns/accounts", {
      name: "Domains",
      ...KEY,
      secretAccessKey: "wrong",
    });
    expect([refused.status, apiErrorOf(refused).code]).toEqual([400, "dns_key_refused"]);
    aws.zones = [];
    const empty = await send("POST", "/dns/accounts", { name: "Domains", ...KEY });
    expect([empty.status, apiErrorOf(empty).code]).toEqual([409, "dns_no_such_zone"]);
    aws.instead.push(() => null);
    const silent = await send("POST", "/dns/accounts", { name: "Domains", ...KEY });
    expect([silent.status, apiErrorOf(silent).code]).toEqual([503, "dns_unreachable"]);
    expect(listAccountRows(context.deps.db)).toEqual([]);
  });

  it("holds a name and a zone once", async () => {
    await connect();
    const sameName = await send("POST", "/dns/accounts", { name: "Domains", ...KEY });
    expect(apiErrorOf(sameName)).toMatchObject({ code: "name_taken", fields: { name: "Already taken" } });
    const sameZone = await send("POST", "/dns/accounts", { name: "Others", ...KEY });
    expect(apiErrorOf(sameZone)).toMatchObject({
      code: "dns_zone_taken",
      params: { account: "Domains", zone: "example.com" },
    });
  });

  it("keeps its secret when it is left out, but not for another key", async () => {
    const { id } = await connect();
    const fields = { name: "Renamed", accessKeyId: KEY.accessKeyId, zoneIds: [`/hostedzone/${ZONE}`] };
    const renamed = await send<DnsAccount>("PUT", `/dns/accounts/${id}`, { ...fields, secretAccessKey: "" });
    expect(renamed.body).toMatchObject({ name: "Renamed", zoneIds: [ZONE] });
    expect((await namesNow()).names).not.toEqual([]);

    const other = await send("PUT", `/dns/accounts/${id}`, {
      ...fields,
      accessKeyId: "AKIAOTHEROTHEROTHER0",
    });
    expect(apiErrorOf(other)).toMatchObject({
      code: "validation_failed",
      fields: { secretAccessKey: "Another access key has a secret of its own" },
    });
    const wrong = await send("PUT", `/dns/accounts/${id}`, { ...fields, secretAccessKey: "wrong" });
    expect(apiErrorOf(wrong).code).toBe("dns_key_refused");
    expect((await namesNow()).problems).toEqual([]);
  });

  it("says what went wrong when it was last checked", async () => {
    const { id } = await connect();
    (aws.key as { secretAccessKey: string }).secretAccessKey = "changed there";
    const checked = await send<DnsAccount>("POST", `/dns/accounts/${id}/check`);
    expect(checked.body.lastCheckError).toContain("does not accept this access key");
    expect(checked.body.zones).toHaveLength(1);
    expect(await namesNow()).toMatchObject({
      names: [],
      problems: [{ account: id, zone: "example.com" }],
    });
    (aws.key as { secretAccessKey: string }).secretAccessKey = KEY.secretAccessKey;
    expect((await send<DnsAccount>("POST", `/dns/accounts/${id}/check`)).body.lastCheckError).toBeNull();
  });

  it("is an administrator's, signed in", async () => {
    const { id } = await connect();
    const key = await newKey();
    for (const [method, path] of [
      ["GET", "/dns/accounts"],
      ["POST", `/dns/accounts/${id}/check`],
      ["DELETE", `/dns/accounts/${id}`],
    ] as const) {
      const refused = await call(context.app, `/api/v1${path}`, { ...key, method });
      expect([refused.status, apiErrorOf(refused).code], path).toEqual([403, "session_required"]);
    }
    const member = await signInMember(context.app, admin, "grace@example.com", [
      { project: "shop", role: "maintainer" },
    ]);
    for (const path of ["/dns/accounts", "/dns/names", "/dns/changes"]) {
      expect((await send("GET", path, undefined, as(member))).status, path).toBe(403);
    }
    expect((await point("web.example.com", { node: "main" }, {}, as(member))).status).toBe(403);
    expect((await send("DELETE", `/dns/accounts/${id}`)).status).toBe(204);
    expect((await namesNow()).names).toEqual([]);
  });

  it("asks AWS for no more than what the panel does", () => {
    const policy = JSON.stringify(route53Policy([ZONE]));
    expect(policy).toContain(`arn:aws:route53:::hostedzone/${ZONE}`);
    expect(policy).not.toContain("ListHostedZones");
    expect(policy).not.toMatch(/UPSERT|"MX"|"NS"|"TXT"|hostedzone\/\*/);
    expect(JSON.stringify(route53Policy([]))).toContain("route53:ListHostedZones");
  });
});

describe("Where names lead", () => {
  it("is said of each name something here answers on, whichever server has it", async () => {
    const { id } = await connect();
    await makeService("blog", null, ["blog.example.org", "example.com"]);
    aws.zone("example.com").records.push({ name: "web.example.com", type: "A", ttl: 300, values: [HERE] });
    const { names, servers: places, problems } = await namesNow();
    expect(problems).toEqual([]);
    expect(places).toEqual([
      { node: "main", address: HERE },
      { node: "front", address: NODE },
    ]);
    expect(
      names.map(({ name, state, leadsTo, server, follows }) => [name, state, leadsTo, server, follows]),
    ).toEqual([
      ["example.com", "elsewhere", [OLD], null, null],
      ["far.example.com", "elsewhere", [OLD], null, "*.example.com"],
      ["web.example.com", "here", [HERE], "main", null],
    ]);
    expect(names[1]).toMatchObject({
      account: id,
      zone: "example.com",
      answered: true,
      services: [{ project: "shop", service: "far", node: "front" }],
      locked: null,
    });
  });

  it("is here when it leads to the node that has the site, and not to one that doesn't", async () => {
    await connect();
    const { records } = aws.zone("example.com");
    records.push(
      { name: "far.example.com", type: "A", ttl: 300, values: [NODE] },
      { name: "web.example.com", type: "A", ttl: 300, values: [NODE] },
    );
    expect(await nameNow("far.example.com")).toMatchObject({ state: "here", server: "front" });
    expect(await nameNow("web.example.com")).toMatchObject({ state: "elsewhere", server: "front" });
  });

  it("goes through names that stand for others, and says when that can't be told", async () => {
    await connect();
    await makeService("cart", null, ["shop.example.com"]);
    remembered["front.example.net"] = [HERE];
    expect(await nameNow("shop.example.com")).toMatchObject({
      state: "here",
      leadsTo: ["front.example.net"],
      server: "main",
      keptFor: 60,
    });
    siteRelaysOf(context.deps).resolve = async () => null;
    expect(await nameNow("shop.example.com")).toMatchObject({ state: "unknown", server: null });
  });

  it("can be asked of any name in a zone, and of no other", async () => {
    await connect();
    expect(await nameNow("anything.example.com")).toMatchObject({
      state: "elsewhere",
      answered: false,
      services: [],
      follows: "*.example.com",
      keptFor: 600,
    });
    expect((await send("GET", "/dns/names/example.org")).status).toBe(404);
    expect((await send("GET", "/dns/names/not_a_name")).status).toBe(400);
  });

  it("is what the domain really answers when it doesn't use the zone", async () => {
    await connect();
    servers["example.com"] = ["ns.example.net"];
    remembered["web.example.com"] = [HERE];
    expect(await nameNow("web.example.com")).toMatchObject({
      locked: "not_in_charge",
      state: "here",
      leadsTo: [HERE],
    });
  });
});

describe("The names of what is in production", () => {
  const pointBy = (caller: Send, name: string, to: object) =>
    refusalOf(caller("POST", `/dns/names/${encodeURIComponent(name)}/point`, { to }));
  const undoBy = async (caller: Send) => {
    const [change] = await changesNow();
    return refusalOf(caller("POST", `/dns/changes/${change?.id}/undo`));
  };

  it("lead where a person sends them, and not where a program does", async () => {
    await connect();
    await makeService("blog", null, ["blog.example.com"]);
    const panel = new Callers(context.app, admin);
    const [key, terminal] = [await panel.newKey(), await panel.commandLine()];
    await panel.done("/dns/names/web.example.com/point", { to: { node: "main" } }, key);
    await panel.declare("web", "production");

    // Undoing what led it here sends it away, and so does a wildcard with all that follows it.
    expect(await undoBy(key)).toEqual([403, "production_address"]);
    expect(await undoBy(terminal)).toEqual([403, "browser_required"]);
    expect(await pointBy(terminal, "web.example.com", { address: OLD })).toEqual([403, "browser_required"]);
    expect(recordsOf("web.example.com")).toEqual({ A: [HERE] });
    // Nobody has said what the blog beside it is for.
    expect(await pointBy(key, "blog.example.com", { node: "main" })).toEqual([403, "environment_not_set"]);
    expect(await pointBy(terminal, "*.example.com", { address: OLD })).toEqual([403, "browser_required"]);
    // A name that no project here answers at is nobody's in particular.
    expect(await pointBy(terminal, "tools.example.com", { address: HERE })).toEqual([202, "accepted"]);

    expect(await pointBy(panel.person, "blog.example.com", { node: "main" })).toEqual([202, "accepted"]);
    expect(await undoBy(panel.person)).toEqual([202, "accepted"]);
  });

  it("are those of its project's sheet too, though something in staging answers at one here", async () => {
    await connect();
    await makeService("beta", null, ["live.example.com"]);
    liveAt(context, "https://live.example.com");
    const panel = new Callers(context.app, admin);
    const key = await panel.newKey();
    await panel.declare("beta", "staging");
    await panel.declare("far", "production");
    expect(await pointBy(key, "live.example.com", { node: "main" })).toEqual([403, "production_address"]);
    expect(await pointBy(panel.person, "live.example.com", { node: "main" })).toEqual([202, "accepted"]);
  });
});

describe("Sending a name here", () => {
  it("replaces what says where it leads, and nothing else", async () => {
    await connect();
    await makeService("home", null, ["example.com"]);
    const before = structuredClone(aws.zone("example.com").records);
    const { status, log } = await pointed("example.com", { node: "main" });
    expect(status, log).toBe("succeeded");
    expect(recordsOf("example.com")).toEqual({
      SOA: before[0]?.values,
      MX: ["10 mail.example.net."],
      A: [HERE],
    });
    expect(log).toContain(`example.com leads to ${OLD}.`);
    expect(log).toContain(
      `example.com now leads to ${HERE}. Whoever looked it up before can be sent where it led for 5 min more.`,
    );
    expect(log).toContain("Every server of the zone answers with it.");
    const others = ({ name }: StandInRecord) => name !== "example.com";
    expect(aws.zone("example.com").records.filter(others)).toEqual(before.filter(others));
    expect(await nameNow("example.com")).toMatchObject({ state: "here", server: "main" });
  });

  it("gives a name of its own to one that followed a wildcard, and takes it back", async () => {
    await connect();
    expect((await pointed("web.example.com", { node: "main" })).status).toBe("succeeded");
    expect(recordsOf("web.example.com")).toEqual({ A: [HERE] });
    expect(recordsOf("*.example.com")).toEqual({ A: [OLD] });
    const [change] = await changesNow();
    expect(change).toMatchObject({
      name: "web.example.com",
      zone: "example.com",
      before: [],
      after: [{ type: "A", values: [HERE], ttl: 300 }],
      from: [OLD],
      to: [HERE],
      changedBy: "admin@example.com",
      undone: false,
      canUndo: true,
    });

    const undo = await send<ActionEntry>("POST", `/dns/changes/${change?.id}/undo`);
    expect((await ended(undo.body.id)).status).toBe("succeeded");
    expect(recordsOf("web.example.com")).toEqual({});
    const [back, first] = await changesNow();
    expect(back).toMatchObject({ before: change?.after, after: [], from: [HERE], to: [OLD], canUndo: true });
    expect(first).toMatchObject({ undone: true, canUndo: false });
    const again = await send("POST", `/dns/changes/${change?.id}/undo`);
    expect([again.status, apiErrorOf(again).code]).toEqual([409, "dns_already_undone"]);
  });

  it("puts back to the letter what it replaced", async () => {
    await connect();
    const before = structuredClone(aws.zone("example.com").records);
    await pointed("shop.example.com", { node: "main" });
    expect(recordsOf("shop.example.com")).toEqual({ A: [HERE] });
    expect(aws.zone("example.com").records.find(({ name }) => name === "shop.example.com")?.ttl).toBe(60);
    const [change] = await changesNow();
    await ended((await send<ActionEntry>("POST", `/dns/changes/${change?.id}/undo`)).body.id);
    const order = (records: StandInRecord[]) => records.map((record) => JSON.stringify(record)).sort();
    expect(order(aws.zone("example.com").records)).toEqual(order(before));
  });

  it("takes along the names here that follow a wildcard", async () => {
    await connect();
    await makeService("own", null, ["shop.example.com", "deep.web.example.com"]);
    expect(await nameNow("*.example.com")).toMatchObject({
      follows: null,
      followers: ["deep.web.example.com", "far.example.com", "web.example.com"],
      keptFor: 600,
    });
    expect((await pointed("*.example.com", { node: "main" })).status).toBe("succeeded");
    expect((await nameNow("web.example.com")).state).toBe("here");
    expect((await nameNow("shop.example.com")).state).toBe("elsewhere");
  });

  it("writes nothing for a name that already leads there", async () => {
    await connect();
    await pointed("web.example.com", { node: "main" });
    aws.asked.length = 0;
    const { status, log } = await pointed("web.example.com", { node: "main" });
    expect(status).toBe("succeeded");
    expect(log).toContain("nothing to change");
    expect(aws.asked.some((asked) => asked.startsWith("POST"))).toBe(false);
    expect(await changesNow()).toHaveLength(1);
  });

  it("can send it to an address outside the panel, IPv6 included", async () => {
    await connect();
    const { status, log } = await pointed("tools.example.com", { address: "2001:db8::5" });
    expect(status).toBe("succeeded");
    expect(recordsOf("tools.example.com")).toEqual({ AAAA: ["2001:db8::5"] });
    expect(log).toContain("does not lead to a server of this panel");
  });

  it("passes on at once the visitors of a site on a node, whatever resolvers still say", async () => {
    await connect();
    remembered["far.example.com"] = [OLD];
    await siteRelaysOf(context.deps).refresh();
    expect(listSiteRelays(context.deps.db)).toEqual([]);

    expect((await pointed("far.example.com", { node: "main" })).status).toBe("succeeded");
    expect(listSiteRelays(context.deps.db).map(({ host }) => host)).toEqual(["far.example.com"]);

    // Once they have all forgotten, what they say counts again.
    context.advance(11 * 60_000 + 1000);
    await siteRelaysOf(context.deps).refresh();
    expect(listSiteRelays(context.deps.db)).toEqual([]);
  });

  it("goes by what the zone's own servers say, for a domain others still look up where it was before", async () => {
    await connect();
    isOpen = true;
    remembered["far.example.com"] = [OLD];
    await pointed("far.example.com", { node: "main" });
    context.advance(24 * 3600_000);
    await siteRelaysOf(context.deps).refresh();
    expect(listSiteRelays(context.deps.db).map(({ host }) => host)).toEqual(["far.example.com"]);

    // A zone the domain doesn't use has nothing to say of it.
    servers["example.com"] = ["ns.example.net"];
    await siteRelaysOf(context.deps).refresh();
    expect(listSiteRelays(context.deps.db)).toEqual([]);
  });

  it("goes on passing on those who come with the answer from before", async () => {
    await connect();
    isOpen = true;
    remembered["far.example.com"] = [NODE];
    await pointed("far.example.com", { node: "main" });
    const [change] = await changesNow();
    await ended((await send<ActionEntry>("POST", `/dns/changes/${change?.id}/undo`)).body.id);
    expect(recordsOf("far.example.com")).toEqual({});
    const relayed = async () => {
      await siteRelaysOf(context.deps).refresh();
      return listSiteRelays(context.deps.db).map(({ host }) => host);
    };
    expect(await relayed()).toEqual(["far.example.com"]);
    // Some of those who look names up for others keep an answer for longer than it says.
    context.advance(11 * 60_000 + 1000);
    expect(await relayed()).toEqual(["far.example.com"]);
    context.advance(24 * 60 * 60_000);
    expect(await relayed()).toEqual([]);

    // The same for a change made elsewhere, as long as this server is still told of the one before.
    aws.zone("example.com").records.push({ name: "far.example.com", type: "A", ttl: 300, values: [OLD] });
    remembered["far.example.com"] = [HERE];
    expect(await relayed()).toEqual(["far.example.com"]);
    remembered["far.example.com"] = [OLD];
    expect(await relayed()).toEqual([]);
  });
});

describe("What is refused", () => {
  const refusal = async (asked: ReturnType<typeof point>) => {
    const answer = await asked;
    return [answer.status, apiErrorOf(answer).code];
  };

  it("is a zone the domain doesn't use, which would lead nobody anywhere", async () => {
    await connect();
    servers["example.com"] = [...STAND_IN_SERVERS, "ns.example.net"];
    const refused = await point("web.example.com", { node: "main" });
    expect(apiErrorOf(refused)).toMatchObject({
      code: "dns_not_in_charge",
      params: { zone: "example.com", servers: "ns.example.net" },
    });
    servers["example.com"] = null;
    expect(await refusal(point("web.example.com", { node: "main" }))).toEqual([409, "dns_not_known"]);
    expect(recordsOf("web.example.com")).toEqual({});
  });

  it("is a name that changed since it was looked at", async () => {
    await connect();
    const { seen } = await nameNow("shop.example.com");
    const record = aws.zone("example.com").records.find(({ name }) => name === "shop.example.com");
    Object.assign(record ?? {}, { values: ["other.example.net."] });
    expect(await refusal(point("shop.example.com", { node: "main" }, { seen }))).toEqual([
      409,
      "dns_records_changed",
    ]);
    const { seen: now } = await nameNow("shop.example.com");
    expect((await point("shop.example.com", { node: "main" }, { seen: now })).status).toBe(202);
  });

  it("is a name whose records depend on the visitor", async () => {
    await connect();
    aws
      .zone("example.com")
      .records.push(
        { name: "web.example.com", type: "A", ttl: 60, values: [OLD], identifier: "one" },
        { name: "web.example.com", type: "A", ttl: 60, values: [HERE], identifier: "two" },
      );
    expect(await refusal(point("web.example.com", { node: "main" }))).toEqual([409, "dns_routing_policy"]);
  });

  it("is to send the panel's own name away, by itself or with a wildcard", async () => {
    await connect();
    await send("PUT", "/server/panel-domain", { customDomain: "panel.example.com", serveOnIp: true });
    putSetting(
      context.deps.db,
      "panel_domain",
      { customDomain: "panel.example.com", serveOnIp: true },
      new Date(),
    );
    expect(await refusal(point("panel.example.com", { address: OLD }))).toEqual([409, "dns_panel_name"]);
    expect(await refusal(point("*.example.com", { address: OLD }))).toEqual([409, "dns_panel_name"]);
    expect((await pointed("panel.example.com", { node: "main" })).status).toBe("succeeded");
    // With a record of its own, it no longer goes where the wildcard goes.
    expect((await point("*.example.com", { address: OLD })).status).toBe(202);
  });

  it("is a server that doesn't have the site, or that nobody knows", async () => {
    await connect();
    expect(await refusal(point("web.example.com", { node: "front" }))).toEqual([
      409,
      "dns_not_answered_there",
    ]);
    expect(await refusal(point("web.example.com", { node: "elsewhere" }))).toEqual([
      400,
      "dns_unknown_server",
    ]);
    expect((await pointed("far.example.com", { node: "front" })).status).toBe("succeeded");
    expect(recordsOf("far.example.com")).toEqual({ A: [NODE] });
  });

  it("is, to an API key, whatever isn't one name of this panel sent to it", async () => {
    await connect();
    const key = await newKey();
    const ask = (name: string, to: object) =>
      call<ActionEntry>(context.app, `/api/v1/dns/names/${encodeURIComponent(name)}/point`, {
        ...key,
        method: "POST",
        body: { to },
      });
    for (const [name, to] of [
      ["web.example.com", { address: HERE }],
      ["*.example.com", { node: "main" }],
      ["other.example.com", { node: "main" }],
    ] as const) {
      const refused = await ask(name, to);
      expect([refused.status, apiErrorOf(refused).code], name).toEqual([403, "session_required"]);
    }
    const allowed = await ask("web.example.com", { node: "main" });
    expect(allowed.status).toBe(202);
    expect((await ended(allowed.body.id)).status).toBe("succeeded");
  });

  it("is to put back what somebody changed since, here or there", async () => {
    await connect();
    await pointed("web.example.com", { node: "main" });
    await pointed("web.example.com", { address: OLD });
    const [last, first] = await changesNow();
    expect([last?.canUndo, first?.canUndo]).toEqual([true, false]);
    expect(await refusal(send("POST", `/dns/changes/${first?.id}/undo`))).toEqual([409, "dns_changed_later"]);
    const record = aws.zone("example.com").records.find(({ name }) => name === "web.example.com");
    Object.assign(record ?? {}, { values: ["192.0.2.77"] });
    expect(await refusal(send("POST", `/dns/changes/${last?.id}/undo`))).toEqual([
      409,
      "dns_records_changed",
    ]);
    const [{ id } = { id: "" }] = listAccountRows(context.deps.db);
    await send("DELETE", `/dns/accounts/${id}`);
    expect((await changesNow()).map(({ canUndo }) => canUndo)).toEqual([false, false]);
    expect(await refusal(send("POST", `/dns/changes/${last?.id}/undo`))).toEqual([409, "dns_account_gone"]);
  });
});

describe("When something fails on the way", () => {
  /** Answers the next change as it says, once it was made or not. */
  const onChange = (answer: () => { status: number; body: string } | null) => {
    const wait = (request: { method: string }) => {
      if (request.method === "POST") {
        return answer();
      }
      aws.instead.push(wait as never);
      return undefined;
    };
    aws.instead.push(wait as never);
  };

  it("keeps no trace of a change the provider refused", async () => {
    await connect();
    onChange(() => ({
      status: 403,
      body: "<ErrorResponse><Error><Code>AccessDenied</Code><Message>User: arn:aws:iam::1:user/x is not authorized</Message></Error></ErrorResponse>",
    }));
    const { status, error } = await pointed("web.example.com", { node: "main" });
    expect(status).toBe("failed");
    expect(error).toBe("Route 53 refuses: This key is not authorized");
    expect(listChangeRows(context.deps.db)).toEqual([]);
  });

  it("looks whether a change was made when the provider fell silent", async () => {
    await connect();
    onChange(() => null);
    expect((await pointed("web.example.com", { node: "main" })).status).toBe("failed");
    expect(listChangeRows(context.deps.db)).toEqual([]);

    onChange(() => {
      aws.zone("example.com").records.push({ name: "web.example.com", type: "A", ttl: 300, values: [HERE] });
      return null;
    });
    const { status, log } = await pointed("web.example.com", { node: "main" });
    expect(status, log).toBe("succeeded");
    expect(log).toContain("Not every server of the zone is known to answer with it yet.");
    expect(await changesNow()).toHaveLength(1);
  });

  it("keeps what the name had when nobody can say whether it was changed", async () => {
    await connect();
    onChange(() => {
      aws.instead.push(...Array.from({ length: 3 }, () => () => null));
      return null;
    });
    const { status, error } = await pointed("shop.example.com", { node: "main" });
    expect(status).toBe("failed");
    expect(error).toContain("Nobody knows whether it changed the records");
    const [kept] = listChangeRows(context.deps.db);
    expect(kept).toMatchObject({ appliedAt: null, before: [{ type: "CNAME" }] });
  });
});

describe("The certificate of a name that comes here", () => {
  /** As the proxy's own store holds it, once Let's Encrypt gave one. */
  const giveCertificate = ({ dataDir }: TestContext, name: string) => {
    const { certificate, key } = makeCertificate({ names: [name] });
    mkdirSync(join(dataDir, "traefik"), { recursive: true });
    const stored = {
      domain: { main: name },
      certificate: Buffer.from(certificate).toString("base64"),
      key: Buffer.from(key).toString("base64"),
    };
    writeFileSync(
      join(dataDir, "traefik", "acme.json"),
      JSON.stringify({ letsencrypt: { Certificates: [stored] } }),
    );
  };
  const ASKED = "_ask-again.yaml";
  const askedIn = async ({ deps }: TestContext) =>
    (await deps.proxy.readAll()).filter(({ file }) => file === ASKED).length;
  /** Only a real proxy is waited for. */
  const real = ({ docker }: TestContext) => Object.defineProperty(docker, "kind", { value: "swarm" });
  /** Long enough for the certificate to be there first, however busy this computer is. */
  const patient = ({ deps }: TestContext) => {
    const accounts = dnsAccountsOf(deps);
    accounts.timing = { ...accounts.timing, certificateLimitMs: 10_000 };
  };

  it("is asked for again, and waited for", async () => {
    await connect();
    real(context);
    patient(context);
    const asked = await point("web.example.com", { node: "main" });
    await until(
      () => askedIn(context),
      (count) => count === 1,
    );
    // Traefik reads YAML 1.1, and takes no change at all while one of its files has a date in place of a text.
    // 0.42.0 takes the quotes away, on a server that goes back to it.
    const written = readFileSync(join(context.dataDir, "traefik", "dynamic", ASKED), "utf8");
    for (const text of [written, written.replaceAll('"', "")]) {
      const { headers } = parse(text, { version: "1.1" }).http.middlewares["opsifier-asked-again"];
      expect(headers.customResponseHeaders["X-Opsifier-Asked"]).toEqual(expect.any(String));
    }
    giveCertificate(context, "web.example.com");
    const { status, log } = await ended(asked.body.id);
    expect(status, log).toBe("succeeded");
    expect(log).toContain("Asked for the certificate of web.example.com.");
    expect(log).toContain("Its certificate is there.");
  });

  it("is missed out loud when it doesn't come, and the name stays where it was sent", async () => {
    await connect();
    real(context);
    const { status, error } = await pointed("web.example.com", { node: "main" });
    expect(status).toBe("failed");
    expect(error).toContain("web.example.com leads here, but no certificate came.");
    expect(recordsOf("web.example.com")).toEqual({ A: [HERE] });
    expect(await changesNow()).toMatchObject([{ canUndo: true }]);
  });

  it("is the node's to get for a name sent straight to it", async () => {
    await connect();
    real(context);
    patient(context);
    const asked = await point("far.example.com", { node: "front" });
    await until(
      () => askedIn(engine.context),
      (count) => count === 1,
    );
    expect(await askedIn(context)).toBe(0);
    giveCertificate(engine.context, "far.example.com");
    const { status, log } = await ended(asked.body.id);
    expect(status, log).toBe("succeeded");
  });
});
