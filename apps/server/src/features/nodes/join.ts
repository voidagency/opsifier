import { createHash } from "node:crypto";
import { isIP } from "node:net";
import {
  type JoinHelloAnswer,
  type JoinReady,
  type JoinStatus,
  joinHello,
  joinReady,
  type NodeJoinStep,
  type SignedJoinMessage,
} from "@opsifier/contract";
import { nanoid } from "nanoid";
import type { AppDeps } from "../../core/context";
import { AppError, badRequest, conflict } from "../../core/errors";
import { getSystemInfo } from "../system/service";
import { nodesOf } from "./manager";
import { findNodeByJoin, type NewNodeRow, type NodeRow, updateNodeRow } from "./repo";
import { type JoinCode, newJoinSecret, openJoin, signJoin, writeJoinCode } from "./signing";
import { panelPublicKey } from "./ssh";

/** Long enough to open a terminal on the other server, short enough for a command left in a chat. */
export const JOIN_LIFETIME_MS = 60 * 60 * 1000;
const SEALING = "node-join";
const HOST_KEY = /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]{40,2000}={0,2}$/;

/** A new one-time code, and the columns that keep it. The one before stops working. */
export function issueJoin(deps: Pick<AppDeps, "secrets" | "now">): {
  code: string;
  expiresAt: Date;
  columns: Pick<NewNodeRow, "joinId" | "sealedJoin" | "joinExpiresAt" | "joinUsedAt" | "joinServer">;
} {
  const id = nanoid();
  const secret = newJoinSecret();
  const expiresAt = new Date(deps.now() + JOIN_LIFETIME_MS);
  return {
    code: writeJoinCode(id, secret),
    expiresAt,
    columns: {
      joinId: id,
      sealedJoin: deps.secrets.seal(secret.toString("base64url"), SEALING),
      joinExpiresAt: expiresAt,
      joinUsedAt: null,
      joinServer: null,
    },
  };
}

function openCode(
  deps: Pick<AppDeps, "db" | "secrets" | "now">,
  id: string,
): { row: NodeRow; code: JoinCode } {
  const row = findNodeByJoin(deps.db, id);
  if (row === undefined || row.sealedJoin === null) {
    throw new AppError(
      404,
      "join_unknown",
      "This command is not one of this panel's, or a newer one replaced it.",
    );
  }
  if (row.joinExpiresAt === null || row.joinExpiresAt.getTime() <= deps.now()) {
    throw new AppError(
      410,
      "join_expired",
      "This command has expired. Get a new one on the panel, under Settings, Nodes.",
    );
  }
  return {
    row,
    code: { id, secret: Buffer.from(deps.secrets.unseal(row.sealedJoin, SEALING), "base64url") },
  };
}

/** Asked before anything is installed, so that an old command costs nobody ten minutes. */
export function checkJoin(deps: AppDeps, id: string): { node: string } {
  const { row } = openCode(deps, id);
  assertUnused(deps, row);
  return { node: row.name };
}

/**
 * A command works once, whatever becomes of the link afterwards: it stays in the history of a shell or in
 * a chat, and must not let another server take the place of the one it was made for.
 */
function assertUnused(deps: AppDeps, row: NodeRow): void {
  if (row.joinUsedAt !== null || nodesOf(deps).find(row.id)?.connectedNow === true) {
    throw conflict(
      "join_used",
      `This command has already connected ${row.name}. Get a new one on the panel, under Settings, Nodes.`,
    );
  }
}

/**
 * A command is for one server, the first that uses it. Another one can have it too: somebody ran it twice,
 * or read it where it was typed. Let in as well, it would take the place of the first or leave it half
 * joined. A server is told apart by its SSH identities, which is also what the link goes by afterwards.
 */
function holdFor(deps: AppDeps, row: NodeRow, hostKeys: readonly string[]): void {
  const server = createHash("sha256")
    .update(JSON.stringify([...new Set(hostKeys)].sort()))
    .digest("base64url");
  if (row.joinServer === null) {
    updateNodeRow(deps.db, row.id, { joinServer: server, updatedAt: new Date(deps.now()) });
  } else if (row.joinServer !== server) {
    throw conflict(
      "join_taken",
      `Another server has already used this command, which is good for one. On the panel, under Settings, Nodes, check which server ${row.name} is, then get a command for this one.`,
    );
  }
}

/** One step of the exchange. What is asked and what is answered are both signed with the code. */
export async function answerJoin(
  deps: AppDeps,
  id: string,
  step: NodeJoinStep,
  message: SignedJoinMessage,
  peer: string,
): Promise<SignedJoinMessage> {
  const { row, code } = openCode(deps, id);
  const asked = openJoin(code, step, "request", message);
  if (asked === undefined) {
    throw new AppError(401, "join_signature", "This message was not signed with the command's code.");
  }
  const answer = (value: JoinHelloAnswer | JoinStatus | { accepted: true }) =>
    signJoin(code, step, "answer", value, message.nonce);

  if (step === "status") {
    return answer(statusOf(deps, row));
  }
  const identities = joinHello.safeParse(asked);
  if (!identities.success || !identities.data.hostKeys.every((line) => HOST_KEY.test(line))) {
    throw badRequest("validation_failed", "The server did not say who it is.");
  }
  holdFor(deps, row, identities.data.hostKeys);
  assertUnused(deps, row);
  if (step === "hello") {
    return answer({
      node: { id: row.id, name: row.name },
      publicKey: panelPublicKey(deps),
      version: deps.config.version,
    });
  }
  const ready = joinReady.safeParse(asked);
  if (!ready.success) {
    throw badRequest("validation_failed", "The server did not say how it is reached.");
  }
  await register(deps, row, ready.data, peer);
  return answer({ accepted: true });
}

/** The server's engine runs: its identities and addresses replace what was known, and the link opens. */
async function register(deps: AppDeps, row: NodeRow, ready: JoinReady, peer: string): Promise<void> {
  updateNodeRow(deps.db, row.id, {
    address: null,
    port: null,
    candidates: endpointsFor(deps, row, ready, peer),
    hostKeys: ready.hostKeys,
    blocked: null,
    updatedAt: new Date(deps.now()),
  });
  await nodesOf(deps).reopen(row.id);
}

/** Addresses that name whoever uses them, and so lead nowhere from here. */
const LOCAL = /^(?:127\.|169\.254\.|0\.|::1?$|fe80:)/i;
const MAX_ENDPOINTS = 8;

/**
 * Where to look for the server, the likeliest first: where it was or where somebody said it is, then
 * where its request came from, then the addresses it gives itself.
 */
function endpointsFor(
  deps: Pick<AppDeps, "db" | "config">,
  row: NodeRow,
  ready: JoinReady,
  peer: string,
): NodeRow["candidates"] {
  const mine = getSystemInfo(deps as AppDeps).serverIp;
  const seen = [peer, ...ready.addresses]
    .map((address) => address.toLowerCase().replace(/^::ffff:(?=\d+\.)/, ""))
    .filter((address) => isIP(address) !== 0 && !LOCAL.test(address) && address !== mine);
  const known = row.address === null ? row.candidates : [{ address: row.address, port: row.port }];
  const all = [
    ...known.map(({ address, port }) => ({ address, port: port ?? ready.port })),
    // Where it was, and on another port since.
    ...known.map(({ address }) => ({ address, port: ready.port })),
    ...seen.map((address) => ({ address, port: ready.port })),
  ];
  const unique = new Map(all.map((endpoint) => [`${endpoint.address} ${endpoint.port}`, endpoint]));
  return [...unique.values()].slice(0, MAX_ENDPOINTS);
}

function statusOf(deps: AppDeps, row: NodeRow): JoinStatus {
  const { status, problem } = nodesOf(deps).stateOf(row);
  return {
    state: status === "connected" ? "connected" : status === "blocked" ? "failed" : "pending",
    problem,
  };
}
