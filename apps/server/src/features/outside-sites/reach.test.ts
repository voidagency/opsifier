import { once } from "node:events";
import { createServer as createPlain, type RequestListener, type Server } from "node:http";
import { createServer as createSecure } from "node:https";
import { type AddressInfo, createServer as createSilent, type Server as SocketServer } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeCertificate, type TestCertificate } from "../certificates/testing";
import { NoAnswer, network } from "./reach";

const asked = vi.hoisted(() => ({ lookup: vi.fn(), records: vi.fn() }));
vi.mock("node:dns/promises", async (original) => ({
  ...(await original<typeof import("node:dns/promises")>()),
  lookup: asked.lookup,
  Resolver: class {
    cancel() {}
    resolve4 = (name: string) => asked.records("A", name);
    resolveMx = (name: string) => asked.records("MX", name);
    resolveTxt = (name: string) => asked.records("TXT", name);
    resolveCaa = (name: string) => asked.records("CAA", name);
  },
}));

const HOST = "www.shop.example";
const DAY = 86_400_000;
const HERE = [{ address: "127.0.0.1", family: 4 as const }];
const signal = new AbortController().signal;
const running: SocketServer[] = [];

afterEach(() => {
  for (const server of running.splice(0)) {
    server.close();
    (server as Server).closeAllConnections?.();
  }
});
beforeEach(() => {
  asked.lookup.mockReset();
  asked.records.mockReset();
});

async function listen(server: SocketServer): Promise<number> {
  running.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

const site = async (
  shown: TestCertificate,
  answer: RequestListener = (_, response) => response.end("Shop"),
) =>
  new URL(
    `https://${HOST}:${await listen(createSecure({ key: shown.key, cert: shown.certificate }, answer))}/fr?a=1`,
  );
const good = () => makeCertificate({ names: [HOST] });
const read = (url: URL, trust?: string, maxBytes = 1024) =>
  network.get(url, { addresses: HERE, maxBytes, trust }, signal);
const silence = (work: Promise<unknown>) =>
  work.then(
    () => "answered",
    (error) => (error instanceof NoAnswer ? error.why : error),
  );

describe("where a name leads", () => {
  it("is nowhere private, and is told apart from nowhere at all", async () => {
    asked.lookup.mockResolvedValue([{ address: "192.0.43.8", family: 4 }]);
    expect(await network.addresses(HOST, signal)).toEqual([{ address: "192.0.43.8", family: 4 }]);
    asked.lookup.mockResolvedValue([
      { address: "192.0.43.8", family: 4 },
      { address: "10.0.0.4", family: 4 },
    ]);
    expect(await silence(network.addresses(HOST, signal))).toBe("private");
    asked.lookup.mockRejectedValue(Object.assign(new Error("no"), { code: "ENOTFOUND" }));
    expect(await silence(network.addresses(HOST, signal))).toBe("no_name");
  });

  it("isn't waited for once nobody wants it", async () => {
    asked.lookup.mockReturnValue(new Promise(() => {}));
    const stop = new AbortController();
    const waiting = network.addresses(HOST, stop.signal);
    stop.abort(new Error("Cancelled."));
    await expect(waiting).rejects.toThrow("Cancelled.");
    const nowhere = new URL(`https://${HOST}/`);
    await expect(network.certificate(nowhere, HERE, stop.signal)).rejects.toThrow("Cancelled.");
  });
});

describe("the certificate a visitor is shown", () => {
  const authority = makeCertificate({ commonName: "Test Authority", authority: true });

  it.each([
    ["ended", { notBefore: Date.now() - 100 * DAY, notAfter: Date.now() - DAY }],
    ["too_early", { notBefore: Date.now() + DAY }],
    ["other_name", { names: ["other.example"] }],
    ["untrusted", {}],
  ])("is %s", async (problem, options) => {
    const url = await site(makeCertificate({ names: [HOST], ...options }));
    expect(await network.certificate(url, HERE, signal)).toMatchObject({ problem });
  });

  it("is short of its chain when only that is missing, and is then good for its own pages", async () => {
    const shown = makeCertificate({ names: [HOST, `*.${HOST}`], by: authority });
    const url = await site(shown);
    const found = await network.certificate(url, HERE, signal);
    expect(found).toMatchObject({ problem: "chain", issuer: "Test Authority", names: [HOST, `*.${HOST}`] });
    expect(Math.round((found.end - Date.now()) / DAY)).toBe(89);

    expect(await silence(read(url))).toBe("certificate");
    expect(await read(url, found.pem)).toMatchObject({ status: 200, body: "Shop" });
    // It vouches for itself, and for no other.
    expect(await silence(read(await site(good()), found.pem))).toBe("certificate");
  });

  it("is not there when nobody answers, or not in that language", async () => {
    const port = await listen(createSilent((socket) => socket.end()));
    expect(await silence(network.certificate(new URL(`https://${HOST}:${port}/`), HERE, signal))).toBe("cut");
    running.pop()?.close();
    expect(await silence(network.certificate(new URL(`https://${HOST}:${port}/`), HERE, signal))).toBe(
      "refused",
    );
    const plain = await listen(createPlain((_, response) => response.end()));
    expect(await silence(network.certificate(new URL(`https://${HOST}:${plain}/`), HERE, signal))).toBe(
      "failed",
    );
  });
});

describe("an answer", () => {
  it("is the one a visitor gets, with each of its headers", async () => {
    const shown = good();
    const requests: unknown[] = [];
    const url = await site(shown, (request, response) => {
      requests.push([request.method, request.url, request.headers.host, request.headers["user-agent"]]);
      response.writeHead(404, [
        ["Set-Cookie", "a=1"],
        ["Set-Cookie", "b=2"],
        ["X-Frame-Options", "DENY"],
        ["X-Frame-Options", "SAMEORIGIN"],
        ["Content-Type", "text/html; charset=iso-8859-1"],
      ] as never);
      response.end(Buffer.from("Déjà vu", "latin1"));
    });
    expect(await read(url, shown.certificate)).toMatchObject({
      status: 404,
      body: "Déjà vu",
      cut: false,
      headers: { "set-cookie": "a=1, b=2", "x-frame-options": "DENY, SAMEORIGIN" },
    });
    expect(requests).toEqual([["GET", "/fr?a=1", url.host, "Opsifier-Site-Checks/1.0"]]);
  });

  it("is read as far as is useful, and unpacked when it comes packed", async () => {
    const shown = good();
    const long = await site(shown, (_, response) => response.end("x".repeat(5000)));
    expect(await read(long, shown.certificate, 100)).toMatchObject({ body: "x".repeat(100), cut: true });

    const packed = await site(shown, (_, response) => {
      response.writeHead(200, { "content-encoding": "gzip" });
      response.end(gzipSync("Shop ".repeat(1000)));
    });
    expect(await read(packed, shown.certificate, 10)).toMatchObject({ body: "Shop Shop ", cut: true });
    expect(await read(packed, shown.certificate, 10_000)).toMatchObject({ cut: false });
    const broken = await site(shown, (_, response) => {
      response.writeHead(200, { "content-encoding": "gzip" });
      response.end("not packed at all");
    });
    expect(await silence(read(broken, shown.certificate))).toBe("failed");
  });

  it("over plain http is asked for as any other", async () => {
    const port = await listen(
      createPlain((_, response) => response.writeHead(301, { location: `https://${HOST}/` }).end()),
    );
    expect(await read(new URL(`http://${HOST}:${port}/`))).toMatchObject({
      status: 301,
      headers: { location: `https://${HOST}/` },
    });
  });

  it("that never comes says why, unless nobody waits for it any more", async () => {
    const shown = good();
    const url = await site(shown, (request) => request.socket.destroy());
    expect(await silence(read(url, shown.certificate))).toBe("cut");
    expect(await silence(read(await site(makeCertificate({ names: ["other.example"] }))))).toBe(
      "certificate",
    );

    const mute = await site(shown, () => {});
    const stop = new AbortController();
    const waiting = network.get(
      mute,
      { addresses: HERE, maxBytes: 10, trust: shown.certificate },
      stop.signal,
    );
    stop.abort(new Error("Cancelled."));
    await expect(waiting).rejects.toThrow("Cancelled.");
  });
});

describe("the records of a name", () => {
  it("are written as people write them", async () => {
    asked.records.mockImplementation(
      async (type: string) =>
        ({
          MX: [{ priority: 10, exchange: "mail.shop.example" }],
          TXT: [["v=spf1 ", "-all"]],
          CAA: [
            { critical: 0, issue: "ca.example" },
            { critical: 128, iodef: "mailto:a@shop.example" },
          ],
        })[type],
    );
    expect(await network.records("MX", "shop.example", signal)).toEqual(["10 mail.shop.example"]);
    expect(await network.records("TXT", "shop.example", signal)).toEqual(["v=spf1 -all"]);
    expect(await network.records("CAA", "shop.example", signal)).toEqual([
      '0 issue "ca.example"',
      '128 iodef "mailto:a@shop.example"',
    ]);
  });

  it("are none when there is none, and unknown when nobody answers", async () => {
    const failing = (code: string) =>
      asked.records.mockRejectedValue(Object.assign(new Error(code), { code }));
    failing("ENODATA");
    expect(await network.records("A", "shop.example", signal)).toEqual([]);
    failing("ENOTFOUND");
    expect(await network.records("A", "shop.example", signal)).toEqual([]);
    for (const code of ["ETIMEOUT", "ESERVFAIL", "ECONNREFUSED"]) {
      failing(code);
      expect(await network.records("A", "shop.example", signal)).toBeNull();
    }
  });
});
