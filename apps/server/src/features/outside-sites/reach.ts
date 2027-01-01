import type { X509Certificate } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { get as getPlain, type IncomingMessage } from "node:http";
import { get as getSecure } from "node:https";
import type { Readable } from "node:stream";
import { connect } from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { OutsideRecordType } from "@opsifier/contract";
import { issuerOf } from "../certificates/read";
import {
  connectionTo,
  isPrivateAddress,
  type ResolvedDestination,
  resolveDestination,
} from "../notifications/destinations";

/** How long one address of a site gets to answer, all of it included. */
const ANSWER_MS = 15_000;

/** Why nothing came back. The contract has a sentence for each, but for `certificate`, which is told of apart. */
export type Silence = "slow" | "refused" | "cut" | "no_name" | "private" | "failed" | "certificate";

export class NoAnswer extends Error {
  override readonly name = "NoAnswer";
  constructor(readonly why: Silence) {
    super(`Nothing came back: ${why}.`);
  }
}

export interface Answer {
  status: number;
  /** By their names in lower case. One that was sent several times has its values one after the other. */
  headers: Readonly<Record<string, string>>;
  body: string;
  /** There was more of it than was read. */
  cut: boolean;
}

/** A certificate, as a visitor is shown it. */
export interface Shown {
  /** What browsers hold against it. `chain`: it is only short of the one that links it to its authority. */
  problem: "ended" | "too_early" | "other_name" | "untrusted" | "chain" | null;
  start: number;
  end: number;
  names: string[];
  issuer: string;
  pem: string;
}

/** All that a reading does on the network. It only ever asks, as a visitor would, and sends nothing of its own. */
export interface Reach {
  /** Where the name leads. Every connection goes to these, so that it can't lead elsewhere in between. */
  addresses(host: string, signal: AbortSignal): Promise<ResolvedDestination[]>;
  certificate(url: URL, addresses: readonly ResolvedDestination[], signal: AbortSignal): Promise<Shown>;
  get(
    url: URL,
    options: {
      addresses: readonly ResolvedDestination[];
      maxBytes: number;
      /** The certificate that was shown, when it is only short of its chain: it is then the one to be trusted. */
      trust?: string | undefined;
    },
    signal: AbortSignal,
  ): Promise<Answer>;
  /** Null when nobody answered, which is not the same as no record. */
  records(type: OutsideRecordType, name: string, signal: AbortSignal): Promise<string[] | null>;
}

const SILENCES: Record<string, Silence> = {
  ETIMEDOUT: "slow",
  TimeoutError: "slow",
  ECONNREFUSED: "refused",
  ECONNRESET: "cut",
  EPIPE: "cut",
  ENOTFOUND: "no_name",
  ENODATA: "no_name",
};
const CERTIFICATE_ERROR = /^(?:CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|ERR_TLS_CERT_|HOSTNAME_)/;

/** Once every address of a name was tried, Node puts the reasons together: the first says as much as any. */
function silenceOf(error: unknown): NoAnswer {
  if (error instanceof NoAnswer) {
    return error;
  }
  const one = (error instanceof AggregateError ? error.errors[0] : error) as
    | NodeJS.ErrnoException
    | undefined;
  const code = one?.code !== undefined && typeof one.code === "string" ? one.code : (one?.name ?? "");
  const aborted = code === "ABORT_ERR" || code === "AbortError";
  return new NoAnswer(
    CERTIFICATE_ERROR.test(code) ? "certificate" : aborted ? "slow" : (SILENCES[code] ?? "failed"),
  );
}

/** Waits for work that can't be stopped, for as long as somebody wants it. */
function within<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) {
      stop();
    }
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

async function addresses(host: string, signal: AbortSignal): Promise<ResolvedDestination[]> {
  const found = await within(signal, resolveDestination(host, { allowPrivate: true })).catch(() => {
    signal.throwIfAborted();
    throw new NoAnswer("no_name");
  });
  // A site is somewhere everybody can go. What is on a private address is not one, and is none of its business.
  if (found.some(({ address }) => isPrivateAddress(address))) {
    throw new NoAnswer("private");
  }
  return found;
}

function problemOf(shown: X509Certificate, host: string, refusal: string | undefined): Shown["problem"] {
  const now = Date.now();
  if (Date.parse(shown.validTo) <= now) {
    return "ended";
  }
  if (Date.parse(shown.validFrom) > now) {
    return "too_early";
  }
  if (shown.checkHost(host, { subject: "never" }) === undefined) {
    return "other_name";
  }
  if (refusal === undefined) {
    return null;
  }
  return refusal === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ? "chain" : "untrusted";
}

/** Only looks at what is shown: nothing is sent, and nothing the site answers is read. */
function certificate(url: URL, to: readonly ResolvedDestination[], signal: AbortSignal): Promise<Shown> {
  return new Promise<Shown>((resolve, reject) => {
    signal.throwIfAborted();
    const socket = connect({
      host: url.hostname,
      port: Number(url.port || 443),
      servername: url.hostname,
      // One that browsers refuse is what somebody wants to hear of.
      rejectUnauthorized: false,
      ALPNProtocols: ["http/1.1"],
      ...connectionTo(to),
    });
    const end = (settle: () => void) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      socket.destroy();
      settle();
    };
    const stop = () => end(() => reject(signal.reason));
    const timer = setTimeout(() => end(() => reject(new NoAnswer("slow"))), ANSWER_MS);
    signal.addEventListener("abort", stop, { once: true });
    socket.on("error", (error) => end(() => reject(silenceOf(error))));
    socket.on("close", () => end(() => reject(new NoAnswer("cut"))));
    socket.on("secureConnect", () => {
      const shown = socket.getPeerX509Certificate();
      if (shown === undefined) {
        end(() => reject(new NoAnswer("failed")));
        return;
      }
      // Node says why in a word, whatever its types make of it.
      const refusal = socket.authorized ? undefined : String(socket.authorizationError);
      const names = (shown.subjectAltName ?? "").split(", ").map((name) => name.replace(/^DNS:/, ""));
      end(() =>
        resolve({
          problem: problemOf(shown, url.hostname, refusal),
          start: Date.parse(shown.validFrom),
          end: Date.parse(shown.validTo),
          names: names.filter((name) => name !== ""),
          issuer: issuerOf(shown) ?? "?",
          pem: shown.toString(),
        }),
      );
    });
  });
}

/** Asked not to, some servers squeeze what they send all the same. */
function unpacked(response: IncomingMessage): Readable {
  const unpack = {
    gzip: createGunzip,
    "x-gzip": createGunzip,
    deflate: createInflate,
    br: createBrotliDecompress,
  }[String(response.headers["content-encoding"] ?? "").toLowerCase()];
  if (unpack === undefined) {
    return response;
  }
  const stream = unpack();
  response.on("error", (error) => stream.destroy(error));
  return response.pipe(stream);
}

function textOf(body: Buffer, contentType: string): string {
  const charset =
    /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(body.toString("latin1", 0, 2048))?.[1];
  try {
    return new TextDecoder(charset ?? "utf-8").decode(body);
  } catch {
    return body.toString("utf8");
  }
}

const HEADERS = {
  // The name the panel's other checks go by, so that a firewall that lets one in lets in the other.
  "user-agent": "Opsifier-Site-Checks/1.0",
  accept: "text/html,application/xhtml+xml,*/*;q=0.8",
  "accept-encoding": "identity",
};

const get: Reach["get"] = (url, { addresses: to, maxBytes, trust }, signal) =>
  new Promise<Answer>((resolve, reject) => {
    const refuse = (error: unknown) => reject(signal.aborted ? signal.reason : silenceOf(error));
    const request = (url.protocol === "https:" ? getSecure : getPlain)(
      url,
      {
        agent: false,
        headers: HEADERS,
        signal: AbortSignal.any([signal, AbortSignal.timeout(ANSWER_MS)]),
        ...(trust === undefined ? {} : { ca: trust, allowPartialTrustChain: true }),
        ...connectionTo(to),
      },
      (response) => {
        const headers = Object.fromEntries(
          Object.entries(response.headersDistinct).map(([name, values]) => [name, (values ?? []).join(", ")]),
        );
        const chunks: Buffer[] = [];
        let size = 0;
        const end = (cut: boolean) =>
          resolve({
            status: response.statusCode ?? 0,
            headers,
            body: textOf(Buffer.concat(chunks).subarray(0, maxBytes), headers["content-type"] ?? ""),
            cut,
          });
        response.on("error", refuse);
        const body = unpacked(response);
        body.on("error", refuse);
        body.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          size += chunk.length;
          if (size > maxBytes) {
            // Settled before the connection goes, which would pass for a failure.
            end(true);
            request.destroy();
          }
        });
        body.on("end", () => end(false));
      },
    );
    request.on("error", refuse);
  });

const NO_RECORD = new Set(["ENOTFOUND", "ENODATA"]);

async function records(type: OutsideRecordType, name: string, signal: AbortSignal): Promise<string[] | null> {
  signal.throwIfAborted();
  const resolver = new Resolver({ timeout: 3_000, tries: 2 });
  const stop = () => resolver.cancel();
  signal.addEventListener("abort", stop, { once: true });
  try {
    switch (type) {
      case "A":
        return await resolver.resolve4(name);
      case "AAAA":
        return await resolver.resolve6(name);
      case "CNAME":
        return await resolver.resolveCname(name);
      case "NS":
        return await resolver.resolveNs(name);
      case "MX":
        return (await resolver.resolveMx(name)).map(({ priority, exchange }) => `${priority} ${exchange}`);
      case "TXT":
        return (await resolver.resolveTxt(name)).map((parts) => parts.join(""));
      case "CAA":
        return (await resolver.resolveCaa(name)).map(({ critical, ...said }) =>
          [critical, ...Object.entries(said).map(([tag, value]) => `${tag} "${value}"`)].join(" "),
        );
    }
  } catch (error) {
    signal.throwIfAborted();
    return NO_RECORD.has((error as NodeJS.ErrnoException).code ?? "") ? [] : null;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export const network: Reach = { addresses, certificate, get, records };
