import type { IncomingMessage } from "node:http";
import { WebSocket } from "ws";
import { toLinkActor } from "../../core/auth";
import type { AppDeps } from "../../core/context";
import type { AdmissionRequest, SocketAdmission, SocketRoute } from "../../core/realtime";
import { createHostConsoleRoute, HOST_CONSOLE_PATH } from "../server/host";
import { HANDSHAKE_TIMEOUT_MS, readText } from "./client";
import { hasJoined, nodesOf } from "./manager";
import { unreachable } from "./remote";
import { findNode, findNodeByName } from "./repo";

const REFUSAL = { maxBytes: 64 * 1024, timeoutMs: HANDSHAKE_TIMEOUT_MS };
/** Queued for the slower side. Above the high mark nothing more is read from the other one. */
const HIGH_WATER_BYTES = 512 * 1024;
const LOW_WATER_BYTES = 64 * 1024;
const DRAIN_POLL_MS = 25;

const refuse = (status: number, code: string, message: string): SocketAdmission => ({
  allowed: false,
  status,
  code,
  message,
});

/** What the engine said when it refused, in its own words. */
async function refusalOf(response: IncomingMessage): Promise<SocketAdmission> {
  const status = response.statusCode ?? 502;
  try {
    const { error } = JSON.parse(await readText(response, REFUSAL)) as {
      error?: { code?: unknown; message?: unknown };
    };
    if (typeof error?.code === "string" && typeof error.message === "string") {
      return refuse(status, error.code, error.message);
    }
  } catch {
    // Not an answer of an engine: said below in the panel's words.
  }
  return refuse(502, "node_refused", "The node did not open this session.");
}

/** Only these can be sent on. The others say how a connection was lost, which the other side then sees. */
const canBeSent = (code: number): boolean =>
  (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999);

/** What arrives on one goes out on the other, as fast as the slower of the two takes it. */
function join(near: WebSocket, far: WebSocket): void {
  for (const [from, to] of [
    [near, far],
    [far, near],
  ] as const) {
    let draining: NodeJS.Timeout | undefined;
    from.on("message", (data, isBinary) => {
      if (to.readyState !== WebSocket.OPEN) {
        return;
      }
      to.send(data, { binary: isBinary });
      if (to.bufferedAmount > HIGH_WATER_BYTES && draining === undefined) {
        from.pause();
        draining = setInterval(() => {
          if (to.bufferedAmount <= LOW_WATER_BYTES) {
            clearInterval(draining);
            draining = undefined;
            from.resume();
          }
        }, DRAIN_POLL_MS);
      }
    });
    from.on("close", (code, reason) => {
      clearInterval(draining);
      if (canBeSent(code)) {
        to.close(code, reason);
      } else {
        to.close(1011, "Connection lost");
      }
    });
    to.on("close", () => clearInterval(draining));
  }
  far.resume();
}

/**
 * Opens the same session on a node, for the same person, and joins the two once the node agrees. What
 * the node says when it doesn't is what they are told.
 */
export async function openOnNode(
  deps: AppDeps,
  nodeId: string,
  path: string,
  { principal, signal }: Pick<AdmissionRequest, "principal" | "signal">,
): Promise<SocketAdmission> {
  const remote = nodesOf(deps).find(nodeId);
  const away = unreachable(findNode(deps.db, nodeId)?.name ?? "The node");
  const lost = refuse(away.status, away.code, away.message);
  if (remote?.connectedNow !== true) {
    return lost;
  }
  try {
    await remote.sync();
  } catch (error) {
    deps.logger.warn({ err: error, node: nodeId }, "Could not tell a node who opens a session there");
    return lost;
  }
  if (signal.aborted) {
    return lost;
  }
  const far = remote.client.connect(path, toLinkActor(principal));
  signal.addEventListener("abort", () => far.terminate(), { once: true });
  return new Promise((resolve) => {
    far.on("error", (error) => {
      deps.logger.debug({ err: error, node: nodeId }, "A session on a node failed");
      resolve(lost);
    });
    far.once("unexpected-response", (request, response) => {
      void refusalOf(response).then((refusal) => {
        request.destroy();
        resolve(refusal);
      });
    });
    far.once("open", () => {
      // What the program prints first waits for somebody to read it.
      far.pause();
      resolve({ allowed: true, connect: (near) => join(near, far) });
    });
  });
}

const NODE_CONSOLE_PATH = /^\/api\/v1\/nodes\/([^/]+)\/terminal\/host$/;

/** `/api/v1/nodes/<node>/terminal/host`: the shell of a node itself, for whoever has this server's. */
export function createNodeConsoleRoute(deps: AppDeps): SocketRoute {
  const own = createHostConsoleRoute(deps);
  return {
    matches: (path) => NODE_CONSOLE_PATH.test(path),
    maxPayload: own.maxPayload,
    async admit(request) {
      const here = await own.admit(request);
      if (!here.allowed) {
        return here;
      }
      const [, name = ""] = NODE_CONSOLE_PATH.exec(request.url.pathname) ?? [];
      const node = findNodeByName(deps.db, name);
      return node === undefined || !hasJoined(node)
        ? refuse(404, "node_not_found", "This node does not exist.")
        : openOnNode(deps, node.id, `${HOST_CONSOLE_PATH}${request.url.search}`, request);
    },
  };
}
