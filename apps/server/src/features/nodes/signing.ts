import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NodeJoinStep, SignedJoinMessage } from "@opsifier/contract";

/**
 * How a server and the panel it joins prove who they are, before there is a key between them. Both hold
 * the one-time secret of the command; it signs each message and is never sent, so somebody on the way
 * can read the exchange, which holds nothing secret, and change nothing in it.
 */
const PROTOCOL = "opsifier-join-1";

export type JoinDirection = "request" | "answer";

export interface JoinCode {
  id: string;
  secret: Buffer;
}

const SECRET_BYTES = 32;

export const newJoinSecret = (): Buffer => randomBytes(SECRET_BYTES);

/** What follows a `#` stays with whoever opens an address, so even a browser would not send the secret. */
export const writeJoinCode = (id: string, secret: Buffer): string => `${id}#${secret.toString("base64url")}`;

/** The address the command holds, `<panel>/join/<id>#<secret>`. Null when it isn't one. */
export function parseJoinAddress(value: string): { panel: string; code: JoinCode } | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const match = /^\/join\/([A-Za-z0-9_-]{16,32})#([A-Za-z0-9_-]{43})$/.exec(`${url.pathname}${url.hash}`);
  if ((url.protocol !== "https:" && url.protocol !== "http:") || match === null) {
    return null;
  }
  const [, id = "", secret = ""] = match;
  return { panel: url.origin, code: { id, secret: Buffer.from(secret, "base64url") } };
}

function sign(
  code: JoinCode,
  step: NodeJoinStep,
  direction: JoinDirection,
  nonce: string,
  body: string,
): Buffer {
  const mac = createHmac("sha256", code.secret);
  for (const part of [PROTOCOL, step, direction, code.id, nonce, body]) {
    // With its length first, so that no two different lists of parts can be signed as the same bytes.
    const bytes = Buffer.from(part, "utf8");
    mac.update(`${bytes.length}:`).update(bytes);
  }
  return mac.digest();
}

/** `nonce` is left out of a request, which gets one of its own, and is the request's in its answer. */
export function signJoin(
  code: JoinCode,
  step: NodeJoinStep,
  direction: JoinDirection,
  value: unknown,
  nonce: string = randomBytes(16).toString("base64url"),
): SignedJoinMessage {
  const body = JSON.stringify(value);
  return { nonce, body, signature: sign(code, step, direction, nonce, body).toString("base64url") };
}

/** The value a message holds, or undefined for one that was not signed with this command's secret. */
export function openJoin(
  code: JoinCode,
  step: NodeJoinStep,
  direction: JoinDirection,
  message: SignedJoinMessage,
): unknown {
  const expected = sign(code, step, direction, message.nonce, message.body);
  const given = Buffer.from(message.signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return undefined;
  }
  return JSON.parse(message.body) as unknown;
}
