import { z } from "zod";
import { nodePort } from "./panel-nodes";

/** The UDP port a server is met on by the others, unless it is given another. */
export const DEFAULT_PRIVATE_PORT = 51820;

/** A server by the name of its node, or `main` for the panel's own. */
const server = z.string().min(1).max(32);

/** Why a server can't be on the private network, by what somebody can do about it. */
export const privateNetworkProblemCode = z.enum([
  /** Its kernel has no WireGuard. */
  "no_wireguard",
  /** Something else on it holds the UDP port. */
  "port_taken",
  /** One of the private ranges is in use on it. */
  "range_taken",
  /** The panel can't say which image it runs, and what carries the network runs from that one. */
  "no_image",
  /** Any other reason, in the program's own words. */
  "failed",
]);
export type PrivateNetworkProblemCode = z.infer<typeof privateNetworkProblemCode>;

export const privateNetworkProblem = z.object({
  code: privateNetworkProblemCode,
  /** What the program said. Never holds a secret. */
  detail: z.string().nullable(),
});
export type PrivateNetworkProblem = z.infer<typeof privateNetworkProblem>;

/**
 * Where one server stands. `off`: nothing asks it to be on the network. `starting`: it is getting there.
 * `up`: it is on it. `unknown`: it is out of the panel's reach, or on a version that has no such network.
 */
export const privateServerState = z.enum(["off", "starting", "up", "failed", "unknown"]);
export type PrivateServerState = z.infer<typeof privateServerState>;

export const privateServer = z.object({
  server,
  state: privateServerState,
  problem: privateNetworkProblem.nullable(),
  /** The UDP port to open on it, and the address the others look for it at. Null when that isn't known. */
  port: z.number().int(),
  address: z.string().nullable(),
});
export type PrivateServer = z.infer<typeof privateServer>;

/** Two servers that have something to say to each other. */
export const privateLink = z.object({
  servers: z.tuple([server, server]),
  /** Null when neither of the two can be asked. */
  connected: z.boolean().nullable(),
  /** The last time each made sure of the other. They do so every two minutes while they talk. */
  lastSeenAt: z.iso.datetime().nullable(),
});
export type PrivateLink = z.infer<typeof privateLink>;

/** GET /api/v1/private-network: every server, for administrators. */
export const privateNetworkState = z.object({
  servers: z.array(privateServer),
  links: z.array(privateLink),
});
export type PrivateNetworkState = z.infer<typeof privateNetworkState>;

/** PUT /api/v1/private-network/servers/{server} */
export const privateServerPath = z.object({ server });
export const privateServerRequest = z.object({ port: nodePort });
export type PrivateServerRequest = z.input<typeof privateServerRequest>;
export type PrivateServerFields = z.output<typeof privateServerRequest>;

/** Where a service answers from inside its project, on whichever of the project's servers one is. */
export const privateEndpoint = z.object({
  service: z.string(),
  /** The server it runs on. */
  server,
  host: z.string(),
  /** Any of these leads to it just as well. */
  otherHosts: z.array(z.string()),
  /** The port a database listens on, or the one an app's visitors are sent to. Null when nothing says. */
  port: z.number().int().nullable(),
  /** The servers whose services reach it at this moment, its own included. */
  reachableFrom: z.array(server),
});
export type PrivateEndpoint = z.infer<typeof privateEndpoint>;

/** GET /api/v1/projects/{project}/private-network */
export const projectNetworkState = z.object({
  /** Whether its services reach each other from one server to another. */
  enabled: z.boolean(),
  /** The servers it is on. With one only there is nothing to carry. */
  servers: z.array(privateServer),
  links: z.array(privateLink),
  endpoints: z.array(privateEndpoint),
});
export type ProjectNetworkState = z.infer<typeof projectNetworkState>;

/** PUT /api/v1/projects/{project}/private-network */
export const projectNetworkRequest = z.object({ enabled: z.boolean() });
export type ProjectNetworkRequest = z.infer<typeof projectNetworkRequest>;
