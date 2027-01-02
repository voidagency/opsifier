import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** The program of the visitors is plain JavaScript, and is tried here against a real server. */
const { load, watch, pathInside, percentile, summarize } = await import(
  new URL("../site-tests/runner/load.mjs", import.meta.url).href
);

type Answering = (request: IncomingMessage, response: ServerResponse) => void;

/** Two copies are two addresses, and not every machine has a second one of its own. */
const hasTwoAddresses = Object.values(networkInterfaces())
  .flat()
  .some((one) => one?.address === "::1");

let servers: Server[] = [];
let folder: string;

/** A copy of the service, and the port it listens on. */
async function serve(
  answer: Answering,
  port = 0,
  address = "127.0.0.1",
): Promise<{ server: Server; port: number }> {
  const server = createServer(answer);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(port, address, resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

const page: Answering = (_request, response) => response.end("<h1>Shop</h1>");
const answering =
  (status: number, headers: Record<string, string> = {}): Answering =>
  (_request, response) =>
    response.writeHead(status, headers).end();

const asked = (port: number, more: object = {}) => ({
  origin: "https://shop.example.com",
  service: "shop_web",
  port,
  protocol: "http",
  strip: "",
  prefix: "",
  paths: ["/"],
  copies: 1,
  visitors: 4,
  seconds: 0.3,
  uncached: false,
  warmMs: 50,
  startMs: 300,
  ...more,
});
const here = async () => ["127.0.0.1"];
const problemOf = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: { code: string; detail: object }) => ({ code: error.code, ...error.detail }),
  );

beforeEach(() => {
  servers = [];
  folder = mkdtempSync(join(tmpdir(), "opsifier-load-"));
});

afterEach(async () => {
  await Promise.all(
    servers.map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }),
  );
  rmSync(folder, { recursive: true, force: true });
});

describe("many visitors at once", () => {
  it("open the pages in turn, told of the site as its proxy would tell, and count what they got", async () => {
    const seen: IncomingMessage[] = [];
    const { port } = await serve((request, response) => {
      seen.push(request);
      page(request, response);
    });
    const result = await load(asked(port, { paths: ["/", "/contact?a=1"] }), here);
    expect(result.paths).toEqual(["/", "/contact?a=1"]);
    expect(result.requests).toBeGreaterThan(10);
    expect(result).toMatchObject({ failed: 0, failures: [] });
    expect(result.pages).toHaveLength(2);
    expect(result.pages[0].requests + result.pages[1].requests).toBe(result.requests);
    expect(result.perSecond).toBeGreaterThan(10);
    expect(result.p50Ms).toBeLessThanOrEqual(result.p95Ms);
    expect(result.p95Ms).toBeLessThanOrEqual(result.p99Ms);
    expect(result.endedAt - result.startedAt).toBeGreaterThanOrEqual(290);
    // Those who came in before are not in the count.
    expect(seen.length).toBeGreaterThan(result.requests);
    expect(seen[0]?.headers).toMatchObject({
      host: "shop.example.com",
      "x-forwarded-host": "shop.example.com",
      "x-forwarded-proto": "https",
      "x-forwarded-port": "443",
    });
  });

  it.skipIf(!hasTwoAddresses)("are spread evenly over the copies", async () => {
    const counts = [0, 0];
    const counting =
      (copy: 0 | 1): Answering =>
      (request, response) => {
        counts[copy] = (counts[copy] ?? 0) + 1;
        page(request, response);
      };
    const { port } = await serve(counting(0));
    await serve(counting(1), port, "::1");
    const wanted: unknown[] = [];
    await load(asked(port, { copies: 2 }), async (...what: unknown[]) => {
      wanted.push(what);
      return ["127.0.0.1", "::1"];
    });
    expect(wanted).toEqual([["shop_web", 2, 300]]);
    const [one = 0, other = 0] = counts;
    expect(Math.min(one, other) / Math.max(one, other)).toBeGreaterThan(0.5);
  });

  it.skipIf(!hasTwoAddresses)("find a copy that ended again where it came back", async () => {
    let isGone = false;
    let waiting = 0;
    const { port } = await serve((request, response) => {
      if (isGone) {
        // An address that nobody has any more: no answer, and no refusal either.
        waiting += 1;
        return;
      }
      page(request, response);
      setTimeout(() => {
        isGone = true;
      }, 500);
    });
    let cameBack = 0;
    await serve(
      (request, response) => {
        cameBack += 1;
        page(request, response);
      },
      port,
      "::1",
    );
    const from = Date.now();
    const result = await load(asked(port, { seconds: 2.5 }), here, async () =>
      Date.now() - from < 1200 ? [] : ["::1"],
    );
    expect(waiting).toBe(4);
    // What was lost is counted as lost, and what the copy did once it was back as well.
    expect(result.failures).toEqual([{ what: "cut", count: 4 }]);
    expect(cameBack).toBeGreaterThan(20);
    expect(result.requests).toBeGreaterThan(cameBack);
  });

  it.skipIf(!hasTwoAddresses)(
    "don't crowd on the copies that are left when one is gone for good",
    async () => {
      const { port } = await serve(page);
      const clients = new Set<number | undefined>();
      const dead = await serve(page, port, "::1");
      dead.server.on("connection", (socket) => clients.add(socket.remotePort));
      setTimeout(() => {
        dead.server.close();
        dead.server.closeAllConnections();
      }, 150);
      const living = new Set<number | undefined>();
      servers[0]?.on("connection", (socket) => living.add(socket.remotePort));
      const both = async () => ["127.0.0.1", "::1"];
      const result = await load(asked(port, { copies: 2, seconds: 1.5 }), both, here);
      // Two of the four were on it. They go on asking, get nothing, and nobody else takes them in.
      expect(result.failures).toEqual([{ what: "cut", count: expect.any(Number) }]);
      expect(result.failed).toBeGreaterThanOrEqual(20);
      // The first answer and the page are asked for on connections of their own, then each visitor has one.
      expect(living.size).toBeLessThanOrEqual(6);
    },
  );

  it("don't stretch the measure by the time they wait for nothing at its end", async () => {
    let count = 0;
    const { port } = await serve((request, response) => {
      count += 1;
      // One of the visitors waits until the measure is long over.
      if (count !== 40) {
        setTimeout(() => page(request, response), 5);
      }
    });
    const result = await load(asked(port, { warmMs: 0, patienceMs: 1500 }), here);
    expect(result.failures).toEqual([{ what: "timeout", count: 1 }]);
    expect(result.endedAt - result.startedAt).toBeLessThan(1200);
    expect(result.perSecond).toBeGreaterThan((result.requests - 1) / 1.2);
  });

  it("go where the site sends them, and measure the page they end up on", async () => {
    const { port } = await serve((request, response) =>
      request.url === "/"
        ? answering(307, { location: "https://shop.example.com/fr" })(request, response)
        : page(request, response),
    );
    expect((await load(asked(port), here)).paths).toEqual(["/fr"]);
  });

  it("ask for a page nobody has asked for yet, when no cache may answer", async () => {
    const urls: (string | undefined)[] = [];
    const { port } = await serve((request, response) => {
      urls.push(request.url);
      page(request, response);
    });
    const { requests } = await load(asked(port, { paths: ["/", "/a?b=c"], uncached: true }), here);
    expect(new Set(urls).size).toBeGreaterThanOrEqual(requests);
    expect(urls.some((url) => /^\/\?opsifier-load=/.test(url ?? ""))).toBe(true);
    expect(urls.some((url) => /^\/a\?b=c&opsifier-load=/.test(url ?? ""))).toBe(true);
  });

  it("count as failed what is not a page, and a server that hangs up", async () => {
    let count = 0;
    const { port } = await serve((request, response) => {
      count += 1;
      if (count > 20 && count % 3 === 0) {
        answering(503)(request, response);
      } else if (count > 20 && count % 3 === 1) {
        request.socket.destroy();
      } else {
        page(request, response);
      }
    });
    const result = await load(asked(port, { warmMs: 0 }), here);
    expect(result.failures.map(({ what }: { what: string }) => what).sort()).toEqual(["503", "cut"]);
    expect(result.failed).toBe(
      result.failures.reduce((sum: number, { count: one }: { count: number }) => sum + one, 0),
    );
  });

  it("say what keeps them from a page", async () => {
    const { port: missing } = await serve(answering(404));
    expect(await problemOf(load(asked(missing), here))).toEqual({ code: "page", path: "/", what: "404" });
    const { port: away } = await serve(answering(302, { location: "https://login.example.net/" }));
    expect(await problemOf(load(asked(away), here))).toEqual({
      code: "sent-away",
      path: "/",
      what: "login.example.net",
    });
    const { port: round } = await serve(answering(302, { location: "/" }));
    expect(await problemOf(load(asked(round), here))).toEqual({ code: "page", path: "/", what: "redirects" });
    const { port: down } = await serve(answering(502));
    expect(await problemOf(load(asked(down), here))).toEqual({ code: "not-ready", path: "/", what: "502" });
  });
});

describe("the visitors who watch a copy end", () => {
  const watching = (port: number, more: object = {}) => ({
    origin: `http://shop.example.com:${port}`,
    address: "127.0.0.1",
    cookies: [{ name: "gate", value: "open" }],
    credentials: { username: "someone", password: "typed" },
    paths: ["/"],
    visitors: 4,
    pauseMs: 20,
    endFile: join(folder, "end"),
    maxMs: 5000,
    startMs: 300,
    ...more,
  });

  it("see the site go and come back, with its passwords, and stay until it holds", async () => {
    const seen: IncomingMessage[] = [];
    const answer: Answering = (request, response) => {
      seen.push(request);
      page(request, response);
    };
    const { server, port } = await serve(answer);
    const done = watch(watching(port), folder);
    while (!existsSync(join(folder, "watching"))) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Told that it is over while the site is still away: they see it back first.
    writeFileSync(join(folder, "end"), "");
    await new Promise((resolve) => setTimeout(resolve, 100));
    await serve(answer, port);

    const { answers } = (await done) as { answers: { at: number; isGood: boolean; what: string }[] };
    const kinds = answers.sort((one, other) => one.at - other.at).map(({ what }) => what);
    expect(kinds[0]).toBe("200");
    expect(kinds).toContain("cut");
    expect(kinds.slice(-4)).toEqual(["200", "200", "200", "200"]);
    expect(seen[0]?.headers).toMatchObject({
      host: `shop.example.com:${port}`,
      cookie: "gate=open",
      authorization: `Basic ${Buffer.from("someone:typed").toString("base64")}`,
    });
  });

  it("don't begin on a page that doesn't open", async () => {
    const { port } = await serve(answering(401));
    expect(await problemOf(watch(watching(port), folder))).toEqual({ code: "page", path: "/", what: "401" });
    expect(existsSync(join(folder, "watching"))).toBe(false);
  });
});

describe("what they work out", () => {
  it("is the path an app gets from its proxy", () => {
    const strip = { strip: "/shop", prefix: "" };
    expect(pathInside("/shop", strip)).toBe("/");
    expect(pathInside("/shop/cart", strip)).toBe("/cart");
    expect(pathInside("/shopping", strip)).toBe("/shopping");
    expect(pathInside("/cart", { strip: "", prefix: "/app" })).toBe("/app/cart");
    expect(pathInside("/shop/cart", { strip: "/shop", prefix: "/app" })).toBe("/app/cart");
  });

  it("is how long the slowest waited, of those who were served", () => {
    const hundred = Array.from({ length: 100 }, (_, index) => index + 1);
    expect([0.5, 0.95, 0.99].map((share) => percentile(hundred, share))).toEqual([50, 95, 99]);
    expect(percentile([7], 0.99)).toBe(7);
    expect(percentile([], 0.5)).toBeNull();
    const answers = [
      { page: 0, status: 200, tookMs: 100 },
      { page: 0, status: 502, tookMs: 1 },
      { page: 1, status: "timeout", tookMs: 30_000 },
    ];
    expect(summarize(["/", "/a"], answers, 2000)).toMatchObject({
      requests: 3,
      failed: 2,
      perSecond: 0.5,
      p50Ms: 100,
      p99Ms: 100,
      pages: [
        { path: "/", requests: 2, failed: 1, p50Ms: 100 },
        { path: "/a", requests: 1, failed: 1, p50Ms: null },
      ],
    });
  });

  it("is written where the panel reads it", () => {
    const source = readFileSync(new URL("../site-tests/runner/load.mjs", import.meta.url), "utf8");
    expect(source).toContain('join(output, "load.json")');
    expect(source).toContain('join(output, "watching")');
  });
});
