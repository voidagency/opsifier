import { z } from "zod";

/** Topics look like `actions`, `action:<id>` or `service-logs:<project>/<service>`. */
export const realtimeTopic = z
  .string()
  .regex(/^[a-z][a-z-]{0,31}(:[A-Za-z0-9_./-]{1,200})?$/, "Invalid topic");

/** Frames the browser sends on /api/v1/ws. */
export const realtimeClientFrame = z.discriminatedUnion("t", [
  z.object({ t: z.literal("sub"), topic: realtimeTopic }),
  z.object({ t: z.literal("unsub"), topic: realtimeTopic }),
]);
export type RealtimeClientFrame = z.infer<typeof realtimeClientFrame>;

/** Frames the server sends on /api/v1/ws. */
export const realtimeServerFrame = z.discriminatedUnion("t", [
  z.object({ t: z.literal("data"), topic: z.string(), payload: z.unknown() }),
  z.object({ t: z.literal("error"), code: z.string(), message: z.string() }),
]);
export type RealtimeServerFrame = z.infer<typeof realtimeServerFrame>;

/**
 * A topic of one of the panel's nodes, for what is about a whole server: `node:<node>/docker-events` or
 * `node:<node>/system-logs/proxy`. What is about a service or an Action keeps its name wherever it runs.
 */
export const nodeTopic = (node: string, topic: string): string => `node:${node}/${topic.replace(":", "/")}`;

const NODE_TOPIC = /^node:([^/]+)\/([^/]+)(?:\/(.+))?$/;

/** The node and its own topic, for a topic {@link nodeTopic} made. Null for any other. */
export function parseNodeTopic(topic: string): { node: string; topic: string } | null {
  const [, node, kind, rest] = NODE_TOPIC.exec(topic) ?? [];
  return node === undefined || kind === undefined
    ? null
    : { node, topic: rest === undefined ? kind : `${kind}:${rest}` };
}
