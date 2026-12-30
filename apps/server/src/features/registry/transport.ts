import { PassThrough, Writable } from "node:stream";
import { PROXY_CONTAINER } from "../../bootstrap/proxy-container";
import type { AppDeps } from "../../core/context";
import { DockerDriverError, type ExecSession } from "../../core/docker";
import { driveSession } from "../backups/exec-stream";
import { PROXY_SERVICE } from "../projects/network";
import { type HttpAnswer, HttpAnswers } from "./http";

/** Nothing answered, or nothing that can be taken for an answer. Says why, for the panel's own log. */
export class RegistryUnreachableError extends Error {}

export interface RegistryRequest {
  method: "GET" | "HEAD" | "POST" | "DELETE";
  path: string;
  /** What kinds of answer will do. JSON when left out. */
  accept?: string;
  /** JSON. */
  body?: string;
}

export interface RegistryAccount {
  user: string;
  password: string;
}

export interface AskOptions {
  signal?: AbortSignal;
  /** How long all of the requests may take together. */
  seconds?: number;
  /** Hears each answer as it comes, with the place of its request: the others may never be answered. */
  onAnswer?: (answer: HttpAnswer, index: number) => void;
}

const DEFAULT_SECONDS = 20;
/** Past the process's own end, before the panel ends it itself. */
const GRACE_MS = 5_000;
/** The tags of an image that has some ten thousand of them. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const PRINTABLE = /^[!-~]+$/;

function written(
  host: string,
  { user, password }: RegistryAccount,
  { method, path, body, accept = "application/json" }: RegistryRequest,
  isLast: boolean,
): string {
  if (!PRINTABLE.test(path)) {
    throw new Error("A path asked of a registry can only hold printable characters.");
  }
  const lines = [
    `${method} ${path} HTTP/1.1`,
    `Host: ${host}`,
    "User-Agent: opsifier",
    `Authorization: Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`,
    `Accept: ${accept}`,
    ...(body === undefined
      ? []
      : ["Content-Type: application/json", `Content-Length: ${Buffer.byteLength(body)}`]),
    `Connection: ${isLast ? "close" : "keep-alive"}`,
  ];
  return `${lines.join("\r\n")}\r\n\r\n${body ?? ""}`;
}

/** Sends each request once the one before it is answered, on the one connection the process holds open. */
function converse(
  session: ExecSession,
  requests: ReadonlyArray<{ text: string; isHead: boolean }>,
  { seconds, signal, onAnswer }: AskOptions & { seconds: number },
): Promise<HttpAnswer[]> {
  const input = new PassThrough();
  const answers: HttpAnswer[] = [];
  const reader = new HttpAnswers(MAX_BODY_BYTES).expecting(() => requests[answers.length]?.isHead === true);
  const said: string[] = [];

  return new Promise((resolve, reject) => {
    const take = (answer: HttpAnswer | null): void => {
      if (answer === null) {
        return;
      }
      onAnswer?.(answer, answers.length);
      answers.push(answer);
      const next = requests[answers.length];
      if (next === undefined) {
        // The process ends with its input. There is nothing left to wait for from it.
        input.end();
        resolve(answers);
      } else {
        input.write(next.text);
      }
    };
    const fail = (error: Error): void => {
      input.end();
      reject(signal?.aborted === true ? error : new RegistryUnreachableError(error.message));
    };
    const output = new Writable({
      write(piece: Buffer, _encoding, callback) {
        try {
          take(reader.push(piece));
        } catch (error) {
          fail(error as Error);
        }
        callback();
      },
    });

    input.write(requests[0]?.text ?? "");
    driveSession(session, {
      stdin: input,
      stdout: output,
      onStderr: (line) => said.push(line),
      timeoutMs: seconds * 1000 + GRACE_MS,
      ...(signal === undefined ? {} : { signal }),
    })
      .then(() => {
        take(reader.end());
        fail(new Error(said[0] ?? "The registry closed the connection without an answer."));
      })
      .catch(fail);
  });
}

/**
 * Asks a registry the way the proxy reaches it: from the proxy's own container, which is on the network of
 * every project, where the panel is on none. What runs there only passes bytes on, both ways, so an account's
 * password goes through its input and is never an argument that a list of processes would show.
 */
export async function askRegistry(
  deps: Pick<AppDeps, "docker">,
  at: { host: string; port: number },
  as: RegistryAccount,
  requests: readonly RegistryRequest[],
  { seconds = DEFAULT_SECONDS, ...options }: AskOptions = {},
): Promise<HttpAnswer[]> {
  if (requests.length === 0) {
    return [];
  }
  const texts = requests.map((request, index) => ({
    text: written(at.host, as, request, index === requests.length - 1),
    isHead: request.method === "HEAD",
  }));
  try {
    const proxy = await deps.docker.inspectPlainContainer(PROXY_CONTAINER);
    const session = await deps.docker.execAttach({
      service: PROXY_SERVICE,
      // Its input stays open until the answer is there: a request that ends early is taken for given up.
      command: ["timeout", String(seconds), "nc", at.host, String(at.port)],
      tty: false,
      ...(proxy?.state === "running" ? { containerId: PROXY_CONTAINER } : {}),
    });
    return await converse(session, texts, { ...options, seconds });
  } catch (error) {
    if (error instanceof DockerDriverError) {
      throw new RegistryUnreachableError(error.message);
    }
    throw error;
  }
}
