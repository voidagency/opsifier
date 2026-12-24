import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionDetail, CreatedApiKey, DnsNameDetail, DnsNameList } from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dnsAccountsOf } from "../../../apps/server/src/features/dns/accounts";
import { Route53 } from "../../../apps/server/src/features/dns/route53";
import { siteRelaysOf } from "../../../apps/server/src/features/site-relay/panel";
import { putSetting } from "../../../apps/server/src/features/system/repo";
import { SERVER_IP_KEY } from "../../../apps/server/src/features/system/service";
import { call, listenOnLoopback, setupAdmin, TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { as, startPanel } from "../../../apps/server/src/testing/nodes";
import { Route53StandIn, STAND_IN_SERVERS } from "../../../apps/server/src/testing/route53";
import { cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

const HERE = "192.0.2.1";
const OLD = "198.51.100.9";
const KEY = { accessKeyId: "AKIAEXAMPLEEXAMPLE00", secretAccessKey: "not/a+real=secret" };

let panel: Awaited<ReturnType<typeof startPanel>>;
let server: Awaited<ReturnType<typeof listenOnLoopback>>;
let folder: string;
let cli: TestedCli;
let key: string;
let aws: Route53StandIn;
let admin: string;

const french = () => ({ LANG: "fr_FR.UTF-8", OPSIFIER_URL: server.url, OPSIFIER_API_KEY: key });
/** A line of a table, one bar between its cells. */
const lines = (text: string) => text.split("\n").map((line) => line.trim().replace(/ {2,}/g, " | "));
const addressOf = (name: string) => aws.recordsOf("example.com", name).A ?? [];

beforeAll(async () => {
  aws = new Route53StandIn({ ...KEY });
  aws.zones = [
    {
      id: "Z0EXAMPLE",
      name: "example.com",
      records: [
        { name: "example.com", type: "SOA", ttl: 900, values: ["ns-1. host. 1 7200 900 1209600 300"] },
        { name: "*.example.com", type: "A", ttl: 600, values: [OLD] },
        { name: "blog.example.com", type: "A", ttl: 300, values: [HERE] },
      ],
    },
  ];
  panel = await startPanel();
  const { app, deps } = panel.context;
  putSetting(deps.db, SERVER_IP_KEY, HERE, new Date());
  siteRelaysOf(deps).resolve = async () => ({ addresses: [], complete: true });
  const accounts = dnsAccountsOf(deps);
  accounts.access = {
    open: ({ zoneIds, ...secret }) =>
      new Route53({ key: secret, zoneIds, http: aws.fetch, retryDelaysMs: [] }),
    nameServers: async () => STAND_IN_SERVERS,
    atServers: () => async () => null,
  };
  accounts.timing = {
    askEveryMs: 2,
    spreadLimitMs: 200,
    certificateAskedAtMs: [0],
    certificateLimitMs: 40,
  };
  admin = await setupAdmin(app);
  const post = <T>(path: string, body: unknown) => call<T>(app, `/api/v1${path}`, { ...as(admin), body });
  server = await listenOnLoopback(app);
  folder = await mkdtemp(join(tmpdir(), "opsifier-dns-"));
  key = (await post<CreatedApiKey>("/me/api-keys", { name: "dns", level: "write" })).body.token;
  cli = cliFor({ url: server.url, key }, folder, (code) =>
    post(`/auth/cli/requests/${code}/approve`, { currentPassword: TEST_PASSWORD }),
  );
  await post("/projects", { name: "shop" });
  // Over plain HTTP: nothing here gets a certificate, and a change waits for one.
  await post("/projects/shop/services/definition", {
    name: "web",
    source: { type: "image", image: "nginx:1" },
    domains: ["shop.example.com", "blog.example.com"].map((host) => ({ host, port: 80, https: false })),
    deploy: false,
  });
});

afterAll(async () => {
  await server.close();
  await panel.context.close();
  await rm(folder, { recursive: true, force: true });
});

describe("opsifier dns", () => {
  it("says how to begin while no account is connected", async () => {
    const empty = await cli.run(["dns", "--text"]);
    expect(empty.code, empty.stderr).toBe(0);
    expect(empty.stdout).toContain("Settings, DNS");
    const made = await call(panel.context.app, "/api/v1/dns/accounts", {
      ...as(admin),
      body: { name: "Domains", ...KEY },
    });
    expect(made.status).toBe(201);
  });

  it("lists each name with where it leads and what answers on it", async () => {
    const listed = await cli.run(["dns", "--text"]);
    expect(lines(listed.stdout)).toEqual([
      "NAME | STATE | LEADS TO | ANSWERED BY | NOTE",
      `blog.example.com | here | ${HERE} | shop/web`,
      `shop.example.com | elsewhere | ${OLD} (like *.example.com) | shop/web`,
      "",
    ]);
    expect(jsonOf<DnsNameList>(await cli.run(["dns"])).names).toHaveLength(2);
    const shown = await cli.run(["dns", "show", "shop.example.com", "--text"], { env: french() });
    expect(shown.stdout).toContain(`shop.example.com mène à ${OLD} (comme *.example.com).`);
  });

  it("says what a change would do, and makes it only once it is confirmed", async () => {
    const checked = await cli.run(["dns", "point", "shop.example.com", "--check", "--text"]);
    expect(checked.stdout).toContain(`shop.example.com leads to ${OLD} (like *.example.com).`);
    expect(checked.stdout).toContain(`It would lead to ${HERE}.`);
    expect(checked.stdout).toContain("for 600 seconds");
    expect(addressOf("shop.example.com")).toEqual([]);

    const asked = await cli.run(["dns", "point", "shop.example.com"]);
    expect([asked.code, errorOf(asked).code]).toEqual([2, "confirmation_required"]);
    expect(addressOf("shop.example.com")).toEqual([]);

    const pointed = await cli.run(["dns", "point", "shop.example.com", "--yes", "--wait"]);
    expect(pointed.code, pointed.stderr).toBe(0);
    expect(jsonOf<ActionDetail>(pointed).status).toBe("succeeded");
    expect(addressOf("shop.example.com")).toEqual([HERE]);
    expect(addressOf("*.example.com")).toEqual([OLD]);
  });

  it("goes on without asking for a name that is there already", async () => {
    const before = aws.asked.length;
    const again = await cli.run(["dns", "point", "blog.example.com", "--wait", "--text"]);
    expect(again.code, again.stderr).toBe(0);
    const asked = aws.asked.slice(before);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter((request) => !request.startsWith("GET "))).toEqual([]);
  });

  it("shows what was changed, and puts the last change of a name back", async () => {
    const changes = await cli.run(["dns", "changes", "--text"]);
    expect(lines(changes.stdout)[0]).toBe("CHANGED | NAME | FROM | NOW | BY | NOTE");
    expect(lines(changes.stdout)[1]).toMatch(
      new RegExp(`shop\\.example\\.com \\| ${OLD} \\| ${HERE} \\| [^|]+@`),
    );
    const asked = await cli.run(["dns", "undo", "shop.example.com"]);
    expect(errorOf(asked).message).toContain(`It would lead to ${OLD} again`);

    const undone = await cli.run(["dns", "undo", "SHOP.example.com.", "--yes", "--wait"]);
    expect(undone.code, undone.stderr).toBe(0);
    expect(addressOf("shop.example.com")).toEqual([]);
    expect((await cli.run(["dns", "changes", "--text"])).stdout).toContain("put back since");
    const nothing = await cli.run(["dns", "undo", "blog.example.com", "--yes"]);
    expect([nothing.code, errorOf(nothing).code]).toEqual([5, "not_found"]);
  });

  it("leaves to a person what a key may not do", async () => {
    const outside = ["dns", "point", "shop.example.com", "--to", "203.0.113.99", "--yes", "--wait"];
    const refused = await cli.run(outside);
    expect(errorOf(refused).code).toBe("session_required");
    expect(errorOf(await cli.run(["dns", "accounts"])).code).toBe("session_required");
    expect(addressOf("shop.example.com")).toEqual([]);

    expect((await cli.signIn()).code).toBe(0);
    const done = await cli.run(outside);
    expect(done.code, done.stderr).toBe(0);
    expect(addressOf("shop.example.com")).toEqual(["203.0.113.99"]);
    const accounts = await cli.run(["dns", "accounts", "--text"]);
    expect(lines(accounts.stdout).slice(0, 2)).toEqual([
      "ACCOUNT | DOMAIN | USES THESE RECORDS | NOTE",
      "Domains | example.com | yes",
    ]);
    expect(accounts.stdout).not.toContain(KEY.secretAccessKey);
  });

  it("names the servers it knows when one isn't among them, and refuses what it can't change", async () => {
    const unknown = await cli.run(["dns", "point", "blog.example.com", "--to", "north"]);
    expect(errorOf(unknown)).toMatchObject({
      code: "dns_unknown_server",
      message: "This panel knows no server north with an address. It has: main.",
    });
    aws.zones[0]?.records.push(
      ...["a", "b"].map((identifier) => ({
        name: "near.example.com",
        type: "A",
        ttl: 60,
        values: [OLD],
        identifier,
      })),
    );
    const locked = await cli.run(["dns", "point", "near.example.com", "--yes"]);
    expect([locked.code, errorOf(locked).code]).toEqual([6, "dns_routing_policy"]);
    const looked = jsonOf<DnsNameDetail>(await cli.run(["dns", "show", "near.example.com"]));
    expect(looked.locked).toBe("routing_policy");
  });
});
