import { once } from "node:events";
import { createServer as createHttpServer, type OutgoingHttpHeaders } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { createServer as createPlainServer, type Server } from "node:net";
import { createServer } from "node:tls";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestContext, type TestContext } from "../../testing/harness";
import { selfSigned } from "./certificate";
import { relayIdentity, relayName } from "./identity";
import { askRelay, isRouted } from "./probe";

let context: TestContext;
let listening: Server | undefined;

beforeEach(async () => {
  context = await createTestContext();
});

afterEach(async () => {
  listening?.close();
  await context.close();
});

async function portOf(server: Server): Promise<number> {
  listening = server;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

const node = selfSigned(relayName("n1"));
const at = { id: "n1", address: "127.0.0.1", serverIp: null, certificate: node.certificate, way: null };

const proxy = (trusted: string, own = node) =>
  createServer(
    { key: own.key, cert: own.certificate, ca: [trusted], requestCert: true, rejectUnauthorized: true },
    (socket) => {
      socket.on("error", () => {});
      socket.once("data", () => socket.end("HTTP/1.1 404 Not Found\r\n\r\n"));
    },
  );

it("is ready when the node's proxy answers this panel", async () => {
  const port = await portOf(proxy(relayIdentity(context.deps).certificate));
  expect(await askRelay(context.deps, at, port)).toBe("ready");
});

it("tells a server that is not the node from nothing at all", async () => {
  const trusted = relayIdentity(context.deps).certificate;
  const other = await portOf(proxy(trusted, selfSigned(relayName("n1"))));
  expect(await askRelay(context.deps, at, other)).toBe("other");
  listening?.close();

  const plain = await portOf(createPlainServer((socket) => socket.end("hello")));
  expect(await askRelay(context.deps, at, plain)).toBe("other");
  listening?.close();
  expect(await askRelay(context.deps, at, plain)).toBe("closed");
});

it("is not ready when the node trusts another panel", async () => {
  const port = await portOf(proxy(selfSigned("panel.relay.internal").certificate));
  expect(await askRelay(context.deps, at, port)).toBe("other");
});

describe("a route of this server's proxy", () => {
  const nobodys = { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" };
  const asked = async (https: boolean, status: number, headers: OutgoingHttpHeaders = {}, body = "") => {
    const answer = createAnswer(https, (host) => ({ status, headers, body, host }));
    const port = await portOf(answer);
    const known = await isRouted(
      { host: "shop.example.com", path: "/", https },
      { address: "127.0.0.1", http: port, https: port },
    );
    listening?.close();
    return known;
  };
  const createAnswer = (
    https: boolean,
    say: (host?: string) => { status: number; headers: OutgoingHttpHeaders; body: string; host?: string },
  ): Server => {
    const listener: Parameters<typeof createHttpServer>[1] = (request, response) => {
      const { status, headers, body, host } = say(request.headers.host);
      const isAsked = host === "shop.example.com";
      response.writeHead(isAsked ? status : 500, { ...headers, "content-length": body.length }).end(body);
    };
    return https
      ? createHttpsServer({ key: node.key, cert: node.certificate }, listener)
      : createHttpServer(listener);
  };

  it("is known by anything but the proxy's own answer for nobody", async () => {
    expect(await asked(true, 404, nobodys, "404 page not found\n")).toBe(false);
    expect(await asked(true, 404, { "content-type": "text/html" }, "Nothing here")).toBe(true);
    expect(await asked(true, 401)).toBe(true);
    expect(await asked(true, 200, {}, "Hello")).toBe(true);
  });

  it("is not there over HTTP when every visitor is sent on to HTTPS", async () => {
    expect(await asked(false, 301, { location: "https://shop.example.com/" })).toBe(false);
    expect(await asked(false, 302, { location: "/home" })).toBe(true);
    expect(await asked(false, 404, nobodys, "404 page not found\n")).toBe(false);
  });

  it("is not known of when there is no proxy to ask", async () => {
    const port = await portOf(createPlainServer());
    listening?.close();
    const nobody = { address: "127.0.0.1", http: port, https: port };
    expect(await isRouted({ host: "shop.example.com", path: "/", https: true }, nobody)).toBe(null);
  });
});
