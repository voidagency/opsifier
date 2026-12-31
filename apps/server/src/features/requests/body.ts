import { asRequested, startImageBuildRequest } from "@opsifier/contract";
import type { Context } from "hono";
import type { AppEnv } from "../../core/context";
import { badRequest } from "../../core/errors";

type Body = Readonly<Record<string, unknown>>;

/** What nobody may write in vain: a route skips a body that is not said to be JSON, and does the rest for real. */
const NEVER_SKIPPED = Object.keys(asRequested);

/** What a route takes for JSON. It refuses a body that is said to be anything else. */
const IS_JSON = /^application\/([a-z-.]+\+)?json(;\s*[a-z0-9-]+=[^;]+)*$/i;

/**
 * What a request says, for whoever has to know it before its route does. Null when it says nothing that can be
 * read: its route is there to say so. Reading it here leaves it to be read again.
 */
export async function bodyOf(c: Context<AppEnv>): Promise<Body | null> {
  let body: unknown;
  try {
    body = JSON.parse(await c.req.text());
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return null;
  }
  if (IS_JSON.test(c.req.header("content-type") ?? "")) {
    return body as Body;
  }
  if (NEVER_SKIPPED.some((name) => name in body)) {
    throw badRequest("not_json", "Say that this is JSON, with the header Content-Type: application/json.");
  }
  return null;
}

/** Whether a request only asks what it would do. */
export const isDryRun = (body: Body | null): boolean => body?.dryRun === true;

/**
 * Whether an image is asked for by its commit alone. It is then called after that and the number of its build,
 * which no other image has been or will be, so nothing that runs is set to it.
 */
export function takesItsOwnName(body: Body | null): boolean {
  const { data } = startImageBuildRequest.safeParse(body);
  return data?.ref.kind === "commit" && data.names === undefined && !data.replace;
}

/** Puts another answer in place of the one there is, with a status of its own and none of its headers. */
export function answerWith(c: Context<AppEnv>, value: object, status: 200 | 202): void {
  c.res = undefined;
  c.res = c.json(value, status);
}
