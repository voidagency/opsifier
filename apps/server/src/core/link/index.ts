import { dirname, join } from "node:path";
import type { Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context";

/**
 * A panel reaches the engine of a node through one Unix socket, at the end of an SSH tunnel. Getting to
 * that socket takes root on the node or the panel's key, so what arrives there is the panel speaking.
 * It says for whom in these headers, which are never believed from anywhere else.
 */
export const ACTOR_HEADER = "x-opsifier-actor";
/** The address of whoever sent the panel the request it passes on. */
export const CLIENT_HEADER = "x-opsifier-client";

const linkActor = z.discriminatedUnion("kind", [
  /** The panel itself, for what only it may ask of an engine. */
  z.object({ kind: z.literal("panel") }),
  /** A request that carries a credential of its own, such as a deployment trigger. */
  z.object({ kind: z.literal("none") }),
  z.object({
    kind: z.literal("session"),
    user: z.string().min(1),
    session: z.string().min(1),
    /** What it was opened from. One that this engine doesn't know is taken for a program's. */
    sessionKind: z.enum(["browser", "command-line", "mobile"]).optional().catch(undefined),
    /** The person has just proved again to the panel who they are: a node has nothing to check that with. */
    proved: z.boolean().optional(),
    /** What asked for it, when the person only approved it. */
    askedBy: z.string().optional(),
  }),
  z.object({
    kind: z.literal("token"),
    user: z.string().min(1),
    token: z.string().min(1),
    name: z.string(),
    level: z.enum(["read", "write"]),
    /** A delivery pipeline's. Its level says that it only reads, which is all an older node lets it do. */
    pipeline: z.boolean().optional(),
    /** Of a program that works in sandboxes only. `projects` are those it has, as the panel says. */
    sandbox: z.boolean().optional(),
    projects: z.array(z.string()).nullable(),
  }),
]);
export type LinkActor = z.infer<typeof linkActor>;

export const writeActor = (actor: LinkActor): string =>
  Buffer.from(JSON.stringify(actor), "utf8").toString("base64url");

/** Null for anything but an actor this version can read. */
export function readActor(header: string | string[] | undefined): LinkActor | null {
  if (typeof header !== "string") {
    return null;
  }
  try {
    return linkActor.parse(JSON.parse(Buffer.from(header, "base64url").toString("utf8")));
  } catch {
    return null;
  }
}

/** Whether this request came through the link. A test's request has no bindings at all. */
export const cameOverLink = (c: Context<AppEnv>): boolean =>
  (c.env as AppEnv["Bindings"] | undefined)?.link === true;

/** The account the panel's key signs in to on a node: it can open the engine's socket and nothing else. */
export const LINK_USER = "opsifier-link";
/** Where a node keeps that account's key and the engine's socket. */
export const LINK_DIR = "/var/lib/opsifier-link";
export const LINK_SOCKET = `${LINK_DIR}/api.sock`;
/** Where the key of a node's panel is, beside the socket that key opens. */
export const keysFile = (socket: string): string => join(dirname(socket), ".ssh", "authorized_keys");
