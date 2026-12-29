import type { Connection } from "./connection";
import { ClientError } from "./errors";

const DEFAULT_TIMEOUT_MS = 60_000;

export type QueryValue = string | number | boolean | undefined;

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  body?: unknown;
  /**
   * Bytes sent as they are, in place of a JSON body: an archive of source code, for one. A `Blob` made
   * from a file is read from the disk as it goes, so its size costs no memory.
   */
  raw?: { body: Uint8Array | Blob; contentType: string };
  timeoutMs?: number;
  signal?: AbortSignal;
}

function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/** A path as it would be written in the OpenAPI document, only filled in: no scheme, host or query. */
function checkedPath(path: string): string {
  const segments = path.split("/").slice(1);
  const clean =
    path.startsWith("/api/v1/") &&
    !/[\\?#{}]/.test(path) &&
    segments.every((segment) => {
      const decoded = decodeSegment(segment);
      return decoded !== undefined && decoded !== "" && decoded !== "." && decoded !== "..";
    });
  if (!clean) {
    throw new ClientError("invalid_path", `Not a path under /api/v1: "${path}".`);
  }
  return path;
}

/** Accepts a path from the reference (`/api/v1/projects`) or a shorter one (`/projects`, `projects`). */
export function normalizeApiPath(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith("/api/v1/") ? trimmed : `/api/v1/${trimmed.replace(/^\/+/, "")}`;
}

/** An address as it can safely be repeated in a message: a query string can carry anything. */
function destination(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

export class PanelClient {
  constructor(
    private readonly connection: Connection,
    private readonly send: typeof fetch = fetch,
  ) {}

  /** The panel this client talks to, and the only place its key ever goes. */
  get panelOrigin(): string {
    return this.connection.url.origin;
  }

  async request<T = unknown>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const { response, url, content } = await this.exchange(
      method,
      path,
      options,
      "application/json",
      (answer) => answer.text(),
    );
    const document = this.documentOf(response, url, content);
    if (!response.ok) {
      throw this.refusalOf(response, document);
    }
    return document as T;
  }

  /** A file the panel keeps, whole, as its bytes. A refusal is read as that of any other call. */
  async download(path: string, options: Omit<RequestOptions, "body" | "raw"> = {}): Promise<Uint8Array> {
    const { response, url, content } = await this.exchange<string | ArrayBuffer>(
      "GET",
      path,
      options,
      "*/*",
      (answer) => (answer.ok ? answer.arrayBuffer() : answer.text()),
    );
    if (typeof content === "string") {
      throw this.refusalOf(response, this.documentOf(response, url, content));
    }
    return new Uint8Array(content);
  }

  /** Sends one request and reads its whole answer, whatever the panel says in it. */
  private async exchange<C>(
    method: string,
    path: string,
    options: RequestOptions,
    accept: string,
    read: (response: Response) => Promise<C>,
  ): Promise<{ response: Response; url: URL; content: C }> {
    // Every path starts with `/api/v1/` by now, so resolving it can only ever land on the panel.
    const url = new URL(checkedPath(path), this.connection.url);
    for (const [name, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) {
        url.searchParams.set(name, String(value));
      }
    }

    const headers: Record<string, string> = { accept };
    if (this.connection.apiKey !== "") {
      headers.authorization = `${this.connection.scheme ?? "Bearer"} ${this.connection.apiKey}`;
    }
    if (options.raw !== undefined) {
      headers["content-type"] = options.raw.contentType;
    } else if (options.body !== undefined) {
      headers["content-type"] = "application/json";
    }

    let response: Response;
    let content: C;
    try {
      response = await this.send(url, {
        method,
        headers,
        body:
          options.raw !== undefined
            ? // Node's fetch and React Native's both send any Uint8Array. The DOM's types, which the app is
              // checked against, only name the ones on an ArrayBuffer.
              (options.raw.body as RequestInit["body"])
            : options.body === undefined
              ? undefined
              : JSON.stringify(options.body),
        // Our own decision for each response, below: following would resend the key wherever it points.
        redirect: "manual",
        signal: AbortSignal.any([
          AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
          ...(options.signal === undefined ? [] : [options.signal]),
        ]),
      });
      content = await read(response);
    } catch (error) {
      if (options.signal?.aborted === true) {
        throw new ClientError("cancelled", "Interrupted.");
      }
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new ClientError("timeout", `The panel at ${url.origin} did not answer in time.`);
      }
      throw new ClientError("unreachable", `Could not reach the panel at ${url.origin}.`);
    }

    if (response.status >= 300 && response.status < 400) {
      throw this.refuseRedirect(url, response.headers.get("location"));
    }
    return { response, url, content };
  }

  private documentOf(response: Response, url: URL, text: string): unknown {
    try {
      return text === "" ? undefined : JSON.parse(text);
    } catch {
      throw new ClientError(
        "not_json",
        `The answer from ${destination(url)} was not JSON (HTTP ${response.status}).`,
        response.status,
      );
    }
  }

  private refusalOf(response: Response, document: unknown): ClientError {
    const refusal = (
      document as {
        error?: {
          code?: string;
          message?: string;
          fields?: Record<string, string>;
          params?: Record<string, string | number>;
        };
      }
    )?.error;
    return new ClientError(
      refusal?.code ?? `http_${response.status}`,
      refusal?.message ?? `The panel answered HTTP ${response.status}.`,
      response.status,
      refusal?.fields,
      refusal?.params,
    );
  }

  private refuseRedirect(from: URL, location: string | null): ClientError {
    let target = "";
    try {
      target = location === null ? "" : ` to ${destination(new URL(location, from))}`;
    } catch {
      // Not an address at all: there is nothing worth repeating.
    }
    return new ClientError(
      "redirect_refused",
      `${from.origin} answered with a redirect${target}. Nothing was sent there.`,
    );
  }
}
