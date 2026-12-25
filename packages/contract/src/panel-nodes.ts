import { z } from "zod";
import { MAX_PROJECTS, projectName } from "./common";

/** What stands for the panel's own server wherever a node can be named. */
export const MAIN_NODE = "main";
const RESERVED_NODE_NAMES: ReadonlySet<string> = new Set([MAIN_NODE, "all", "local", "self"]);

/** The name of a server this panel manages. It goes in addresses, so it follows the rule of projects. */
export const nodeName = z
  .string()
  .min(1, "Required")
  .max(32, "Must be at most 32 characters")
  .regex(/^[a-z0-9-]*$/, "Use lowercase letters, digits and dashes")
  .regex(/^(?:[a-z0-9](?:.*[a-z0-9])?)?$/, "Must start and end with a letter or digit")
  .refine((name) => !RESERVED_NODE_NAMES.has(name), "This name is reserved");

/** Where something new goes: a node, or {@link MAIN_NODE}, which is also what leaving it out means. */
export const nodeChoice = z.string().min(1, "Required").max(32).optional();

/** A host name or an IP address, written the way `ssh` will be given it. */
export const nodeAddress = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, "Required")
  .max(253, "This is too long")
  .refine(
    (value) => /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(value) || z.ipv6().safeParse(value).success,
    "Enter an IP address or a host name",
  );

export const nodePort = z.coerce
  .number()
  .int()
  .min(1, "Between 1 and 65535")
  .max(65535, "Between 1 and 65535");

/** Where a server is, as people say it: a town, a data centre. Nothing is worked out from it. */
export const serverPlace = z.string().trim().max(48, "Must be at most 48 characters");
/** What people call the panel's own server. It names nothing in an address: that is {@link MAIN_NODE}. */
export const serverLabel = z.string().trim().max(32, "Must be at most 32 characters");

/** What one panel manages at most, its own server left out. */
export const MAX_NODES = 32;

/**
 * `waiting`: its command has not been run yet. `connecting`: the panel is opening the link.
 * `unreachable`: the link is down and the panel keeps trying. `blocked`: a person has to look first.
 */
export const nodeStatus = z.enum(["waiting", "connecting", "connected", "unreachable", "blocked"]);
export type NodeStatus = z.infer<typeof nodeStatus>;

export const nodeProblemCode = z.enum([
  /** Nobody ran the command in time: a new one is needed. */
  "command_expired",
  /** No answer at its address and port. */
  "no_answer",
  /** The server answers with another identity than the one it gave when it was added. */
  "identity_changed",
  /** It no longer accepts the panel's key. */
  "key_refused",
  /** The server answers and its Opsifier engine does not. */
  "engine_silent",
  /** The engine at the other end belongs to another node or another panel. */
  "wrong_engine",
  /** This panel's own SSH program could not start. */
  "ssh_failed",
]);
export type NodeProblemCode = z.infer<typeof nodeProblemCode>;

export const nodeProblem = z.object({
  code: nodeProblemCode,
  /** What the program said, for whoever has to fix it. Never holds a secret. */
  detail: z.string().nullable(),
});
export type NodeProblem = z.infer<typeof nodeProblem>;

/** What a node says about the server it runs on. */
export const nodeSystem = z.object({
  hostname: z.string(),
  os: z.string().nullable(),
  architecture: z.string().nullable(),
  cpus: z.number().nullable(),
  memoryBytes: z.number().nullable(),
  dockerVersion: z.string().nullable(),
  /** The address its sites are reached on. */
  serverIp: z.string().nullable(),
});
export type NodeSystem = z.infer<typeof nodeSystem>;

/**
 * A node follows its panel to each version. `pending`: its turn comes by itself. `running`: it is at it, and
 * out of reach for a moment. `failed`: it stayed on the version it had, or went back to it, until a person
 * tries again. `ahead`: the panel itself went back to an earlier version.
 */
export const nodeUpdate = z.object({
  state: z.enum(["pending", "running", "failed", "ahead"]),
  /** The version of the panel. */
  version: z.string(),
  /** The Action of the last attempt, for its log. */
  actionId: z.string().nullable(),
  /** Why the last attempt did not bring it there. */
  error: z.string().nullable(),
});
export type NodeUpdate = z.infer<typeof nodeUpdate>;

/**
 * How the visitors whose name leads to the panel's server get to a node. `direct`: to its port 443. `link`:
 * through the panel's own link to it, because that port doesn't answer the panel's server. `none`: they
 * don't.
 */
export const nodeVisitors = z.enum(["direct", "link", "none"]);
export type NodeVisitors = z.infer<typeof nodeVisitors>;

export const nodeHostKey = z.object({
  keyType: z.string(),
  /** As `ssh-keygen -lf` prints it. */
  fingerprint: z.string(),
});

/** Something a node runs that its panel can't show among its own services. */
export const strayService = z.object({
  projectName: z.string(),
  name: z.string(),
  /**
   * `no_project`: this panel has no project of that name. `not_brought`: it has one, which nobody brought to
   * this node. `name_taken`: another server has a service of that name. `same_service`: another service has the
   * same id, as on a server that was cloned. `project_full`: the project has as many services as it can.
   */
  reason: z.enum(["no_project", "not_brought", "name_taken", "same_service", "project_full"]),
});
export type StrayService = z.infer<typeof strayService>;

/** POST /api/v1/nodes/{node}/projects: takes in what the node runs in these projects. */
export const bringInRequest = z.object({
  projects: z.array(projectName).min(1, "Required").max(MAX_PROJECTS),
});
export type BringInRequest = z.infer<typeof bringInRequest>;

/**
 * What this panel holds that a server can be given a copy of, and whether this one was. Whoever controls a
 * server can read what it holds, so it has none of these until an administrator says so.
 */
export const nodeCredentials = z.object({
  /** The panel's GitHub account. Null when it has none. */
  github: z.object({ login: z.string(), given: z.boolean() }).nullable(),
  /** The panel's backup destinations. The local disk is not among them: each server has its own. */
  destinations: z.array(z.object({ id: z.string(), name: z.string(), given: z.boolean() })),
});
export type NodeCredentials = z.infer<typeof nodeCredentials>;

/** PUT /api/v1/nodes/{node}/credentials: everything the server holds from then on. What is left out is taken back. */
export const giveCredentialsRequest = z.object({
  github: z.boolean(),
  /** The ids of the destinations. */
  destinations: z.array(z.string().min(1).max(64)).max(256),
});
export type GiveCredentialsRequest = z.infer<typeof giveCredentialsRequest>;

/** One server the panel manages beside its own. What only an administrator reads is null for others. */
export const managedNode = z.object({
  id: z.string(),
  name: z.string(),
  /** Null until somebody says it. */
  place: z.string().nullable().default(null),
  /** Takes no new service. What it runs goes on. */
  closed: z.boolean().default(false),
  status: nodeStatus,
  /** Since when it has been in this state. */
  since: z.iso.datetime(),
  /** The last time it answered. */
  lastSeenAt: z.iso.datetime().nullable(),
  /** Its services, among those the caller may see. */
  services: z.number().int(),
  version: z.string().nullable(),
  /** False for a node on another version than the panel: its services can be read, started and stopped. */
  current: z.boolean(),
  details: z
    .object({
      problem: nodeProblem.nullable(),
      address: z.string().nullable(),
      port: z.number().int().nullable(),
      hostKeys: z.array(nodeHostKey),
      system: nodeSystem.nullable(),
      /** As last tried, about once a minute. Null before the first time. */
      visitors: nodeVisitors.nullable().default(null),
      /** Where it is on its way to the panel's version. Null when it runs that one. */
      update: nodeUpdate.nullable(),
      /** What it ran before it joined, or since another panel had it, and this one can't take in as it is. */
      strays: z.array(strayService),
      credentials: nodeCredentials,
      /** Until when the command that adds it works. Null once it was used. */
      commandExpiresAt: z.iso.datetime().nullable(),
      createdAt: z.iso.datetime(),
    })
    .nullable(),
});
export type ManagedNode = z.infer<typeof managedNode>;

/** The panel's own server, which is not a node and is chosen among them all the same. */
export const panelServer = z.object({
  /** Null until somebody names it. */
  label: z.string().nullable(),
  place: z.string().nullable(),
  /** Takes no new service. What it runs goes on. */
  closed: z.boolean(),
  /** Its services, among those the caller may see. */
  services: z.number().int(),
});
export type PanelServer = z.infer<typeof panelServer>;

/** GET /api/v1/nodes */
export const managedNodeList = z.object({
  main: panelServer.default({ label: null, place: null, closed: false, services: 0 }),
  nodes: z.array(managedNode),
});
export type ManagedNodeList = z.infer<typeof managedNodeList>;

/** POST /api/v1/nodes */
export const addNodeRequest = z.object({
  name: nodeName,
  /** Where the panel reaches the server. Left out, the one the server's own request comes from. */
  address: nodeAddress.optional(),
  /** Its SSH port, when it is not the one its own SSH server says, as behind a router. */
  port: nodePort.optional(),
  place: serverPlace.optional(),
});
export type AddNodeRequest = z.infer<typeof addNodeRequest>;

/** The one time the command is shown: the panel can't show it again, only make another. */
export const nodeCommand = z.object({
  node: managedNode,
  command: z.string(),
  expiresAt: z.iso.datetime(),
});
export type NodeCommand = z.infer<typeof nodeCommand>;

const changesSomething = (change: object): boolean =>
  Object.values(change).some((value) => value !== undefined);

/** PATCH /api/v1/nodes/{node}. An empty place takes away the one it had. */
export const updateNodeRequest = z
  .object({
    name: nodeName,
    address: nodeAddress,
    port: nodePort,
    place: serverPlace,
    closed: z.boolean(),
  })
  .partial()
  .refine(changesSomething, "Nothing to change");
export type UpdateNodeRequest = z.infer<typeof updateNodeRequest>;

/** PATCH /api/v1/nodes/main. An empty label or place takes away the one it had. */
export const updatePanelServerRequest = z
  .object({ label: serverLabel, place: serverPlace, closed: z.boolean() })
  .partial()
  .refine(changesSomething, "Nothing to change");
export type UpdatePanelServerRequest = z.infer<typeof updatePanelServerRequest>;

/** DELETE /api/v1/nodes/{node} */
export const removeNodeRequest = z.object({ confirm: z.string() });
export type RemoveNodeRequest = z.infer<typeof removeNodeRequest>;

export const removedNode = z.object({
  /** True when the node itself took the panel's key out. Otherwise that is left to do on the server. */
  keyRemoved: z.boolean(),
  /** What to run on the server to make it a panel of its own again. Null when none ever joined. */
  leaveCommand: z.string().nullable(),
});
export type RemovedNode = z.infer<typeof removedNode>;

export const nodePath = z.object({ node: nodeName });

/**
 * The exchange that adds a server. Each message is a body signed with the one-time secret of the
 * command, which is never sent itself: the exchange is as safe over plain HTTP as over HTTPS.
 */
export const nodeJoinStep = z.enum(["hello", "ready", "status"]);
export type NodeJoinStep = z.infer<typeof nodeJoinStep>;

export const signedJoinMessage = z.object({
  nonce: z.string().regex(/^[A-Za-z0-9_-]{22}$/, "Invalid nonce"),
  /** JSON, signed as it is written. */
  body: z.string().max(16 * 1024),
  signature: z.string().regex(/^[A-Za-z0-9_-]{43}$/, "Invalid signature"),
});
export type SignedJoinMessage = z.infer<typeof signedJoinMessage>;

export const nodeJoinPath = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{16,32}$/, "Invalid id") });
/** GET /api/v1/node-join/{id}: whether a command still works, before anything is installed. */
export const nodeJoinCheck = z.object({ node: z.string() });
export const nodeJoinStepPath = nodeJoinPath.extend({ step: nodeJoinStep });

/** What the server learns first: who it is to the panel, and the key the panel will come with. */
export const joinHelloAnswer = z.object({
  node: z.object({ id: z.string(), name: z.string() }),
  publicKey: z.string(),
  version: z.string(),
});
export type JoinHelloAnswer = z.infer<typeof joinHelloAnswer>;

/** What the server says of itself first. The command is its own from then on. */
export const joinHello = z.object({
  /** Lines of `ssh_host_*_key.pub`, without their comment. */
  hostKeys: z.array(z.string().max(4096)).min(1).max(8),
});
export type JoinHello = z.infer<typeof joinHello>;

/** What the server says once its engine runs. */
export const joinReady = joinHello.extend({
  port: z.number().int().min(1).max(65535),
  /** Its own addresses, tried after the one its request comes from. */
  addresses: z.array(z.string().max(64)).max(8),
});
export type JoinReady = z.infer<typeof joinReady>;

export const joinStatus = z.object({
  state: z.enum(["pending", "connected", "failed"]),
  problem: nodeProblem.nullable(),
});
export type JoinStatus = z.infer<typeof joinStatus>;
