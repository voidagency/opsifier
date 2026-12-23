import { chmodSync, mkdirSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { dirname } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import type { ApiApp, AppEnv } from "../context";
import type { RealtimeHub } from "../realtime";

/**
 * Answers the panel that manages this server, on the socket its SSH tunnel ends at. The folder belongs to
 * the account that tunnel signs in with and hands its group on, so that account and root can connect and
 * nobody else on the server can.
 */
export function listenOnLink(
  runtime: { app: ApiApp; deps: { realtime: RealtimeHub } },
  socket: string,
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
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => {
      server.off("error", reject);
      chmodSync(socket, 0o660);
      resolve(server);
    });
  });
}
