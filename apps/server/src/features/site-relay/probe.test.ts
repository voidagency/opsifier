import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createServer as createPlainServer, type Server } from "node:net";
import { createServer } from "node:tls";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createTestContext, type TestContext } from "../../testing/harness";
import { selfSigned } from "./certificate";
import { relayIdentity, relayName } from "./identity";
import { askRelay } from "./probe";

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
