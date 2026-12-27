import { get as getPlain, type IncomingMessage } from "node:http";
import { get as getSecure } from "node:https";
import { connect } from "node:tls";
import { PROXY_CONTAINER } from "../../bootstrap/proxy-container";
import type { AppDeps } from "../../core/context";
import { relayIdentity, relayName } from "./identity";
import type { RelayNode } from "./repo";

const PROBE_TIMEOUT_MS = 10_000;

/**
 * Whether this server can pass visitors on to a node: `closed` when nothing answers on its port 443,
 * `other` when what answers there is not the node's own proxy, or does not let this server in.
 */
export type RelayAnswer = "ready" | "closed" | "other";

/**
 * Goes the way a visitor would: to port 443 of the node, by the name only this panel uses, with the
 * panel's certificate. Any answer in HTTP will do, since the node has no site by that name. In TLS 1.3 a
 * certificate that is refused only shows once something is read, so something is asked.
 */
export function askRelay(
  deps: Pick<AppDeps, "config" | "db" | "secrets" | "now">,
  node: RelayNode,
  port = 443,
): Promise<RelayAnswer> {
  const own = relayIdentity(deps);
  const servername = relayName(node.id);
  return new Promise((resolve) => {
    let secured = false;
    let connected = false;
    const socket = connect({
      host: node.address,
      port,
      servername,
      ca: [node.certificate],
      cert: own.certificate,
      key: own.key,
      minVersion: "TLSv1.3",
      ALPNProtocols: ["http/1.1"],
    });
    const end = (answer: RelayAnswer) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    const failed = () => end(connected || secured ? "other" : "closed");
    const timer = setTimeout(failed, PROBE_TIMEOUT_MS);
    socket.on("connect", () => {
      connected = true;
    });
    socket.on("secureConnect", () => {
      secured = true;
      socket.write(`GET / HTTP/1.1\r\nHost: ${servername}\r\nConnection: close\r\n\r\n`);
    });
    socket.once("data", (chunk: Buffer) => {
      end(chunk.toString("latin1").startsWith("HTTP/1.1 ") ? "ready" : "other");
    });
    socket.on("error", failed);
    socket.on("close", failed);
  });
}

/** What the proxy answers by itself for a name or a path it has no route for. */
const isNobodys = ({ statusCode, headers }: IncomingMessage): boolean =>
  statusCode === 404 &&
  headers["content-length"] === "19" &&
  headers["x-content-type-options"] === "nosniff" &&
  headers["content-type"]?.startsWith("text/plain") === true;

/**
 * Whether this server's proxy has a route for a site, going by what it answers a visitor of it. One that asks
 * for the password of the server does. Null when the proxy can't be asked, as where it does not run.
 */
export function isRouted(
  { host, path, https }: { host: string; path: string; https: boolean },
  proxy: { address: string; http: number; https: number } = {
    address: PROXY_CONTAINER,
    http: 80,
    https: 443,
  },
): Promise<boolean | null> {
  return new Promise((resolve) => {
    const answered = (response: IncomingMessage) => {
      response.destroy();
      // Over HTTP, whatever has no route can be sent on to HTTPS.
      const isSentOn = !https && response.headers.location?.startsWith(`https://${host}`) === true;
      resolve(!isNobodys(response) && !isSentOn);
    };
    const request = {
      host: proxy.address,
      path,
      headers: { host, "user-agent": "opsifier" },
      timeout: PROBE_TIMEOUT_MS,
      agent: false,
    };
    const asked = https
      ? // Its certificate may only come once the name leads here.
        getSecure({ ...request, port: proxy.https, servername: host, rejectUnauthorized: false }, answered)
      : getPlain({ ...request, port: proxy.http }, answered);
    asked.on("timeout", () => asked.destroy(new Error("Too slow.")));
    asked.on("error", () => resolve(null));
  });
}
