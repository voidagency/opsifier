import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { type NodeJoinStep, type SignedJoinMessage, signedJoinMessage } from "@opsifier/contract";
import type { z } from "zod";
import { type JoinCode, openJoin, signJoin } from "./signing";

const TIMEOUT_MS = 20_000;
const MAX_ANSWER_BYTES = 64 * 1024;
const MAX_REDIRECTS = 3;

/** The panel said no, or could not be asked. The message is for whoever runs the command. */
export class JoinFailure extends Error {
  override readonly name = "JoinFailure";

  constructor(
    message: string,
    /** The panel's own code for it. Null when it was never reached. */
    readonly code: string | null = null,
  ) {
    super(message);
  }
}

/**
 * The server's side of the exchange with the panel it joins. Each message is signed with the command's
 * code in both directions and holds nothing secret, so the connection proves nothing and hides nothing:
 * a panel whose certificate has not been delivered yet can have nodes all the same.
 */
export class JoinClient {
  constructor(
    private readonly panel: string,
    private readonly code: JoinCode,
  ) {}

  async ask<T>(step: NodeJoinStep, schema: z.ZodType<T>, value: unknown = {}): Promise<T> {
    const message = signJoin(this.code, step, "request", value);
    const answer = await this.post(`${this.panel}/api/v1/node-join/${this.code.id}/${step}`, message);
    const opened = answer.nonce === message.nonce ? openJoin(this.code, step, "answer", answer) : undefined;
    const parsed = opened === undefined ? undefined : schema.safeParse(opened);
    if (parsed === undefined || !parsed.success) {
      throw new JoinFailure(
        `Something else than the panel answered at ${this.panel}: its answer does not carry the command's signature.`,
      );
    }
    return parsed.data;
  }

  private async post(address: string, message: SignedJoinMessage): Promise<SignedJoinMessage> {
    let url = new URL(address);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const { status, location, text } = await send(url, JSON.stringify(message)).catch((error: unknown) => {
        const reason = error instanceof Error ? error.message || error.name : String(error);
        throw new JoinFailure(`Could not reach the panel at ${url.origin}: ${reason}`);
      });
      if (status >= 300 && status < 400 && location !== undefined) {
        url = new URL(location, url);
        continue;
      }
      const body = parseJson(text);
      const parsed = signedJoinMessage.safeParse(body);
      if (status === 200 && parsed.success) {
        return parsed.data;
      }
      const { code, message: said } =
        (body as { error?: { code?: unknown; message?: unknown } } | undefined)?.error ?? {};
      throw new JoinFailure(
        typeof said === "string" ? said : `The panel at ${url.origin} answered ${status}.`,
        typeof code === "string" ? code : null,
      );
    }
    throw new JoinFailure(`The panel at ${url.origin} keeps sending this server somewhere else.`);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function send(url: URL, body: string): Promise<{ status: number; location?: string; text: string }> {
  return new Promise((resolve, reject) => {
    const options = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        "user-agent": "opsifier-join",
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    };
    const receive = (response: IncomingMessage) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("error", reject);
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_ANSWER_BYTES) {
          response.destroy(new Error("Its answer is too long."));
        }
        chunks.push(chunk);
      });
      response.on("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          location: response.headers.location,
          text: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    };
    const outgoing =
      url.protocol === "https:"
        ? httpsRequest(url, { ...options, rejectUnauthorized: false }, receive)
        : httpRequest(url, options, receive);
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}
