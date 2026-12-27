import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CertificateList } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { HANDED_CERTIFICATES_FILE } from "../../core/proxy";
import { call, createTestContext, setupAdmin, TEST_ORIGIN, type TestContext } from "../../testing/harness";
import { until } from "../../testing/nodes";
import { putSetting } from "../system/repo";
import { SERVER_IP_KEY } from "../system/service";
import { giveCertificates, onlyFor, takeCertificates } from "./hand-over";
import { listHanded } from "./handed";
import { OWN_FILE, ownTurnOf } from "./own-turn";
import { makeCertificate, type TestCertificate } from "./testing";

const DAY = 24 * 3600 * 1000;
const HERE = "192.0.2.1";

let context: TestContext;
let admin: string;
/** Where every name leads. */
let leads: string;

beforeEach(async () => {
  context = await createTestContext();
  admin = await setupAdmin(context.app);
  leads = HERE;
  putSetting(context.deps.db, SERVER_IP_KEY, HERE, new Date());
  const own = ownTurnOf(context.deps);
  own.resolve = async () => ({ addresses: [leads], complete: true });
  own.timing = { askEveryMs: 5, limitMs: 200 };
});

afterEach(() => context.close());

const api = <T>(method: string, path: string, body?: unknown) =>
  call<T>(context.app, `/api/v1${path}`, { method, cookie: admin, origin: TEST_ORIGIN, body });

/** Good from `from` to `to`, in days from now. */
const issue = (names: string[], from = -10, to = 80): TestCertificate =>
  makeCertificate({
    names,
    notBefore: new Date(context.deps.now() + from * DAY),
    notAfter: new Date(context.deps.now() + to * DAY),
  });
const given = ({ certificate, key }: TestCertificate) => ({ chain: certificate, key });

/** What the proxy asked for itself. */
function store(...held: Array<{ names: string[]; own: TestCertificate }>): void {
  mkdirSync(join(context.dataDir, "traefik"), { recursive: true });
  const Certificates = held.map(({ names: [main, ...sans], own }) => ({
    domain: { main, ...(sans.length > 0 ? { sans } : {}) },
    certificate: Buffer.from(own.certificate).toString("base64"),
    key: Buffer.from(own.key).toString("base64"),
  }));
  writeFileSync(
    join(context.dataDir, "traefik", "acme.json"),
    JSON.stringify({ letsencrypt: { Certificates } }),
  );
}

const fileOf = async (name: string) =>
  (await context.deps.proxy.readAll()).find(({ file }) => file === name)?.config as
    | { tls: { certificates?: unknown[]; stores?: unknown } }
    | undefined;
const handedNames = () => listHanded(context.deps.db).map(({ names }) => names);
const listed = async () => (await api<CertificateList>("GET", "/certificates")).body.certificates;

describe("certificates handed from one server to another", () => {
  it("are served at once, and never shown", async () => {
    const own = issue(["shop.example.com"]);
    await takeCertificates(context.deps, [given(own)]);
    expect((await fileOf(HANDED_CERTIFICATES_FILE))?.tls.certificates).toEqual([
      { certFile: expect.stringContaining("BEGIN CERTIFICATE"), keyFile: expect.stringContaining("PRIVATE") },
    ]);
    const path = join(context.dataDir, "traefik", "dynamic", HANDED_CERTIFICATES_FILE);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(parse(readFileSync(path, "utf8"), { version: "1.1" })).toHaveProperty("tls.certificates");

    const [certificate] = await listed();
    expect(certificate).toMatchObject({ domain: "shop.example.com", handed: true, imported: false });
    expect(JSON.stringify(await listed())).not.toContain("PRIVATE");
    expect(listHanded(context.deps.db)[0]?.sealedKey).not.toContain("PRIVATE");

    const removed = await api("DELETE", `/certificates/${certificate?.id}`, { confirm: "shop.example.com" });
    expect(removed.status, JSON.stringify(removed.body)).toBeLessThan(300);
    expect(await fileOf(HANDED_CERTIFICATES_FILE)).toBeUndefined();
  });

  it("only go to a server for what is its own", async () => {
    const [long, short] = [issue(["shop.example.com"], -1, 89), issue(["shop.example.com"], -60, 30)];
    store(
      { names: ["shop.example.com"], own: short },
      {
        names: ["bank.example.com", "shop.example.com"],
        own: issue(["bank.example.com", "shop.example.com"]),
      },
      { names: ["*.example.com"], own: issue(["*.example.com"]) },
      { names: ["late.example.com"], own: issue(["late.example.com"], -100, -10) },
    );
    await takeCertificates(context.deps, [given(long)]);
    const theirs = new Set(["shop.example.com", "late.example.com"]);
    const chosen = await giveCertificates(context.deps, [...theirs], theirs);
    expect(chosen.map(({ chain }) => chain.trim())).toEqual([long.certificate.trim()]);

    // Whatever another server sends is held to the same.
    const sent = [given(short), given(issue(["panel.example.com"])), { chain: "nothing", key: "of use" }];
    expect(onlyFor(sent, theirs, context.deps.now())).toEqual([given(short)]);
  });

  it("are left out when this server has better", async () => {
    store({ names: ["shop.example.com"], own: issue(["shop.example.com"], -1, 89) });
    await api("POST", "/certificates", {
      certificate: issue(["*.bank.example"]).certificate,
      key: "not its key",
    });
    await takeCertificates(context.deps, [given(issue(["shop.example.com"], -60, 30))]);
    expect(handedNames()).toEqual([]);

    const brought = issue(["*.bank.example"]);
    const imported = await api("POST", "/certificates", {
      certificate: brought.certificate,
      key: brought.key,
    });
    expect(imported.status, JSON.stringify(imported.body)).toBe(201);
    await takeCertificates(context.deps, [given(issue(["one.bank.example"]))]);
    expect(handedNames()).toEqual([]);
  });

  it("give way to one an administrator brings", async () => {
    await takeCertificates(context.deps, [given(issue(["one.bank.example"]))]);
    expect(handedNames()).toEqual([["one.bank.example"]]);
    const brought = issue(["*.bank.example"]);
    await api("POST", "/certificates", { certificate: brought.certificate, key: brought.key });
    expect(handedNames()).toEqual([]);
    expect(await fileOf(HANDED_CERTIFICATES_FILE)).toBeUndefined();
  });

  it("take the place of one that has ended", async () => {
    store(
      { names: ["shop.example.com"], own: issue(["shop.example.com"], -100, -10) },
      { names: ["other.example.com"], own: issue(["other.example.com"]) },
    );
    await takeCertificates(context.deps, [given(issue(["shop.example.com"]))]);
    const kept = JSON.parse(readFileSync(join(context.dataDir, "traefik", "acme.json"), "utf8"));
    expect(kept.letsencrypt.Certificates.map((one: { domain: unknown }) => one.domain)).toEqual([
      { main: "other.example.com" },
    ]);
    expect((await listed()).map(({ domain, state }) => [domain, state])).toEqual(
      expect.arrayContaining([
        ["shop.example.com", "valid"],
        ["other.example.com", "valid"],
      ]),
    );
  });
});

describe("a server that was handed a certificate", () => {
  /** Something here answers on the name. */
  beforeEach(async () => {
    await api("POST", "/projects", { name: "shop" });
    await api("POST", "/projects/shop/services", { name: "web" });
    await api("POST", "/projects/shop/services/web/domains", {
      host: "shop.example.com",
      port: 80,
      https: true,
    });
    await takeCertificates(context.deps, [given(issue(["shop.example.com"]))]);
  });

  const look = () => ownTurnOf(context.deps).look();

  it("asks for its own a month before the end, and serves the other until it is there", async () => {
    await look();
    expect(await fileOf(OWN_FILE)).toBeUndefined();

    context.advance(55 * DAY);
    const looking = look();
    const asked = await until(
      () => fileOf(OWN_FILE),
      (file) => file !== undefined,
    );
    expect(asked?.tls.stores).toEqual({
      default: {
        defaultGeneratedCert: { resolver: "letsencrypt", domain: { main: "shop.example.com" } },
      },
    });
    expect(handedNames()).toEqual([["shop.example.com"]]);
    store({ names: ["shop.example.com"], own: issue(["shop.example.com"], -1, 89) });
    await looking;
    expect(handedNames()).toEqual([]);
    expect(await fileOf(HANDED_CERTIFICATES_FILE)).toBeUndefined();
    expect(await fileOf(OWN_FILE)).toBeUndefined();
  });

  it("keeps the other when none comes, and asks again later", async () => {
    context.advance(55 * DAY);
    await look();
    expect(await fileOf(OWN_FILE)).toBeUndefined();
    expect(handedNames()).toEqual([["shop.example.com"]]);
    const first = listHanded(context.deps.db)[0]?.askedAt;
    await look();
    expect(listHanded(context.deps.db)[0]?.askedAt).toEqual(first);
    context.advance(DAY);
    await look();
    expect(listHanded(context.deps.db)[0]?.askedAt).not.toEqual(first);
  });

  it("asks for nothing while the name leads elsewhere", async () => {
    leads = "198.51.100.9";
    context.advance(55 * DAY);
    await look();
    expect(listHanded(context.deps.db)[0]?.askedAt).toBeNull();
  });

  it("leaves the default store to whoever set it", async () => {
    const yaml = "tls:\n  stores:\n    default:\n      defaultCertificate: { certFile: /a, keyFile: /b }\n";
    const set = await api("PUT", "/server/proxy/custom-config", { yaml });
    expect(set.status, JSON.stringify(set.body)).toBeLessThan(300);
    context.advance(55 * DAY);
    await look();
    expect(listHanded(context.deps.db)[0]?.askedAt).toBeNull();
    expect(handedNames()).toEqual([["shop.example.com"]]);
    // From here on its proxy asks by itself, as for any name it has no certificate for.
    context.advance(21 * DAY);
    await look();
    expect(handedNames()).toEqual([]);
  });

  it("forgets it once nothing answers on its names", async () => {
    await api("DELETE", "/projects/shop/services/web", { confirm: "web" });
    await until(
      async () => (await api("GET", "/projects/shop/services/web")).status,
      (status) => status === 404,
    );
    await look();
    expect(handedNames()).toEqual([["shop.example.com"]]);
    context.advance(8 * DAY);
    await look();
    expect(handedNames()).toEqual([]);
  });
});
