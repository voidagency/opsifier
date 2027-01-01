import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import type { Principal } from "../../core/auth";
import type { ApiApp, AppEnv } from "../../core/context";

/** What the panel's own calls keep of the request they are made for: where it came from, and to what name. */
const AS_IT_CAME = ["host", "user-agent", "x-forwarded-for", "x-forwarded-proto"];

/** Where a request came from. It holds on to nothing of the request, which may have been answered long ago. */
export interface CameFrom {
  url: string;
  headers: ReadonlyArray<readonly [name: string, value: string]>;
  /** The other end of its connection. Undefined for one that did not come over the network. */
  peer: string | undefined;
}

export function cameFrom(c: Context<AppEnv>): CameFrom {
  let peer: string | undefined;
  try {
    peer = getConnInfo(c).remote.address;
  } catch {
    // No socket behind this request.
  }
  return {
    url: c.req.url,
    headers: AS_IT_CAME.flatMap((name) => {
      const value = c.req.header(name);
      return value === undefined ? [] : [[name, value] as const];
    }),
    peer,
  };
}

export interface SelfAnswer {
  status: number;
  /** What was answered, or null for nothing that can be read. */
  answer: unknown;
}

export type SelfCall = (
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
) => Promise<SelfAnswer>;

function readAnswer(text: string): unknown {
  try {
    return text === "" ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The panel calling itself, for somebody it has recognised: the call goes through every check that theirs
 * would, on this server and on a node, and ends up in the same places. They are looked up for each call: a
 * run of them can take a while.
 */
export function callsAs(app: ApiApp, from: CameFrom, who: () => Principal): SelfCall {
  return async (method, path, body, signal) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const headers = new Headers(from.headers.map(([name, value]): [string, string] => [name, value]));
    if (text !== undefined) {
      headers.set("content-type", "application/json");
      headers.set("content-length", String(Buffer.byteLength(text)));
    }
    const env = {
      ...(from.peer === undefined ? {} : { incoming: { socket: { remoteAddress: from.peer } } }),
      onBehalfOf: who(),
    } as unknown as AppEnv["Bindings"];
    const response = await app.fetch(
      new Request(new URL(path, from.url), { method, headers, body: text, signal }),
      env,
    );
    return { status: response.status, answer: readAnswer(await response.text()) };
  };
}
