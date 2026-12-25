import { chmodSync, mkdirSync, rmSync } from "node:fs";
import type { IncomingMessage, Server } from "node:http";
import { connect } from "node:net";
import { dirname } from "node:path";
import type { Duplex } from "node:stream";
import { createAdaptorServer } from "@hono/node-server";
import type { ApiApp, AppEnv } from "../context";
import type { RealtimeHub } from "../realtime";
import { joinStreams, PROXY_DOOR } from "./passage";

/** Where this server's own proxy takes in visitors. */
export interface ProxyPlace {
  host: string;
  port: number;
}

const passages = new WeakMap<object, Set<Duplex>>();

/** Ends what goes through such a server to the proxy. It counts as a connection, which `close()` waits for. */
export function endPassages(server: object): void {
  for (const visitor of passages.get(server) ?? []) {
    visitor.destroy();
  }
}

/**
 * Lets the panel through to this server's proxy, for visitors it can't bring to port 443 from outside.
 * They are the proxy's to let in or not, as if they had come by themselves.
 */
function openPassage(server: Server, proxy: ProxyPlace): void {
  const open = new Set<Duplex>();
  passages.set(server, open);
  server.on("connect", (request: IncomingMessage, visitor: Duplex, head: Buffer) => {
    open.add(visitor);
    visitor.once("close", () => open.delete(visitor));
    visitor.on("error", () => {});
    const refuse = (status: string) =>
      visitor.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    if (request.url !== PROXY_DOOR) {
      refuse("404 Not Found");
      return;
    }
    const inside = connect({ ...proxy, noDelay: true });
    const failed = () => refuse("502 Bad Gateway");
    const left = () => inside.destroy();
    inside.once("error", failed);
    visitor.once("close", left);
    inside.once("connect", () => {
      inside.off("error", failed);
      visitor.off("close", left);
      visitor.write("HTTP/1.1 200 OK\r\n\r\n");
      inside.write(head);
      joinStreams(visitor, inside);
    });
  });
}

/**
 * Answers the panel that manages this server, on the socket its SSH tunnel ends at. The folder belongs to
 * the account that tunnel signs in with and hands its group on, so that account and root can connect and
 * nobody else on the server can.
 */
export function listenOnLink(
  runtime: { app: ApiApp; deps: { realtime: RealtimeHub } },
  socket: string,
  proxy: ProxyPlace,
): Promise<Server> {
  mkdirSync(dirname(socket), { recursive: true, mode: 0o750 });
  // Left behind by an engine that was killed. One still running holds the data directory's lock, so this
  // process would not have got here.
  rmSync(socket, { force: true });
  const server = createAdaptorServer({
    fetch: (request, env) => runtime.app.fetch(request, { ...env, link: true } as AppEnv["Bindings"]),
  }) as Server;
  // What moves to this server is sent in one go, however long that takes. Only its panel gets here.
  server.requestTimeout = 0;
  runtime.deps.realtime.attach(server, { link: true });
  openPassage(server, proxy);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => {
      server.off("error", reject);
      chmodSync(socket, 0o660);
      resolve(server);
    });
  });
}
