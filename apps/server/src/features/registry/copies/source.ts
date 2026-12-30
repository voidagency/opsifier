import { request as overHttp } from "node:http";
import { request as overHttps } from "node:https";
import { REGISTRY_PORT } from "@opsifier/contract";
import { PROXY_CONTAINER } from "../../../bootstrap/proxy-container";
import type { AppDeps } from "../../../core/context";
import type { RegistrySource } from "../../services/compile/registry";
import { fileOf, MANIFESTS } from "../manifests";
import {
  askRegistry,
  type RegistryAccount,
  type RegistryRequest,
  RegistryUnreachableError,
} from "../transport";

export interface AddressQuestion {
  host: string;
  /** False for an address that is only answered without encryption. */
  https?: boolean;
  path: string;
  method: "GET" | "HEAD";
  as: RegistryAccount;
  /** Through the proxy of this server, whatever the name leads to. */
  here?: boolean;
  /** How long an answer is waited for. */
  timeoutMs?: number;
}

/** Asks as anybody: no name and no password are sent. */
export const NOBODY: RegistryAccount = { user: "", password: "" };

export interface AddressAnswer {
  status: number;
  digest: string | null;
  /** What answers says of itself that it is a registry. */
  registry?: boolean;
}

/** Asks a registry something on its address, the way anybody does. Null when nothing answers there. */
export type AskAddress = (question: AddressQuestion) => Promise<AddressAnswer | null>;

const TIMEOUT_MS = 15_000;

const ask: AskAddress = ({ host, https = true, path, method, as, here = false, timeoutMs = TIMEOUT_MS }) =>
  new Promise((resolve) => {
    const outgoing = (https ? overHttps : overHttp)(
      {
        host: here ? PROXY_CONTAINER : host,
        path,
        method,
        headers: { host, accept: MANIFESTS, "user-agent": "opsifier" },
        auth: as === NOBODY ? undefined : `${as.user}:${as.password}`,
        servername: host,
        // Its own proxy answers with the certificate it has, and may still be waiting for a better one.
        rejectUnauthorized: !here,
        agent: false,
        timeout: timeoutMs,
      },
      (answer) => {
        answer.resume();
        const digest = answer.headers["docker-content-digest"];
        resolve({
          status: answer.statusCode ?? 0,
          digest: typeof digest === "string" ? digest : null,
          registry: answer.headers["docker-distribution-api-version"] !== undefined,
        });
      },
    );
    outgoing.on("timeout", () => outgoing.destroy(new Error("It did not answer in time.")));
    outgoing.on("error", () => resolve(null));
    outgoing.end();
  });

const ways = new WeakMap<AppDeps, AskAddress>();

/** For a simulated server, whose addresses lead nowhere. */
export const answerAddressesWith = (deps: AppDeps, way: AskAddress): void => {
  ways.set(deps, way);
};

export const askAddress = (deps: AppDeps, question: AddressQuestion): Promise<AddressAnswer | null> =>
  (ways.get(deps) ?? ask)(question);

/** A way from a copy to its original. */
export interface Way extends RegistrySource {
  /** What that one is called on its server, where the proxy is on the networks of all the projects. */
  inside: string;
}

/** What an original answers its copy on the way there is to it: a status each, or null where nothing answers. */
async function statusesOn(
  deps: AppDeps,
  { url, user, password, inside }: Way,
  requests: ReadonlyArray<RegistryRequest & { method: "GET" | "HEAD" }>,
  signal: AbortSignal,
): Promise<Array<number | null>> {
  const { protocol, hostname } = new URL(url);
  const as = { user, password };
  if (protocol === "https:") {
    const statuses: Array<number | null> = [];
    for (const { method, path } of requests) {
      signal.throwIfAborted();
      statuses.push((await askAddress(deps, { host: hostname, path, method, as }))?.status ?? null);
    }
    return statuses;
  }
  try {
    const answers = await askRegistry(deps, { host: inside, port: REGISTRY_PORT }, as, requests, { signal });
    return requests.map((_, index) => answers[index]?.status ?? null);
  } catch (error) {
    if (!(error instanceof RegistryUnreachableError)) {
      throw error;
    }
    return requests.map(() => null);
  }
}

/** Whether a copy can read its original on a way. Asked when it brings nothing back. */
export async function trySource(
  deps: AppDeps,
  way: Way,
  signal: AbortSignal,
): Promise<"open" | "refused" | "unreachable"> {
  const [status] = await statusesOn(deps, way, [{ method: "GET", path: "/v2/" }], signal);
  if (status === 200) {
    return "open";
  }
  return status === 401 || status === 403 ? "refused" : "unreachable";
}

/**
 * Which of these files of an image its original lacks itself, so that no copy can have them. An address that
 * leads elsewhere says that of everything: it is believed only when it lets the copy in right after.
 */
export async function lackedThere(
  deps: AppDeps,
  way: Way,
  image: string,
  digests: readonly string[],
  signal: AbortSignal,
): Promise<ReadonlySet<string>> {
  const asked = digests.map((digest) => ({ ...fileOf({ image, digest }, "HEAD"), method: "HEAD" as const }));
  const statuses = await statusesOn(deps, way, asked, signal);
  const lacked = digests.filter((_, index) => statuses[index] === 404);
  return new Set(lacked.length > 0 && (await trySource(deps, way, signal)) === "open" ? lacked : []);
}
