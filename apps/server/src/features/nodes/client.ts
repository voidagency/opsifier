import {
  Agent,
  type ClientRequest,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
} from "node:http";
import { connect } from "node:net";
import { type Duplex, Readable } from "node:stream";
import { WebSocket } from "ws";
import type { z } from "zod";
import { ACTOR_HEADER, type LinkActor, writeActor } from "../../core/link";
import { PROXY_DOOR } from "../../core/link/passage";

/** The engine at the other end could not be asked, or hung up before it answered. */
export class LinkError extends Error {
  override readonly name = "LinkError";
}

/** The engine answered, and not with what was asked of it. */
export class LinkRefusal extends Error {
  override readonly name = "LinkRefusal";

  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface LinkRequest {
  method?: string;
  path: string;
  headers?: OutgoingHttpHeaders;
  body?: string | Readable;
  /** On whose behalf. The panel itself when left out. */
  actor?: LinkActor;
  signal?: AbortSignal;
  /** Gives up when the answer has not started by then. */
  timeoutMs?: number;
}

/** What may be read of an answer that is kept whole here, and how long it may take to come. */
export interface AnswerLimits {
  maxBytes?: number;
  timeoutMs?: number;
}

/** A question of the panel itself. Whatever the node does with it, it ends by then. */
export interface LinkQuestion extends Omit<LinkRequest, "body" | "timeoutMs"> {
  body?: unknown;
  /** Gives up when the whole answer is not there by then. */
  timeoutMs: number;
  maxBytes?: number;
}

const MAX_ANSWER_BYTES = 1024 * 1024;
const ANSWER_TIMEOUT_MS = 30_000;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const HANDSHAKE_TIMEOUT_MS = 10_000;
const TOO_SLOW = "It did not answer in time.";
const CLOSED = "The link to it was closed.";
const isSafe = (method: string) => method === "GET" || method === "HEAD";

/** Speaks HTTP to a node's engine through this panel's end of the tunnel. */
export class LinkClient {
  /** Reading again costs nothing, so reads share connections. A change always gets one of its own. */
  private readonly agent = new Agent({ keepAlive: true, maxFreeSockets: 8 });
  private readonly underWay = new Set<ClientRequest>();
  private readonly passages = new Set<Duplex>();
  private closed = false;

  constructor(readonly socket: string) {}

  /** For good. Whatever is under way ends with it: nobody goes on waiting for a server that was let go. */
  close(): void {
    this.closed = true;
    for (const request of this.underWay) {
      request.destroy(new Error(CLOSED));
    }
    for (const passage of this.passages) {
      passage.destroy();
    }
    this.agent.destroy();
  }

  /** Resolves once the answer has started. Its body is for the caller to read, or to throw away. */
  async send(request: LinkRequest): Promise<IncomingMessage> {
    try {
      return await this.attempt(request);
    } catch (error) {
      // A kept connection can close just as it is used again. Nothing was read or changed by then.
      if (error instanceof StaleConnection && request.signal?.aborted !== true) {
        return this.attempt(request, false);
      }
      throw error;
    }
  }

  private attempt(request: LinkRequest, reuse = true): Promise<IncomingMessage> {
    const { method = "GET", path, headers, body, actor = { kind: "panel" }, signal, timeoutMs } = request;
    if (this.closed) {
      return Promise.reject(new LinkError(CLOSED));
    }
    return new Promise((resolve, reject) => {
      const shared = reuse && isSafe(method) && body === undefined;
      // Node leaves out where a body ends for the methods that seldom have one, and it would be lost.
      const framing =
        body instanceof Readable && headers?.["content-length"] === undefined
          ? { "transfer-encoding": "chunked" }
          : {};
      const outgoing = httpRequest({
        socketPath: this.socket,
        path,
        method,
        // The engine is not reached by name, and Node would otherwise make one up from the socket.
        headers: { host: "localhost", ...headers, ...framing, [ACTOR_HEADER]: writeActor(actor) },
        agent: shared ? this.agent : false,
        signal,
      });
      this.underWay.add(outgoing);
      outgoing.once("close", () => this.underWay.delete(outgoing));
      let timer: NodeJS.Timeout | undefined;
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => outgoing.destroy(new Error(TOO_SLOW)), timeoutMs);
      }
      outgoing.once("response", (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      outgoing.on("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        const Failure = shared && outgoing.reusedSocket ? StaleConnection : LinkError;
        reject(new Failure(error.message, { cause: error }));
      });
      if (body instanceof Readable) {
        body.on("error", (error) => outgoing.destroy(error));
        body.pipe(outgoing);
      } else {
        outgoing.end(body);
      }
    });
  }

  /** Opens a WebSocket for somebody. Like any other, it is not open yet when this returns it. */
  connect(path: string, actor: LinkActor): WebSocket {
    return new WebSocket(`ws://localhost${path}`, {
      createConnection: (() => connect(this.socket)) as typeof connect,
      headers: { [ACTOR_HEADER]: writeActor(actor) },
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
      maxPayload: MAX_FRAME_BYTES,
      perMessageDeflate: false,
    });
  }

  /** Opens a connection to the proxy of that server, through its engine. */
  passage(): Promise<Duplex> {
    if (this.closed) {
      return Promise.reject(new LinkError(CLOSED));
    }
    return new Promise((resolve, reject) => {
      const asking = httpRequest({
        socketPath: this.socket,
        method: "CONNECT",
        path: PROXY_DOOR,
        headers: { host: PROXY_DOOR },
        agent: false,
      });
      this.underWay.add(asking);
      const timer = setTimeout(() => asking.destroy(new Error(TOO_SLOW)), HANDSHAKE_TIMEOUT_MS);
      asking.once("close", () => {
        clearTimeout(timer);
        this.underWay.delete(asking);
      });
      asking.once("error", (error) => reject(new LinkError(error.message, { cause: error })));
      asking.once("connect", (response, passage: Duplex, head: Buffer) => {
        clearTimeout(timer);
        this.underWay.delete(asking);
        if (response.statusCode !== 200) {
          passage.destroy();
          reject(new LinkRefusal(response.statusCode ?? 0, "Its proxy does not answer."));
          return;
        }
        this.passages.add(passage);
        passage.once("close", () => this.passages.delete(passage));
        passage.on("error", () => {});
        if (head.length > 0) {
          passage.unshift(head);
        }
        resolve(passage);
      });
      asking.end();
    });
  }

  /** Asks for JSON and checks it. A status that isn't a success is a {@link LinkRefusal}. */
  async json<T>(schema: z.ZodType<T>, question: LinkQuestion): Promise<T> {
    const { body, headers, maxBytes, timeoutMs, ...rest } = question;
    const deadline = performance.now() + timeoutMs;
    const response = await this.send({
      ...rest,
      timeoutMs,
      ...(body === undefined
        ? { headers }
        : { headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    const text = await readText(response, { maxBytes, timeoutMs: deadline - performance.now() });
    const status = response.statusCode ?? 0;
    let value: unknown;
    try {
      value = text === "" ? undefined : JSON.parse(text);
    } catch {
      throw new LinkRefusal(status, "Its answer could not be read.");
    }
    if (status < 200 || status > 299) {
      const said = (value as { error?: { message?: unknown } } | undefined)?.error?.message;
      throw new LinkRefusal(status, typeof said === "string" ? said : `It answered ${status}.`);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new LinkRefusal(status, "Its answer is not one this panel knows.");
    }
    return parsed.data;
  }
}

class StaleConnection extends LinkError {}

/** The whole body as text. One that is too long, or never ends, is given up on. */
export async function readText(
  response: IncomingMessage,
  { maxBytes = MAX_ANSWER_BYTES, timeoutMs = ANSWER_TIMEOUT_MS }: AnswerLimits = {},
): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  const timer = setTimeout(() => response.destroy(new LinkError(TOO_SLOW)), Math.max(0, timeoutMs));
  try {
    for await (const chunk of response) {
      const bytes = chunk as Buffer;
      size += bytes.length;
      if (size > maxBytes) {
        response.destroy();
        throw new LinkRefusal(response.statusCode ?? 0, "Its answer is too long.");
      }
      chunks.push(bytes);
    }
  } catch (error) {
    if (error instanceof LinkRefusal || error instanceof LinkError) {
      throw error;
    }
    throw new LinkError(error instanceof Error ? error.message : "It hung up.", { cause: error });
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Waits this long for something a node has a part in, and no longer. What is under way there goes on. */
export async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LinkError(TOO_SLOW)), Math.max(0, ms));
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
