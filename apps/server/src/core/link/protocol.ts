import {
  actionOrigin,
  actionStatus,
  activeAction,
  deliveryEnvironment,
  nodeSystem,
  pipelineService,
  privateNetworkProblemCode,
  projectName,
  projectPipeline,
  projectRole,
  quietHours,
  registryCleanupState,
  registryCopyProblem,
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
/** What a service is known by on whichever server runs it, for as long as it lives. */
const serviceId = z.uuid();
/** Whatever a project or a service can have been called. Which of them it takes in is up to the panel. */
const linkName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);

/** A WireGuard public key. */
const networkKey = z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/);

/** What a node says of the server it runs on. */
export const linkSystem = nodeSystem.extend({
  hostname: text(255),
  os: text(255).nullable(),
  architecture: text(64).nullable(),
  dockerVersion: text(64).nullable(),
  serverIp: text(64).nullable(),
});

/**
 * What a build of this panel made, which it tells a node along with the number of the build: images are the
 * panel's to build and to name, and the node has the service one of them is to run in.
 */
export const linkMade = z.object({
  image: z.string().max(100),
  build: z.number().int(),
  commit: z.string().max(64),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  /** Every name that leads to it, by the repository it has it in, those that are best kept first. */
  names: z.array(z.object({ repository: z.string().max(512), tag: z.string().max(128) })).min(1),
});
export type LinkMade = z.infer<typeof linkMade>;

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
  /** What the other servers know it by on the private network. Null for an engine that has none. */
  networkKey: networkKey.nullable().default(null),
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
  /** Whether its networks lead nowhere out of the server. Left out for one whose networks do. */
  closedNetwork: z.boolean().optional(),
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
  /**
   * The password the panel's server asks for, once names of this node lead straight to it: whoever gets in
   * there gets in here, and so does what is exempted there. Left out by a panel that has none to share.
   */
  gate: z
    .object({
      users: z.array(z.object({ id: z.string(), username: z.string(), passwordHash: z.string() })),
      allowlist: z.array(
        z.object({
          id: z.string(),
          project: z.string(),
          service: z.string(),
          /** Among those this panel knows. A node leaves out one it has never heard of. */
          kind: z.string(),
          value: z.string(),
          path: z.string().optional(),
        }),
      ),
    })
    .nullish(),
});
export type LinkRelay = z.infer<typeof linkRelay>;

/** An address of the private network, or of a container on it. */
const networkAddress = z.ipv4();
const udpPort = z.number().int().min(1).max(65535);
/** What a service can be called on a network: its own names, or those of one it is a copy of. */
export const hostLabel = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,126}$/);

/** The part one server has in the private network: who it meets there, and what for. */
export const linkNetwork = z.object({
  /** This server's own address there. */
  address: networkAddress,
  /** The UDP port the others look for it on. */
  port: udpPort,
  /** The servers it shares a project with. */
  peers: z.array(
    z.object({
      key: networkKey,
      address: networkAddress,
      /** Where it can be met. Null when nobody knows: it is the one that comes. */
      endpoint: z.object({ host: z.string().min(1).max(253), port: udpPort }).nullable(),
      /** The addresses of the services this server can call there. */
      services: z.array(networkAddress),
    }),
  ),
  /** Its own services that others can call. */
  exports: z.array(
    z.object({
      project: projectName,
      /** The name it answers to here. */
      host: hostLabel,
      address: networkAddress,
      /** The servers that can: those its project is on. */
      callers: z.array(networkAddress),
    }),
  ),
  /** Services of the others that its own can call, by the names they would have here. */
  standIns: z.array(
    z.object({
      id: serviceId,
      project: projectName,
      service: linkName,
      address: networkAddress,
      names: z.array(hostLabel).min(1),
    }),
  ),
});
export type LinkNetwork = z.infer<typeof linkNetwork>;

/** GET /api/v1/link/network: how it goes on the node's side. */
export const linkNetworkState = z.object({
  state: z.enum(["off", "starting", "up", "failed"]),
  problem: z.object({ code: privateNetworkProblemCode, detail: text(500).nullable() }).nullable(),
  /** How long ago each of the others was last made sure of. Nothing of one it never met. */
  seen: z.array(z.object({ address: networkAddress, secondsAgo: z.number().int().min(0) })).max(256),
});
export type LinkNetworkState = z.infer<typeof linkNetworkState>;

/** POST /api/v1/link/certificates: of these hosts, which does that server's proxy have no certificate for? */
export const linkCertificatesAsked = z.object({
  hosts: z.array(z.string().min(1).max(253)).max(1000),
  /** Has the proxy ask for them again: their names lead there since a moment ago. */
  ask: z.boolean(),
});
export const linkMissingCertificates = z.object({ hosts: z.array(z.string()) });

/** A certificate with its private key, both in PEM. The link is encrypted, and each end seals the key. */
const linkCertificate = z.object({ chain: z.string().max(65_536), key: z.string().max(16_384) });
export type LinkCertificate = z.infer<typeof linkCertificate>;

/** How many go in one message. */
export const MAX_HANDED_CERTIFICATES = 25;

const handedHosts = z.array(z.string().min(1).max(253)).max(MAX_HANDED_CERTIFICATES);

/**
 * POST /api/v1/link/certificates/take: certificates to serve for hosts that are about to lead to this
 * server. Answered with the hosts it has none for all the same, as {@link linkMissingCertificates}.
 */
export const linkCertificatesGiven = z.object({
  hosts: handedHosts,
  certificates: z.array(linkCertificate).max(MAX_HANDED_CERTIFICATES),
});
/** POST /api/v1/link/certificates/give: those it has for hosts that are about to lead somewhere else. */
export const linkCertificatesWanted = z.object({ hosts: handedHosts });
export const linkCertificates = linkCertificatesGiven.pick({ certificates: true });

/**
 * A registry of another server of the panel: where it answers, and what it opens to the projects this node
 * holds a part of. The password their services take their images with comes with that and not without.
 */
const linkRegistry = z.object({
  id: serviceId,
  project: linkName,
  service: linkName,
  /** Its main one first. */
  addresses: z.array(z.object({ host: z.string().min(1).max(253), https: z.boolean() })),
  shares: z.array(
    z.object({ project: linkName.nullable(), images: z.array(text(255)), since: z.iso.datetime() }),
  ),
  /** In the clear, as the variables of a project are. */
  password: z.string().nullable(),
});
export type LinkRegistry = z.infer<typeof linkRegistry>;

/**
 * What is decided of delivery pipelines for the projects a node has a part in. It holds them to it by itself:
 * when it is asked for something, and again when the turn of what waited comes.
 */
export const linkPipeline = z.object({
  on: z.boolean(),
  /** Whether the panel has something in production, on whichever server, or lets pipelines act. */
  inUse: z.boolean().default(false),
  quietHours: quietHours.nullable(),
  projects: z.array(
    z.object({
      name: linkName,
      on: z.boolean(),
      /** The panel stopped it by itself. A way back that was asked for before goes on. */
      stopped: z.boolean(),
      /** Where the project answers in production, a wildcard as `*.host`. */
      productionHosts: z.array(text(255)),
      /** Whether one of its services is in production, on this server or another. */
      hasProduction: z.boolean().default(false),
    }),
  ),
  /**
   * What the services of these projects are for, wherever they run, and the project it was said in: one can come here
   * at any time.
   */
  environments: z.array(z.object({ id: serviceId, project: linkName, environment: deliveryEnvironment })),
});
export type LinkPipeline = z.infer<typeof linkPipeline>;

/**
 * GET /api/v1/projects/{project}/pipeline, as a node answers it. `runs` is where a service gets its image, whichever
 * version of it: only the panel knows which of the project's images goes there.
 */
export const linkProjectPipeline = projectPipeline.extend({
  services: z.array(
    pipelineService.extend({
      image: z.null().default(null),
      runs: z.string().max(512).nullable().default(null),
    }),
  ),
});
export type LinkProjectPipeline = z.infer<typeof linkProjectPipeline>;

/** GET /api/v1/link/pipeline/outcomes/{id}: what became of a checked deployment. Null for one it doesn't know. */
export const linkCheckedOutcome = z.object({ status: text(32).nullable() });

/** GET /api/v1/link/gate: whether this server asks the visitors that come straight to it for a password. */
export const linkGate = z.object({ protected: z.boolean() });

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
  /**
   * What is on its way from one server to another, a project by its name or a service as
   * `project/service`: nothing starts in it by itself meanwhile.
   */
  held: z.array(text(128)).default([]),
  /** Apps that nobody gets into for now, as `project/service`, whether or not they run. */
  closed: z.array(text(128)).default([]),
  /**
   * Projects with a date to go, which a server over its limits starts nothing in. The date is not said: a
   * node cut off from its panel would go by one that has changed since.
   */
  ephemeral: z.array(text(128)).default([]),
  /** Null for a server that shares no project whose services call each other. */
  network: linkNetwork.nullable().default(null),
  registries: z.array(linkRegistry).default([]),
  /** Null from a panel that knows nothing of them: none may do anything then. */
  pipeline: linkPipeline.nullable().default(null),
});
export type LinkState = z.infer<typeof linkState>;

/** How many users of its own an address can have, which is more than a node has room to say. */
const MAX_LINK_USERS = 1000;
/** How many exceptions to asking for them. */
const MAX_LINK_EXCEPTIONS = 32;

const linkException = z.object({
  kind: z.enum(["path", "method"]),
  value: z.string().max(256),
  path: z.string().max(256).optional(),
});

/**
 * The basic auth a service has of its own on an address. A browser sends one password, so the server its
 * visitors come through has to know whom the service lets in. What can't be read here isn't let through
 * there: that server asks as if it hadn't been told.
 */
const linkBasicAuth = z.object({
  /** `name:hash`, never a password. */
  users: z.array(text(256)).transform((users) => users.slice(0, MAX_LINK_USERS)),
  spared: z.boolean().optional(),
  exceptions: z
    .array(z.unknown())
    .transform((items) =>
      items.slice(0, MAX_LINK_EXCEPTIONS).flatMap((item) => {
        const parsed = linkException.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      }),
    )
    .optional(),
});

/** An address a service answers on. */
const linkRoute = z.object({
  host: text(253),
  path: text(255),
  wildcard: z.boolean(),
  https: z.boolean(),
  /** The hostname its visitors are sent on to. An engine from before 0.42 never says so. */
  redirectTo: text(253).nullish(),
  /** An engine from before 0.49.2 never says so. */
  basicAuth: linkBasicAuth.nullish().catch(null),
});

/** How many addresses of one service a panel takes in. */
const MAX_LINK_ROUTES = 200;
/** How many names of services it was copied from. */
const MAX_FORMER_NAMES = 40;

/** One service of a node, as its panel lists it. */
export const linkService = z.object({
  id: serviceId,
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
  /**
   * What it answers to among its project, beside the names every service has. Null for one that no name
   * leads to, such as a Compose stack, and for an engine that doesn't say.
   */
  endpoint: z
    .object({
      formerNames: z.array(hostLabel).transform((names) => names.slice(0, MAX_FORMER_NAMES)),
      port: udpPort.nullable(),
    })
    .nullable()
    .default(null),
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
    .array(
      z.object({
        path: text(255),
        usedBytes: z.number(),
        totalBytes: z.number(),
        /** The registry that has this disk to itself, and what becomes of its old versions. */
        registry: z
          .object({ projectName: linkName, name: linkName, cleanup: registryCleanupState })
          .optional(),
        /**
         * What the daily Docker cleanup would give back on it. Only on one that fills up, while that cleanup is
         * off, and once it was counted.
         */
        cleanupBytes: z.number().min(0).optional(),
      }),
    )
    .transform((disks) => disks.slice(0, MAX_LINK_DISKS)),
  /** Scheduled backups that should have run long ago, and that something stands in the way of. */
  lateBackups: z
    .array(z.object({ projectName: linkName, name: linkName, due: z.iso.datetime() }))
    .transform((backups) => backups.slice(0, MAX_LINK_LATE_BACKUPS)),
  /** When the backup of the whole server should have started, long ago, if it has not. */
  lateServerBackup: z.iso.datetime().nullable(),
  /**
   * The registries that no longer clean up after themselves. `skipped`: for so many days in a row, nothing
   * could be told of what is used. `unusual`: so many versions were to go, far more than on other nights.
   */
  stalledCleanups: z
    .array(
      z.object({
        projectName: linkName,
        name: linkName,
        reason: z.enum(["skipped", "unusual"]),
        count: z.number().int().min(0),
      }),
    )
    .transform((cleanups) => cleanups.slice(0, MAX_LINK_LATE_BACKUPS))
    .default([]),
  /**
   * Every registry of this server that copies another, those that are well included: one that no longer is on
   * the list is gone, and not well again. `late`: for over a day, it lacks something. `full`: its disk has no
   * room for what it lacks. `unusual`: so many versions were to leave it, far more than on other days.
   */
  registryCopies: z
    .array(
      z.object({
        projectName: linkName,
        name: linkName,
        trouble: z.enum(["late", "full", "unusual"]).nullable(),
        problem: registryCopyProblem.nullable(),
        count: z.number().int().min(0),
        /** The last time it had everything. Null for one that never did. */
        currentAt: z.iso.datetime().nullable(),
      }),
    )
    .transform((copies) => copies.slice(0, MAX_LINK_LATE_BACKUPS))
    .default([]),
});
export type LinkHealth = z.infer<typeof linkHealth>;

/** A name as servers tell it to each other: one that has it too knows it again, and any other learns nothing. */
const fingerprint = z.string().regex(/^[\w-]{22}$/);

/** An image that services need to find in a registry. */
export const linkImageUse = z.object({
  image: fingerprint,
  /** Which of its versions, each by its tag or its digest. Null for any of them. */
  versions: z.array(fingerprint).nullable(),
});
export type LinkImageUse = z.infer<typeof linkImageUse>;

/** What is left out would pass for something nobody needs. So a list that is too long is no answer at all. */
const imageUses = z.array(linkImageUse).max(50_000);
export const MAX_IMAGE_USES_BYTES = 32 * 1024 * 1024;

/** GET /api/v1/link/image-uses: what the services of the node need, whichever registry it is in. */
export const linkImageUses = z.object({ uses: imageUses });

/** POST /api/v1/link/image-uses: what those of all the other servers do, for the registries of the node. */
export const linkOtherUses = z.object({
  uses: imageUses,
  /** The servers that did not say. */
  silent: z.array(text(64)),
  /** Whether the registries of the node are to clean up now, those that have not today. */
  clean: z.boolean(),
  /** How long ago they were asked. */
  agoMs: z.number().int().min(0).default(0),
});
export type LinkOtherUses = z.infer<typeof linkOtherUses>;

/** GET /api/v1/link/registry-cleanup: whether a registry of the node has yet to clean up today. */
export const linkCleanup = z.object({ due: z.boolean() });

/**
 * POST /api/v1/link/expire: one step in removing what the node holds of a project whose date has come.
 * The panel asks again until there is nothing left.
 */
export const expiryRemoval = z.object({
  project: projectName,
  /** When the project was made. What an earlier one of the same name left is not this one's. */
  since: z.number().int(),
  deleteVolumes: z.boolean(),
  /**
   * Of one that the panel made for a while: what a program does there is stopped rather than waited for, and what was
   * printed goes too. A panel from before there were any doesn't say.
   */
  passing: z.boolean().default(false),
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
