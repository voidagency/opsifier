import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { connect, createServer } from "node:tls";
import { inspect } from "node:util";
import type {
  ActionEntry,
  ActionPage,
  CertificateCheck,
  CertificateList,
  CreatedApiKey,
  DomainsOverview,
  ImportedCertificate,
} from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { importedCertificates } from "../../core/db/schema";
import { conflict } from "../../core/errors";
import { CERTIFICATES_FILE } from "../../core/proxy";
import type { FakeTools } from "../../core/tools";
import {
  apiErrorOf,
  authPost,
  call,
  createTestContext,
  setupAdmin,
  signInMember,
  TEST_EMAIL,
  TEST_ORIGIN,
  TEST_PASSWORD,
  type TestContext,
} from "../../testing/harness";
import { joinNode, startPanel } from "../../testing/nodes";
import { changeImported, listImported } from "./imported";
import { makeAuthority, makeCertificate, type TestCertificate, type TestCertificateOptions } from "./testing";

const DAY = 24 * 3600 * 1000;
const PATH = "/api/v1/certificates";
const { root, intermediate } = makeAuthority();

const issue = (names: string[], options: TestCertificateOptions = {}): TestCertificate =>
  makeCertificate({ names, by: intermediate, ...options });

/** What an administrator pastes: the certificate with its intermediate, and its key. */
const fileOf = (own: TestCertificate) => ({
  certificate: own.certificate + intermediate.certificate,
  key: own.key,
});

let context: TestContext;
let cookie: string;

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
});

const api = <T = unknown>(method: string, path: string, body?: unknown, as = cookie) =>
  call<T>(context.app, path, { method, cookie: as, body, origin: TEST_ORIGIN });

const list = async (path = PATH) => (await api<CertificateList>("GET", path)).body.certificates;
const checked = async (own: TestCertificate) =>
  (await api<CertificateCheck>("POST", `${PATH}/check`, fileOf(own))).body;

async function importOf(own: TestCertificate): Promise<ImportedCertificate> {
  const result = await api<ImportedCertificate>("POST", PATH, fileOf(own));
  expect(result.status).toBe(201);
  return result.body;
}

/** Days later, when the session is over and the administrator signs in again. */
async function wait(days: number): Promise<void> {
  context.advance(days * DAY);
  const { cookie: next } = await authPost(context.app, "login", {
    email: TEST_EMAIL,
    password: TEST_PASSWORD,
  });
  cookie = next ?? "";
}

const actionsOf = async (type: string) =>
  (await api<ActionPage>("GET", `/api/v1/actions?type=${type}`)).body.items;

const proxyFile = (dataDir = context.dataDir) => join(dataDir, "traefik", "dynamic", CERTIFICATES_FILE);
const storeFile = () => join(context.dataDir, "traefik", "acme.json");
const modeOf = (path: string) => statSync(path).mode & 0o777;

/** The pairs the proxy is given, or null without a file. */
const given = (dataDir?: string): Array<{ certFile: string; keyFile: string }> | null =>
  existsSync(proxyFile(dataDir)) ? parse(readFileSync(proxyFile(dataDir), "utf8")).tls.certificates : null;

/** What the proxy asked for by itself, as it stores it: one certificate for each group of names. */
function seedStore(...groups: Array<[string, ...string[]]>): void {
  mkdirSync(join(context.dataDir, "traefik"), { recursive: true });
  const certificate = Buffer.from(issue(["any.example"]).certificate).toString("base64");
  writeFileSync(
    storeFile(),
    JSON.stringify({
      dns: { Account: null, Certificates: null },
      letsencrypt: {
        Account: { Email: "owner@example.com" },
        Certificates: groups.map(([main, ...sans]) => ({
          domain: { main, ...(sans.length === 0 ? {} : { sans }) },
          certificate,
          key: "aaaa",
          Store: "default",
        })),
      },
    }),
  );
}

const stored = (): string[] =>
  JSON.parse(readFileSync(storeFile(), "utf8")).letsencrypt.Certificates.map(
    ({ domain }: { domain: { main: string } }) => domain.main,
  );

describe("a certificate of one's own", () => {
  beforeEach(async () => {
    context = await createTestContext();
    cookie = await setupAdmin(context.app);
  });

  it("is given to the proxy with its key, in a file nobody else reads", async () => {
    const own = issue(["shop.example", "*.shop.example"]);
    const { certificate, restart } = await importOf(own);
    expect(certificate).toMatchObject({
      domain: "shop.example",
      sans: ["*.shop.example"],
      resolver: "imported",
      issuer: "Example Authority",
      state: "valid",
      imported: true,
    });
    expect(await list()).toEqual([certificate]);

    expect(given()).toEqual([{ certFile: own.certificate + intermediate.certificate, keyFile: own.key }]);
    expect(modeOf(proxyFile())).toBe(0o600);

    // The proxy reads its folder by itself.
    expect(restart).toBeNull();
    expect(await actionsOf("proxy.restart")).toEqual([]);
    expect(await actionsOf("proxy.certificate")).toMatchObject([
      { title: "Import the certificate of shop.example", status: "succeeded", actorEmail: TEST_EMAIL },
    ]);
  });

  it("is one a browser that only knows the authority accepts, whatever the order it was pasted in", async () => {
    const own = issue(["shop.example", "*.shop.example"], { kind: "RSA 2048" });
    const pasted = {
      certificate: root.certificate + intermediate.certificate + own.certificate,
      key: own.key,
    };
    expect((await api("POST", PATH, pasted)).status).toBe(201);
    const [pair] = given() ?? [];
    const server = createServer({ cert: pair?.certFile, key: pair?.keyFile }, (socket) => socket.end());
    server.on("tlsClientError", () => {});
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const reach = (servername: string) =>
      new Promise<string>((resolve) => {
        const socket = connect(
          {
            host: "127.0.0.1",
            port: (server.address() as AddressInfo).port,
            servername,
            ca: [root.certificate],
          },
          () => {
            resolve("accepted");
            socket.end();
          },
        );
        socket.on("error", ({ message }) => resolve(message));
      });
    try {
      expect(await reach("shop.example")).toBe("accepted");
      expect(await reach("www.shop.example")).toBe("accepted");
      expect(await reach("other.example")).toMatch(/does not match/);
    } finally {
      server.close();
    }
  });

  it("is only read when it is checked", async () => {
    seedStore(["shop.example"]);
    const before = readFileSync(storeFile(), "utf8");
    const own = issue(["shop.example"], { notAfter: context.deps.now() + 20 * DAY });
    const result = await api<CertificateCheck>("POST", `${PATH}/check`, {
      certificate: own.certificate,
      key: own.key,
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      names: ["shop.example"],
      issuer: "Example Authority",
      notAfter: new Date(new X509Certificate(own.certificate).validTo).toISOString(),
      warnings: ["intermediate_missing", "expires_soon"],
      replaces: [],
      overlaps: [],
      takesOver: [{ domain: "shop.example", sans: [], left: [] }],
      restartsProxy: true,
    });
    expect(listImported(context.deps.db)).toEqual([]);
    expect(given()).toBeNull();
    expect(readFileSync(storeFile(), "utf8")).toBe(before);
    expect(await actionsOf("proxy.certificate")).toEqual([]);
  });

  it("is refused with what to do about it, and leaves nothing behind", async () => {
    const own = issue(["shop.example"]);
    for (const path of [PATH, `${PATH}/check`]) {
      const refused = await api("POST", path, { ...fileOf(own), key: issue(["shop.example"]).key });
      expect(refused.status).toBe(400);
      expect(apiErrorOf(refused)).toMatchObject({
        code: "certificate_key_mismatch",
        fields: { key: expect.stringMatching(/not the one of the certificate/) },
      });
    }
    expect(await list()).toEqual([]);
    expect(given()).toBeNull();
  });

  it("is refused when the proxy would not read it, before anything makes room for it", async () => {
    const said = "Failed to initialize: failed to retrieve context tls info: x509: negative serial number";
    const files: string[] = [];
    (context.deps.tools as FakeTools).handler = ({ command, args }) => {
      if (command !== "docker" || !args.includes("--tlskey")) {
        return undefined;
      }
      files.push(...["--tlscert", "--tlskey"].map((name) => args[args.indexOf(name) + 1] ?? ""));
      expect(files.slice(-2).map(modeOf)).toEqual([0o600, 0o600]);
      return { exitCode: 1, tail: [said] };
    };

    for (const path of [`${PATH}/check`, PATH]) {
      const refused = await api("POST", path, fileOf(issue(["shop.example"])));
      expect(refused.status).toBe(400);
      expect(apiErrorOf(refused)).toMatchObject({
        code: "certificate_unusable",
        fields: { certificate: expect.stringContaining("(x509: negative serial number)") },
        params: { reason: "x509: negative serial number" },
      });
    }
    expect(await list()).toEqual([]);
    expect(given()).toBeNull();
    expect(files).toHaveLength(4);
    expect(files.filter((file) => existsSync(file))).toEqual([]);
  });

  it("goes by what was read here when nothing else can be asked", async () => {
    (context.deps.tools as FakeTools).handler = () => Promise.reject(new Error("no client"));
    const { certificate } = await importOf(issue(["shop.example"]));
    expect(certificate.state).toBe("valid");
  });

  describe("and those the proxy asked for", () => {
    it("takes the place of the ones that have its names, which the proxy restarts to forget", async () => {
      seedStore(
        ["shop.example"],
        ["www.shop.example"],
        ["*.shop.example"],
        ["a.b.shop.example"],
        ["bank.example"],
      );
      const own = issue(["shop.example", "*.shop.example"]);
      const { takesOver, restartsProxy } = await checked(own);
      expect(takesOver.map(({ domain }) => domain)).toEqual([
        "shop.example",
        "www.shop.example",
        "*.shop.example",
      ]);
      expect(restartsProxy).toBe(true);

      const { restart } = await importOf(own);
      expect(restart).toMatchObject({
        type: "proxy.restart",
        title: "Restart the proxy: importing the certificate of shop.example",
        actorEmail: TEST_EMAIL,
      });
      expect(stored()).toEqual(["a.b.shop.example", "bank.example"]);
      expect(modeOf(storeFile())).toBe(0o600);
      // Its account goes on being the server's.
      expect(JSON.parse(readFileSync(storeFile(), "utf8"))).toMatchObject({
        dns: { Certificates: null },
        letsencrypt: { Account: { Email: "owner@example.com" } },
      });
    });

    it("changes nothing while the restart this needs would be refused", async () => {
      seedStore(["shop.example"], ["bank.example"]);
      context.deps.actions.refuseWith(({ type }) =>
        type === "proxy.restart" ? conflict("panel_updating", "The panel is restarting.") : null,
      );
      const imported = await api("POST", PATH, fileOf(issue(["shop.example"])));
      expect(imported.status).toBe(409);
      expect(apiErrorOf(imported).code).toBe("panel_updating");
      const bank = (await list()).find(({ domain }) => domain === "bank.example");
      const removed = await api("DELETE", `${PATH}/${bank?.id}`, { confirm: "bank.example" });
      expect(removed.status).toBe(409);

      expect(listImported(context.deps.db)).toEqual([]);
      expect(given()).toBeNull();
      expect(stored()).toEqual(["shop.example", "bank.example"]);
      expect(await actionsOf("proxy.certificate")).toEqual([]);
      // One that takes nobody's place needs no restart.
      await importOf(issue(["other.example"]));
    });

    it("leaves the proxy running, and its store alone, when none has its names", async () => {
      seedStore(["*.shop.example"], ["bank.example"]);
      // In whole seconds, which a file's date gives back exactly.
      const past = new Date(Math.floor((context.deps.now() - DAY) / 1000) * 1000);
      utimesSync(storeFile(), past, past);
      const own = issue(["www.shop.example"]);
      expect(await checked(own)).toMatchObject({ takesOver: [], restartsProxy: false });
      expect((await importOf(own)).restart).toBeNull();
      expect(statSync(storeFile()).mtimeMs).toBe(past.getTime());
      expect(await actionsOf("proxy.restart")).toEqual([]);
    });

    it("takes the place of one that has other names besides, and says which are asked for again", async () => {
      seedStore(["panel.shop.example", "panel.203.0.113.10.sslip.io"]);
      const own = issue(["*.shop.example"]);
      expect((await checked(own)).takesOver).toMatchObject([
        { domain: "panel.shop.example", left: ["panel.203.0.113.10.sslip.io"] },
      ]);
      expect((await importOf(own)).restart).not.toBeNull();
      expect(stored()).toEqual([]);
    });
  });

  describe("and those imported before", () => {
    it("replaces one when it has all its names, which is how one is renewed", async () => {
      const first = await importOf(issue(["shop.example", "www.shop.example"]));
      context.advance(1000);
      const bank = await importOf(issue(["bank.example"]));
      context.advance(1000);
      const renewed = issue(["shop.example", "*.shop.example"], { notAfter: context.deps.now() + 300 * DAY });
      const check = await checked(renewed);
      expect(check.replaces).toEqual([
        {
          id: first.certificate.id,
          domain: "shop.example",
          sans: ["www.shop.example"],
          notAfter: first.certificate.notAfter,
        },
      ]);
      expect(check).toMatchObject({ overlaps: [], restartsProxy: false });

      const second = await importOf(renewed);
      expect(await list()).toEqual([bank.certificate, second.certificate]);
      expect(given()?.map(({ certFile }) => new X509Certificate(certFile).subjectAltName)).toEqual([
        "DNS:bank.example",
        "DNS:shop.example, DNS:*.shop.example",
      ]);
      expect(await actionsOf("proxy.restart")).toEqual([]);
    });

    it("leaves one that has more names than it, and says which they have in common", async () => {
      const first = await importOf(issue(["shop.example", "bank.example"]));
      const check = await checked(issue(["shop.example"]));
      expect(check.replaces).toEqual([]);
      expect(check.overlaps).toMatchObject([{ id: first.certificate.id, common: ["shop.example"] }]);
      await importOf(issue(["shop.example"]));
      expect(await list()).toHaveLength(2);
      expect(given()).toHaveLength(2);
    });
  });

  it("goes with its domain typed, without a restart", async () => {
    const { certificate } = await importOf(issue(["shop.example"]));
    await importOf(issue(["bank.example"]));
    const path = `${PATH}/${certificate.id}`;
    const wrong = await api("DELETE", path, { confirm: "bank.example" });
    expect(wrong.status).toBe(409);
    expect(apiErrorOf(wrong).code).toBe("confirmation_mismatch");

    const removed = await api<ActionEntry>("DELETE", path, { confirm: "shop.example" });
    expect(removed.status).toBe(202);
    expect(removed.body).toMatchObject({
      type: "proxy.certificate",
      title: "Remove the certificate of shop.example",
      status: "succeeded",
      actorEmail: TEST_EMAIL,
    });
    expect((await list()).map(({ domain }) => domain)).toEqual(["bank.example"]);
    expect(given()).toHaveLength(1);
    expect((await api("DELETE", path, { confirm: "shop.example" })).status).toBe(404);

    const [last] = await list();
    await api("DELETE", `${PATH}/${last?.id}`, { confirm: "bank.example" });
    // The proxy refuses a file with nothing in it, so the last one takes it along.
    expect(existsSync(proxyFile())).toBe(false);
    expect(await actionsOf("proxy.restart")).toEqual([]);
  });

  it("is an administrator's to import, from a browser", async () => {
    const body = fileOf(issue(["shop.example"]));
    const member = await signInMember(context.app, cookie, "member@example.com", []);
    const key = await api<CreatedApiKey>("POST", "/api/v1/me/api-keys", { name: "ci", level: "write" });
    expect(key.status).toBe(201);
    const headers = { authorization: `Bearer ${key.body.token}` };
    for (const path of [PATH, `${PATH}/check`]) {
      expect((await call(context.app, path, { method: "POST", body, origin: TEST_ORIGIN })).status).toBe(401);
      expect((await api("POST", path, body, member)).status).toBe(403);
      expect((await call(context.app, path, { method: "POST", body, headers })).status).toBe(403);
    }
    expect(await list()).toEqual([]);
  });

  /** Everything under the panel's data, whatever it is. */
  function filesUnder(directory: string): string[] {
    return readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
  }

  it("keeps its key out of every answer, Action, log and file but the proxy's own", async () => {
    const said: unknown[] = [];
    for (const level of ["debug", "info", "warn", "error"] as const) {
      vi.spyOn(context.deps.logger, level).mockImplementation((...args: unknown[]) => {
        said.push(args);
      });
    }
    seedStore(["shop.example"]);
    const own = issue(["shop.example"], { kind: "RSA 2048" });
    const file = fileOf(own);
    const answers = [
      await api("POST", `${PATH}/check`, file),
      await api("POST", PATH, file),
      await api("POST", PATH, { ...file, certificate: "nothing" }),
      await api("POST", PATH, { ...file, key: own.key.replace("PRIVATE", "OPENSSH PRIVATE") }),
      await api("POST", PATH, { ...file, key: own.key.repeat(20) }),
      await api("POST", PATH, { ...file, key: own.key.slice(0, 700) }),
      await api("POST", PATH, { ...file, more: own.key }),
      await api("GET", PATH),
      await api("GET", "/api/v1/actions"),
      await api("GET", "/api/v1/domains"),
      await api("GET", "/api/v1/server-purpose"),
    ];
    expect(answers.map(({ status }) => status)).toEqual([
      200, 201, 400, 400, 400, 400, 400, 200, 200, 200, 200,
    ]);
    // The proxy's folder can't be written: the import fails on the server's own side, and says so in its log.
    rmSync(proxyFile());
    mkdirSync(join(proxyFile(), "in the way"), { recursive: true });
    const failed = await api("POST", PATH, fileOf(issue(["shop.example"], { keys: own.keys })));
    expect(failed.status).toBe(500);
    rmSync(proxyFile(), { recursive: true });
    await importOf(own);

    const lines = own.key.split("\n").filter((line) => /^[\w+/=]{40,}$/.test(line));
    expect(lines.length).toBeGreaterThan(20);
    const written = [
      ...answers.map(({ body }) => JSON.stringify(body)),
      JSON.stringify(failed.body),
      inspect(said, { depth: 10, maxStringLength: null, maxArrayLength: null }),
      ...filesUnder(context.dataDir)
        .filter((path) => path !== proxyFile())
        .map((path) => readFileSync(path, "latin1")),
    ].join("\n");
    expect(said.length).toBeGreaterThan(0);
    expect(lines.filter((line) => written.includes(line))).toEqual([]);
    expect(readFileSync(proxyFile(), "utf8")).toContain(lines[0]);
  });

  describe("when something fails", () => {
    it("changes nothing if the proxy can't be given it", async () => {
      const { certificate } = await importOf(issue(["shop.example"]));
      seedStore(["shop.example"]);
      const before = given();
      const failure = changeImported(context.deps, { remove: listImported(context.deps.db) }, async () => {
        expect(given()).toBeNull();
        throw new Error("The disk is full.");
      });
      await expect(failure).rejects.toMatchObject({ status: 500, code: "certificate_not_applied" });
      expect(await list()).toContainEqual(certificate);
      expect(given()).toEqual(before);
      expect(stored()).toEqual(["shop.example"]);
    });

    it("takes the next one all the same", async () => {
      mkdirSync(join(proxyFile(), "in the way"), { recursive: true });
      const refused = await api("POST", PATH, fileOf(issue(["shop.example"])));
      expect(refused.status).toBe(500);
      expect(apiErrorOf(refused).code).toBe("certificate_not_applied");
      expect(await list()).toEqual([]);
      expect(await actionsOf("proxy.certificate")).toEqual([]);
      rmSync(proxyFile(), { recursive: true });
      await importOf(issue(["shop.example"]));
    });

    it("only undoes its own change, not the one of an import that came meanwhile", async () => {
      vi.spyOn(context.deps.proxy, "writeOwnFile").mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        throw new Error("The disk is full.");
      });
      const results = await Promise.all(
        ["a.example.com", "b.example.com"].map((name) => api("POST", PATH, fileOf(issue([name])))),
      );
      expect(results.map(({ status }) => status).sort()).toEqual([201, 500]);
      expect(await list()).toHaveLength(1);
      expect(given()).toHaveLength(1);
    });
  });

  it("goes in along with others that come at the same time", async () => {
    const names = ["a.example.com", "b.example.com", "c.example.com", "d.example.com"];
    seedStore(...names.map((name): [string] => [name]), ["bank.example"]);
    await Promise.all(names.map((name) => importOf(issue([name]))));
    expect((await list()).filter(({ imported }) => imported).map(({ domain }) => domain)).toEqual(names);
    expect(given()).toHaveLength(names.length);
    expect(stored()).toEqual(["bank.example"]);
  });

  describe("at the next start of the panel", () => {
    it("is given to the proxy again", async () => {
      const own = issue(["shop.example"]);
      await importOf(own);
      const before = given();
      rmSync(proxyFile());
      await context.restart();
      expect(given()).toEqual(before);
      expect(modeOf(proxyFile())).toBe(0o600);
    });

    it("leaves no file of them when there are none", async () => {
      mkdirSync(join(context.dataDir, "traefik", "dynamic"), { recursive: true });
      writeFileSync(proxyFile(), "tls: { certificates: [] }\n");
      await context.restart();
      expect(existsSync(proxyFile())).toBe(false);
    });

    it("doesn't keep the panel from starting", async () => {
      await importOf(issue(["shop.example"]));
      rmSync(proxyFile());
      mkdirSync(join(proxyFile(), "in the way"), { recursive: true });
      const next = await context.restart();
      expect((await call(next.app, "/api/v1/health")).status).toBe(200);
    });

    it("goes without the one whose key can't be read, which the list says", async () => {
      const lost = await importOf(issue(["shop.example"]));
      await importOf(issue(["bank.example"]));
      context.deps.db
        .update(importedCertificates)
        .set({ sealedKey: context.deps.secrets.seal("something else", "another use") })
        .where(eq(importedCertificates.id, lost.certificate.id))
        .run();
      await context.restart();
      expect(given()?.map(({ certFile }) => new X509Certificate(certFile).subject)).toEqual([
        "CN=bank.example",
      ]);
      expect(await list()).toMatchObject([
        { domain: "bank.example", state: "valid" },
        { domain: "shop.example", state: "unreadable" },
      ]);
    });
  });

  it("stays as it is, and closed, when a password is put on every site", async () => {
    await importOf(issue(["shop.example"]));
    const before = readFileSync(proxyFile(), "utf8");
    const protectedNow = await api("PUT", "/api/v1/server-purpose", { purpose: "staging" });
    expect(protectedNow.status).toBe(200);
    expect(readFileSync(proxyFile(), "utf8")).toBe(before);
    expect(modeOf(proxyFile())).toBe(0o600);
  });

  describe("seen from the domains it covers", () => {
    const tlsOf = async (host: string) =>
      (await api<DomainsOverview>("GET", "/api/v1/domains")).body.domains.find((one) => one.host === host)
        ?.tls;

    beforeEach(async () => {
      for (const [host, wildcard] of [
        ["www.shop.example", false],
        ["shop.example", true],
        ["bank.example", false],
      ] as const) {
        const added = await api("POST", "/api/v1/domains/custom", {
          host,
          wildcard,
          servers: [{ url: "http://192.0.2.9" }],
          ...(wildcard ? { certificateResolver: "letsencrypt" } : {}),
        });
        expect(added.status).toBe(201);
      }
    });

    it("is the certificate they have, a wildcard's included", async () => {
      expect(await tlsOf("shop.example")).toBe("unverified");
      await importOf(issue(["*.shop.example"]));
      expect(await tlsOf("www.shop.example")).toBe("issued");
      expect(await tlsOf("shop.example")).toBe("issued");
      expect(await tlsOf("bank.example")).toBe("pending");
    });

    it("is close to its end a month before, as nothing renews it, and is not one any more after", async () => {
      const now = context.deps.now();
      await importOf(issue(["*.shop.example"], { notAfter: now + 31 * DAY }));
      await importOf(issue(["bank.example"], { notAfter: now + DAY }));
      expect(await tlsOf("www.shop.example")).toBe("issued");
      expect(await tlsOf("bank.example")).toBe("expiring");
      await wait(2);
      expect(await tlsOf("www.shop.example")).toBe("expiring");
      expect(await tlsOf("bank.example")).toBe("expired");
      expect(await list()).toMatchObject([{ state: "expiring" }, { state: "expired" }]);
    });

    it("is still awaited before its first day", async () => {
      await importOf(
        issue(["*.shop.example"], {
          notBefore: context.deps.now() + 2 * DAY,
          notAfter: context.deps.now() + 90 * DAY,
        }),
      );
      expect(await tlsOf("www.shop.example")).toBe("pending");
      await wait(3);
      expect(await tlsOf("www.shop.example")).toBe("issued");
    });
  });
});

describe("a certificate of one's own, for a node", () => {
  it("is imported from the panel and kept by the node, whose proxy serves it", async () => {
    const panel = await startPanel();
    context = panel.context;
    cookie = await setupAdmin(context.app);
    const engine = await joinNode(panel, cookie, "edge");
    try {
      const path = "/api/v1/nodes/edge/certificates";
      const file = fileOf(issue(["shop.example"]));
      const check = await api<CertificateCheck>("POST", `${path}/check`, file);
      expect(check).toMatchObject({ status: 200, body: { names: ["shop.example"], restartsProxy: false } });

      const { status, body } = await api<ImportedCertificate>("POST", path, file);
      expect(status).toBe(201);
      expect(body.restart).toBeNull();
      expect(await list(path)).toEqual([body.certificate]);
      expect(await list()).toEqual([]);
      expect(given(engine.context.dataDir)).toHaveLength(1);
      expect(given()).toBeNull();

      const removed = await api<ActionEntry>("DELETE", `${path}/${body.certificate.id}`, {
        confirm: "shop.example",
      });
      expect(removed).toMatchObject({ status: 202, body: { node: "edge", actorEmail: TEST_EMAIL } });
      expect(given(engine.context.dataDir)).toBeNull();
    } finally {
      await engine.close();
    }
  });
});
