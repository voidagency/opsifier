import { once } from "node:events";
import { createServer, request, type Server } from "node:https";
import { type AddressInfo, connect } from "node:net";
import { connect as connectTls } from "node:tls";
import type { DomainsOverview } from "@opsifier/contract";
import { afterEach, beforeEach, expect, it } from "vitest";
import { PROXY_DOOR } from "../../core/link/passage";
import { call, setupAdmin, type TestContext } from "../../testing/harness";
import { as, joinNode, nodeOf, startPanel, type TestEngine, until } from "../../testing/nodes";
import { LinkRefusal } from "../nodes/client";
import { nodesOf } from "../nodes/manager";
import { putSetting } from "../system/repo";
import { SERVER_IP_KEY } from "../system/service";
import { selfSigned } from "./certificate";
import { LinkDoor } from "./door";
import { relayIdentity, relayName } from "./identity";
import { SiteRelays, siteRelaysOf } from "./panel";
import { askRelay } from "./probe";
import { listRelayNodes } from "./repo";

const HERE = "192.0.2.1";
const NODE = "203.0.113.7";
const HOST = "shop.example.com";
const BIG = Buffer.alloc(3_000_000, "0123456789");

let panel: Awaited<ReturnType<typeof startPanel>>;
let context: TestContext;
let admin: string;
let engine: TestEngine;
let relays: SiteRelays;
/** Stands in for the node's proxy, which nothing gets to from outside. */
let proxy: Server;
/** Whether port 443 of the node answers the panel's server. */
let open: boolean;
/** Visits the proxy began to answer and never ends. */
let begun: number;

beforeEach(async () => {
  panel = await startPanel();
  context = panel.context;
  putSetting(context.deps.db, SERVER_IP_KEY, HERE, new Date());
  relays = siteRelaysOf(context.deps);
  relays.resolve = async (host) => ({ addresses: host === HOST ? [HERE] : [NODE], complete: true });
  relays.door = new LinkDoor(context.deps, 0);
  open = false;
  begun = 0;
  relays.ask = async (node, way) => (way === "link" ? relays.goBy(way, node) : open ? "ready" : "closed");
  relays.askAgainAtMs = [20, 40, 80];
  admin = await setupAdmin(context.app);
  engine = await joinNode(panel, admin, "front", NODE);

  const own = relayIdentity(engine.context.deps);
  proxy = createServer(
    {
      key: own.key,
      cert: own.certificate,
      ca: [relayIdentity(context.deps).certificate],
      requestCert: true,
      rejectUnauthorized: true,
    },
    async (asked, answer) => {
      if (asked.url === "/forever") {
        answer.write("so far", () => {
          begun += 1;
        });
        return;
      }
      let received = 0;
      for await (const chunk of asked) {
        received += (chunk as Buffer).length;
      }
      answer.setHeader("x-received", received);
      answer.end(asked.url === "/big" ? BIG : `${asked.headers.host} is here`);
    },
  );
  proxy.on("tlsClientError", () => {});
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  engine.proxy.port = (proxy.address() as AddressInfo).port;

  await send("POST", "/projects", { name: "shop" });
  await send("POST", "/projects/shop/services", { name: "site", node: "front" });
  await send("POST", "/projects/shop/services/site/domains", { host: HOST, port: 80, https: true });
});

afterEach(async () => {
  await context.close();
  await engine.close();
  proxy.closeAllConnections();
  proxy.close();
});

const send = <T>(method: string, path: string, body?: unknown) =>
  call<T>(context.app, `/api/v1${path}`, { ...as(admin), method, ...(body === undefined ? {} : { body }) });

const id = () => listRelayNodes(context.deps.db)[0]?.id ?? "";
const link = () => {
  const remote = nodesOf(context.deps).find(id());
  if (remote === undefined) {
    throw new Error("The node is gone.");
  }
  return remote.client;
};

/** Where the proxy is told to bring the visitors of the site. */
async function entry(): Promise<string | undefined> {
  const file = (await context.deps.proxy.readAll()).find((one) => one.file === "shop__site.yaml");
  const { http } = (file?.config ?? {}) as {
    http?: { services?: Record<string, { loadBalancer: { servers: Array<{ url: string }> } }> };
  };
  return Object.values(http?.services ?? {})[0]?.loadBalancer.servers[0]?.url;
}
const untilEntry = (url: string) => until(entry, (now) => now === url);
/** The middlewares of the site that make its visitors wait, when nothing answers them at first. */
async function waits(): Promise<string[]> {
  const files = await context.deps.proxy.readAll();
  const http = (name: string) => {
    const { http } = (files.find(({ file }) => file === name)?.config ?? {}) as {
      http?: {
        routers?: Record<string, { middlewares: string[] }>;
        middlewares?: Record<string, { retry?: unknown }>;
      };
    };
    return http;
  };
  const known = http("_relays.yaml")?.middlewares ?? {};
  const asked = Object.values(http("shop__site.yaml")?.routers ?? {}).flatMap((one) => one.middlewares);
  return asked.filter((name) => known[name]?.retry !== undefined);
}
const THROUGH = "https://opsifier:3443";
const STRAIGHT = `https://${NODE}:443`;

/** Asks as the panel's proxy does, once it was told to go through the panel. */
async function visit(
  path: string,
  body?: Buffer,
): Promise<{ status?: number; body: Buffer; received: unknown }> {
  const own = relayIdentity(context.deps);
  const asking = request({
    ...relays.door.place,
    servername: relayName(id()),
    ca: listRelayNodes(context.deps.db).map(({ certificate }) => certificate),
    cert: own.certificate,
    key: own.key,
    method: body === undefined ? "GET" : "POST",
    path,
    headers: { host: HOST },
    agent: false,
  });
  asking.end(body);
  const [answer] = await once(asking, "response");
  const chunks: Buffer[] = [];
  for await (const chunk of answer) {
    chunks.push(chunk as Buffer);
  }
  return { status: answer.statusCode, body: Buffer.concat(chunks), received: answer.headers["x-received"] };
}

it("brings the visitors of a closed server through the panel's link", async () => {
  await untilEntry(THROUGH);
  expect((await nodeOf(context, admin, "front")).details?.visitors).toBe("link");
  const { body: domains } = await call<DomainsOverview>(context.app, "/api/v1/domains", {
    cookie: admin,
  });
  expect(domains.nodes).toEqual([expect.objectContaining({ name: "front", visitors: "link" })]);

  const page = await visit("/");
  expect(page).toMatchObject({ status: 200, body: Buffer.from(`${HOST} is here`) });
  const [big, other] = await Promise.all([visit("/big", BIG), visit("/big")]);
  expect(big.received).toBe(String(BIG.length));
  expect(big.body.equals(BIG)).toBe(true);
  expect(other.body.equals(BIG)).toBe(true);
});

it("goes straight again once the port is open, and back when it no longer is", async () => {
  await untilEntry(THROUGH);
  // Over HTTP and over HTTPS, for as long as the panel itself takes them there.
  expect(await waits()).toHaveLength(2);
  open = true;
  await relays.tryWays();
  await untilEntry(STRAIGHT);
  expect(await waits()).toEqual([]);
  expect((await nodeOf(context, admin, "front")).details?.visitors).toBe("direct");
  open = false;
  await relays.tryWays();
  await untilEntry(THROUGH);
});

it("keeps the way it had when neither answers, and says so", async () => {
  await untilEntry(THROUGH);
  engine.proxy.port = 1;
  await relays.tryWays();
  expect((await nodeOf(context, admin, "front")).details?.visitors).toBe("none");
  await relays.refresh();
  expect(await entry()).toBe(THROUGH);
});

it("lets visitors in as soon as the panel starts again", async () => {
  await untilEntry(THROUGH);
  const again = new SiteRelays(context.deps);
  again.door = new LinkDoor(context.deps, 0);
  again.boot();
  await until(
    () => again.door.place.port,
    (port) => port > 0,
  );
  await again.shutdown();
});

it("leads nowhere but to the proxy of a node, for whoever holds the panel's certificate", async () => {
  await untilEntry(THROUGH);
  const { host, port } = relays.door.place;
  const said = async (name: string | null) => {
    const socket = name === null ? connect({ host, port }) : connectTls({ host, port, servername: name });
    socket.on("error", () => {});
    let answer = "";
    socket.on("data", (chunk: Buffer) => {
      answer += chunk.toString("latin1");
    });
    if (name === null) {
      socket.write("GET / HTTP/1.1\r\n\r\n");
    }
    await new Promise((resolve) => socket.once("close", resolve));
    return answer;
  };
  expect(await said(null)).toBe("");
  expect(await said(relayName("somebody"))).toBe("");
  expect(await said(HOST)).toBe("");

  const [node] = listRelayNodes(context.deps.db);
  if (node === undefined) {
    throw new Error("The node is gone.");
  }
  const stranger = { ...node, address: host, certificate: selfSigned(relayName(node.id)).certificate };
  expect(await askRelay(context.deps, stranger, port)).toBe("other");
  expect(await askRelay(context.deps, { ...node, address: host }, port)).toBe("ready");
});

it("connects the panel to that server's proxy and to nothing else", async () => {
  const raw = async (authority: string) => {
    const socket = connect(engine.server.socket);
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    const [answer] = await once(socket, "data");
    socket.destroy();
    return (answer as Buffer).toString("latin1").split("\r\n", 1)[0];
  };
  expect(await raw(PROXY_DOOR)).toBe("HTTP/1.1 200 OK");
  expect(await raw(`127.0.0.1:${engine.proxy.port}`)).toBe("HTTP/1.1 404 Not Found");
  engine.proxy.port = 1;
  expect(await raw(PROXY_DOOR)).toBe("HTTP/1.1 502 Bad Gateway");
  await expect(link().passage()).rejects.toBeInstanceOf(LinkRefusal);
});

it.each([
  ["the link is cut", () => panel.ssh.cut(NODE)],
  ["the node stops", () => engine.restart()],
  ["the panel stops", () => relays.shutdown()],
])("ends what goes through when %s", async (_, stop) => {
  await untilEntry(THROUGH);
  const waiting = visit("/forever");
  waiting.catch(() => {});
  await until(
    () => begun,
    (count) => count === 1,
  );
  await stop();
  await expect(waiting).rejects.toThrow();
});
