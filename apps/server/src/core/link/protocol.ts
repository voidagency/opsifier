import {
  actionOrigin,
  actionStatus,
  activeAction,
  nodeSystem,
  projectName,
  projectRole,
  serviceSummary,
} from "@opsifier/contract";
import { z } from "zod";

/**
 * What a panel and the engines of its nodes say to each other. The two can be a version apart, since a
 * panel updates itself before its nodes: a field added here is optional or has a default, and one that
 * goes stays readable for as long as an older engine may send it.
 */
export const LINK_PREFIX = "/api/v1/link";

/**
 * What a node says is kept by the panel, shown to people and sent on to them, so all of it has a size.
 * A text that is too long is cut: what was said with it still counts.
 */
const text = (max: number) => z.string().transform((value) => value.slice(0, max));
const linkId = z.string().regex(/^[\w-]{1,64}$/);
/** Whatever a project or a service can have been called. Which of them it takes in is up to the panel. */
const linkName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);

/** What a node says of the server it runs on. */
export const linkSystem = nodeSystem.extend({
  hostname: text(255),
  os: text(255).nullable(),
  architecture: text(64).nullable(),
  dockerVersion: text(64).nullable(),
  serverIp: text(64).nullable(),
});

/** GET /api/v1/link/info */
export const linkInfo = z.object({
  /** The node this engine was set up as. */
  node: z.string(),
  version: text(64),
  system: linkSystem,
  /** The state it holds, as the panel named it. Null until it was given one. */
  state: z.string().nullable(),
  /** Its newest Action. A panel that meets this server for the first time copies its activity from here. */
  seq: z.number().int(),
  /** What its proxy shows the panel's own, which asks for it before it passes a visitor on. */
  relayCertificate: z.string().max(10_000).nullable().default(null),
});
export type LinkInfo = z.infer<typeof linkInfo>;

/**
 * POST /api/v1/link/address: the IP the panel reached this server at, once, when it joined. Answered with
 * the server as it describes itself from then on.
 */
export const reachedAt = z.object({ ip: z.union([z.ipv4(), z.ipv6()]) });
export type ReachedAt = z.infer<typeof reachedAt>;

const linkUser = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  role: z.enum(["admin", "member"]),
  isOwner: z.boolean(),
  hostAdmin: z.boolean(),
  allProjectsRole: projectRole.nullable(),
  deactivatedAt: z.number().nullable(),
  /** When what this account had issued was last taken back: a later one than before says to do it here. */
  issuedRevokedAt: z.number().nullable(),
  createdAt: z.number(),
});
export type LinkUser = z.infer<typeof linkUser>;

const linkProject = z.object({
  name: z.string(),
  createdAt: z.number(),
  /** Its shared variables, in the clear: the link is encrypted, and the node seals them with its own key. */
  env: z.string(),
  members: z.array(z.object({ user: z.string(), role: projectRole })),
  /** Services of this project that live elsewhere: their names are taken here too. */
  taken: z.array(z.string()),
});
export type LinkProject = z.infer<typeof linkProject>;

const linkKnownHost = z.object({
  id: z.string(),
  host: z.string(),
  port: z.number(),
  keyType: z.string(),
  publicKey: z.string(),
  fingerprint: z.string(),
  addedBy: z.string().nullable(),
  createdAt: z.number(),
});

const linkProvider = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  config: z.unknown(),
  /** Its credentials as JSON, in the clear for the same reason as above. */
  secrets: z.string().nullable(),
  connected: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

/**
 * Visitors of sites whose names lead to the panel's server, though the site is on this node: the panel's
 * proxy passes them on to this one.
 */
export const linkRelay = z.object({
  /** What the panel's proxy shows. Nobody else is let in that way. */
  certificate: z.string(),
  /** Whether the panel's server has asked them for its password: this one doesn't ask again. */
  gated: z.boolean(),
  hosts: z.array(
    z.object({
      host: z.string(),
      wildcard: z.boolean(),
      /** The name leads to this node as well, which then needs a certificate of its own for it. */
      direct: z.boolean(),
    }),
  ),
});
export type LinkRelay = z.infer<typeof linkRelay>;

/** PUT /api/v1/link/state: everything the panel decides and an engine has to know, whole every time. */
export const linkState = z.object({
  /** Names this state. The engine gives it back, so that a panel does not send what is already there. */
  id: z.string(),
  users: z.array(linkUser),
  projects: z.array(linkProject),
  github: z.object({ token: z.string(), login: z.string(), method: z.enum(["token", "oauth"]) }).nullable(),
  knownHosts: z.array(linkKnownHost),
  storageProviders: z.array(linkProvider),
  letsEncryptEmail: z.string().nullable(),
  relay: linkRelay.nullable().default(null),
  /** Projects on their way from one server to another: nothing starts in them by itself meanwhile. */
  held: z.array(projectName).default([]),
});
export type LinkState = z.infer<typeof linkState>;

/** An address a service answers on. */
const linkRoute = z.object({
  host: text(253),
  path: text(255),
  wildcard: z.boolean(),
  https: z.boolean(),
});

/** How many addresses of one service a panel takes in. */
const MAX_LINK_ROUTES = 200;

/** One service of a node, as its panel lists it. */
export const linkService = z.object({
  id: linkId,
  summary: serviceSummary.extend({
    projectName: linkName,
    name: linkName,
    type: text(64),
    activeAction: activeAction.extend({ id: linkId, type: text(64) }).nullable(),
    node: text(64).nullable().optional(),
  }),
  deployTokenHash: linkId.nullable(),
  webhookId: linkId.nullable(),
  /** Whether what runs in it has the run of the node: deciding that takes an administrator. */
  reachesServer: z.boolean(),
  routes: z
    .array(linkRoute)
    .transform((routes) => routes.slice(0, MAX_LINK_ROUTES))
    .default([]),
});
export type LinkService = z.infer<typeof linkService>;

/** The services one node can have. A longer list, or one that can't be read, leaves the last one in place. */
export const MAX_LINK_SERVICES = 1000;

/** GET /api/v1/link/services */
export const linkServices = z.object({ services: z.array(linkService).max(MAX_LINK_SERVICES) });

/** How many of each a panel takes in from one node. */
const MAX_LINK_CERTIFICATES = 200;
const MAX_LINK_DISKS = 8;
const MAX_LINK_LATE_BACKUPS = 200;
const replicas = z.number().int().min(0);

/**
 * GET /api/v1/link/health: what needs somebody on the node at this moment, by its own reading. Whether it
 * has lasted long enough to tell anyone is up to the panel, which has the channels.
 */
export const linkHealth = z.object({
  /**
   * The services that aren't simply running. `down`: fewer containers than asked for. `restarting`: up at
   * this moment, and it keeps stopping. `busy`: an Action has it in hand. `off`: nobody asks it to run.
   * Null when Docker did not answer.
   */
  services: z
    .array(
      z.object({
        projectName: linkName,
        name: linkName,
        state: z.enum(["down", "restarting", "busy", "off"]),
        running: replicas,
        desired: replicas,
        /** What Docker says of a container that does not run. */
        said: text(300).nullable(),
        /** How long ago one last stopped, in milliseconds. Only when it keeps stopping, and that is known. */
        stoppedAgoMs: z.number().int().min(0).optional(),
      }),
    )
    .max(MAX_LINK_SERVICES)
    .nullable(),
  /** Whether the proxy runs: none of its sites answers without. Null when Docker did not answer. */
  proxy: z.boolean().nullable(),
  /** Those its sites use and nothing better covers, when they are close to their end. */
  certificates: z
    .array(z.object({ id: linkId, domain: text(255), notAfter: z.iso.datetime(), imported: z.boolean() }))
    .transform((certificates) => certificates.slice(0, MAX_LINK_CERTIFICATES)),
  disks: z
    .array(z.object({ path: text(255), usedBytes: z.number(), totalBytes: z.number() }))
    .transform((disks) => disks.slice(0, MAX_LINK_DISKS)),
  /** Scheduled backups that should have run long ago, and that something stands in the way of. */
  lateBackups: z
    .array(z.object({ projectName: linkName, name: linkName, due: z.iso.datetime() }))
    .transform((backups) => backups.slice(0, MAX_LINK_LATE_BACKUPS)),
  /** When the backup of the whole server should have started, long ago, if it has not. */
  lateServerBackup: z.iso.datetime().nullable(),
});
export type LinkHealth = z.infer<typeof linkHealth>;

/**
 * POST /api/v1/link/expire: one step in removing what the node holds of a project whose date has come.
 * The panel asks again until there is nothing left.
 */
export const expiryRemoval = z.object({
  project: projectName,
  /** When the project was made. What an earlier one of the same name left is not this one's. */
  since: z.number().int(),
  deleteVolumes: z.boolean(),
});
export type ExpiryRemoval = z.infer<typeof expiryRemoval>;

/** What stands in the way, and whether anything is left. */
export const expiryStep = z.object({
  problems: z.array(text(300)).transform((problems) => problems.slice(0, 20)),
  empty: z.boolean(),
});
export type ExpiryStep = z.infer<typeof expiryStep>;

/** POST /api/v1/link/update: the version the panel runs, for the node to run it too. */
export const engineRelease = z.object({
  version: z.string().min(1),
  image: z.string().min(1).max(512),
  /** Whoever asked for it. Null when the panel does so by itself. */
  by: z.string().nullable(),
});

/** The Action the node does it in, and where that is in its activity. */
export const engineUpdate = z.object({ id: linkId, seq: z.number().int() });

/**
 * An Action as it stands on the node, for the panel's own list. Its log stays where it was written, and so
 * does what a deployment put in place: whoever looks at either asks the node.
 */
export const linkAction = z.object({
  seq: z.number().int(),
  id: linkId,
  type: text(64),
  title: text(500),
  status: actionStatus,
  projectName: linkName.nullable(),
  serviceName: linkName.nullable(),
  actorEmail: text(320).nullable(),
  origin: actionOrigin.nullable(),
  originDetail: text(500).nullable(),
  hasLog: z.boolean(),
  logTruncated: z.boolean(),
  phase: text(64).nullable(),
  error: text(2000).nullable(),
  createdAt: z.number().int(),
  startedAt: z.number().int().nullable(),
  finishedAt: z.number().int().nullable(),
});
export type LinkAction = z.infer<typeof linkAction>;

/** How many Actions a panel follows on one node at once. Of any other it hears once it has ended. */
export const MAX_OPEN_ACTIONS = 200;

/**
 * GET /api/v1/link/events: one JSON document per line, for as long as the panel listens. `after` is the
 * newest Action it has.
 */
export const linkEvent = z.discriminatedUnion("t", [
  z.object({ t: z.literal("action"), action: linkAction }),
  /** Sent every few seconds, so that a dead link is noticed. `seq` is the newest Action there is. */
  z.object({ t: z.literal("beat"), seq: z.number().int() }),
]);
export type LinkEvent = z.infer<typeof linkEvent>;

export const EVENTS_BEAT_MS = 10_000;

/** The newest Action the engine had when it answered: the panel waits to have it before passing it on. */
export const SEQ_HEADER = "x-opsifier-seq";
