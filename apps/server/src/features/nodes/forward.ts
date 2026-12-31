import type { IncomingMessage, OutgoingHttpHeaders } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import type { Context } from "hono";
import { BINDING_HEADER, BINDING_QUERY, requestMeta, requestScheme, toLinkActor } from "../../core/auth";
import type { AppDeps, AppEnv } from "../../core/context";
import { ACTOR_HEADER, CLIENT_HEADER, type LinkActor } from "../../core/link";
import { SEQ_HEADER } from "../../core/link/protocol";
import { PAGE_POLICY_HEADER } from "../../core/page-policy";
import type { LinkRequest } from "./client";

/** Between two machines and not for the next one, whichever way they go. */
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/**
 * What a request loses on its way to a node. A person's credentials stop at the panel, which says whom it
 * asks for instead; and nobody but the panel says that, or where the request came from.
 */
const KEPT_BACK = new Set([
  ...HOP_BY_HOP,
  "authorization",
  "cookie",
  BINDING_HEADER,
  ACTOR_HEADER,
  CLIENT_HEADER,
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "expect",
]);

/**
 * What an answer keeps on its way back. A node has no say in what a browser does with the panel's own
 * address: it opens no session there, sends nobody elsewhere and sets no rule.
 */
const PASSED_ON = new Set([
  "cache-control",
  "content-disposition",
  "content-encoding",
  "content-length",
  "content-type",
  "retry-after",
  "x-backup-sha256",
]);
/** Opened as a page, it runs nothing and stands apart from the panel, whatever the node put in it. */
const NOT_A_PAGE = "default-src 'none'; sandbox";

const isSafe = (method: string) => method === "GET" || method === "HEAD";

/** The path and query as they arrived, without the second secret some links of the panel carry. */
export function addressOf(c: Context<AppEnv>, path?: string): string {
  const url = new URL(c.req.url);
  if (url.searchParams.has(BINDING_QUERY)) {
    url.searchParams.delete(BINDING_QUERY);
  }
  return `${path ?? url.pathname}${url.search}`;
}

function bodyOf(c: Context<AppEnv>): Readable | undefined {
  const { body, headers } = c.req.raw;
  const onSocket = (c.env as AppEnv["Bindings"] | undefined)?.incoming !== undefined;
  const announced = headers.has("transfer-encoding") || Number(headers.get("content-length") ?? "0") > 0;
  // Off the network, a request with no body still has an empty stream for one.
  return body === null || isSafe(c.req.method) || (onSocket && !announced)
    ? undefined
    : Readable.fromWeb(body as ReadableStream);
}

export interface ForwardOptions {
  /** To look something up first, whatever is asked: what arrived with the request is left alone. */
  method?: "GET";
  /** Another path than the one asked for, for a page that names the node it is about. */
  path?: string;
  /** Whom it is for. The caller when left out. */
  actor?: LinkActor;
  /** For a path that reads a credential of its own, which has to reach it. */
  keepAuthorization?: boolean;
  /** Instead of the body that arrived, which somebody has read already. */
  body?: unknown;
  /** The body that arrived, as it was written, once somebody has read it: it can't be read off the network twice. */
  text?: string;
}

/** The caller's request, as the engine of a node is to receive it. */
export function forwarded(
  deps: Pick<AppDeps, "config">,
  c: Context<AppEnv>,
  options: ForwardOptions = {},
): LinkRequest {
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of c.req.raw.headers) {
    if (!KEPT_BACK.has(name) || (name === "authorization" && options.keepAuthorization === true)) {
      headers[name] = value;
    }
  }
  headers.host ??= new URL(c.req.url).host;
  headers["x-forwarded-proto"] = requestScheme(c, deps.config);
  headers[CLIENT_HEADER] = requestMeta(c, deps.config).ip;
  const method = options.method ?? c.req.method;
  const body =
    options.body !== undefined
      ? JSON.stringify(options.body)
      : options.method === undefined
        ? (options.text ?? bodyOf(c))
        : undefined;
  if (body === undefined) {
    // One announced and not sent would be taken from whatever comes next on the same connection.
    delete headers["content-length"];
  } else if (typeof body === "string") {
    headers["content-length"] = Buffer.byteLength(body);
  }
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  return {
    method,
    path: addressOf(c, options.path),
    headers,
    actor: options.actor ?? toLinkActor(c.get("principal")),
    body,
    signal: c.req.raw.signal,
  };
}

/**
 * The engine's answer as the panel passes it on. The body goes through as it comes, unless it was read
 * and is given back here.
 */
export function toResponse(c: Context<AppEnv>, answer: IncomingMessage, body?: string): Response {
  const headers = new Headers();
  for (let index = 0; index + 1 < answer.rawHeaders.length; index += 2) {
    const name = (answer.rawHeaders[index] ?? "").toLowerCase();
    if (PASSED_ON.has(name)) {
      headers.append(name, answer.rawHeaders[index + 1] ?? "");
    }
  }
  headers.set(PAGE_POLICY_HEADER, NOT_A_PAGE);
  const status = answer.statusCode ?? 502;
  if (c.req.method === "HEAD" || status === 204 || status === 205 || status === 304) {
    answer.resume();
    return new Response(null, { status, headers });
  }
  if (body !== undefined) {
    headers.delete("content-length");
    return new Response(body, { status, headers });
  }
  return new Response(Readable.toWeb(answer) as ReadableStream<Uint8Array>, { status, headers });
}

/** The newest Action the engine had when it answered. Null when it did not say. */
export function newestSeqOf(answer: IncomingMessage): number | null {
  const seq = Number(answer.headers[SEQ_HEADER] ?? Number.NaN);
  return Number.isSafeInteger(seq) ? seq : null;
}
