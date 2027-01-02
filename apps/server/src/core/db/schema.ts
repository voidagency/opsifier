import type {
  ApprovalCall,
  ApprovalStatus,
  AskedLoad,
  BranchAudit,
  BranchException,
  BranchSpec,
  CheckedDeployRecord,
  CheckedDeploySettings,
  CheckedDeployStatus,
  CheckReport,
  DependencyReport,
  DependencyUpdate,
  DeploymentRecord,
  DnsZone,
  EarlierRefusal,
  EventSubscription,
  FileComparison,
  FileCopy,
  FileSourceSettings,
  ImageBuilderPlatform,
  ImageBuildName,
  ImagePlatform,
  ImageProblem,
  ImageRefKind,
  ImageScanSummary,
  ImageSource,
  InventoryPackage,
  LoadCheck,
  LoadFindings,
  MaintenanceEvent,
  NodeProblem,
  NodeSystem,
  OutsideDelivery,
  OutsideExpectation,
  OutsideHandover,
  OutsideLogCount,
  OutsideProgram,
  OutsideReading,
  PackageFinding,
  PanelProfile,
  PipelineStop,
  ProjectGrant,
  PublicationGrant,
  PullRecord,
  ReadyCheck,
  ScenarioRun,
  SeriesFinding,
  SeriesRecipe,
  ServiceSummary,
  SiteTestSettings,
  StudioModel,
  StudioRemarkElement,
  StudioRemarkPoint,
  StudioRemarkViewport,
  TestCounts,
  TestFindings,
  TestKind,
  TestRun,
  ValidatedManifest,
  VulnerabilityCounts,
  VulnerabilityFinding,
  VulnerabilitySeverity,
  WatchSurveyTarget,
} from "@opsifier/contract";
import {
  dnsAccountKinds,
  GITHUB_HOST,
  seriesDoings,
  seriesRowStates,
  seriesStates,
} from "@opsifier/contract";
import { sql } from "drizzle-orm";
import {
  blob,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { ActionSource } from "../actions/source";

const millis = (name: string) => integer(name, { mode: "timestamp_ms" });

/** Why a service's runtime can't be vouched for, and the deployment that left it so. */
export interface RuntimeUncertainty {
  reason: "interrupted" | "restore_failed";
  actionId: string;
}

/** The image the last successful deployment put in place, exactly. */
export interface DeployedImage {
  /** The name it was asked for under, as saved or as built. */
  image: string;
  imageId: string;
  /** `repository@sha256:...` for what came from a registry. */
  digest: string | null;
  commit: string | null;
  /** The version kept of it. Null for what has no versions, such as a database. */
  release: number | null;
  /** The processor it is made for when that isn't the server's own, so that it runs through an emulator. */
  madeFor?: string | null;
  /** Stands for the name and the password a registry gave an image of this service to last, when they were typed. */
  acceptedAs?: string;
  /** Of a mailbox only. */
  answeredMail?: AnsweredMail;
}

/** Since when a mailbox answers to each of its names, those that took its place without a gap counted as one. */
export interface AnsweredMail {
  /** Docker's task this is said of. Another one that runs in its place may have left a gap. */
  task: string;
  since: Record<string, string>;
}

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    /** What the person is called. Only the owner is asked for one, when claiming the panel. */
    name: text("name").notNull().default(""),
    passwordHash: text("password_hash").notNull(),
    role: text("role", { enum: ["admin", "member"] }).notNull(),
    /** Sealed. Non-null means two-factor authentication is on. */
    totpSecret: text("totp_secret"),
    /** Sealed. Set while a setup dialog is open, and separate so it cannot affect the active secret. */
    totpPendingSecret: text("totp_pending_secret"),
    /** The last time step accepted, so a code cannot be used twice. */
    totpLastStep: integer("totp_last_step"),
    /** The account that claimed the panel: it can never be deleted or demoted. */
    isOwner: integer("is_owner", { mode: "boolean" }).notNull().default(false),
    /** May open a shell on the server, list its disk and reboot it. The owner always may. */
    hostAdmin: integer("host_admin", { mode: "boolean" }).notNull().default(false),
    /**
     * A member's role in every project, those created later included. Each project gets the stronger
     * of this and its own row in `project_members`. Null for none, and always for an administrator.
     */
    allProjectsRole: text("all_projects_role", { enum: ["viewer", "operator", "maintainer"] }),
    /** Set while the account may not sign in. Its rights are kept, ready for when it comes back. */
    deactivatedAt: millis("deactivated_at"),
    /** When the triggers it had issued were last taken back, for the nodes to do the same with theirs. */
    issuedRevokedAt: millis("issued_revoked_at"),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("users_email_unique").on(table.email),
    uniqueIndex("users_one_owner").on(table.isOwner).where(sql`${table.isOwner} = 1`),
    check("users_role_check", sql`${table.role} IN ('admin', 'member')`),
  ],
);

export const recoveryCodes = sqliteTable(
  "recovery_codes",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** SHA-256 of the code. A code is used up by deleting its row, so of two requests one wins. */
    codeHash: text("code_hash").notNull(),
    createdAt: millis("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.codeHash] })],
);

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    tokenHash: text("token_hash").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** True when the user asked to be remembered: the cookie then outlives the browser. */
    persistent: integer("persistent", { mode: "boolean" }).notNull(),
    ip: text("ip"),
    userAgent: text("user_agent"),
    /**
     * For a session opened over plain HTTP: the hash of a second secret the browser keeps for the
     * panel's own address, port included, and sends with every request. The cookie alone, which a
     * browser also sends to the server's other ports, does not open the session.
     */
    bindingHash: text("binding_hash"),
    /** Where it was opened: a browser, the command line, or the Opsifier app on a phone. */
    kind: text("kind", { enum: ["browser", "command-line", "mobile"] })
      .notNull()
      .default("browser"),
    /** What the command line or the app said about itself. Null for a browser. */
    client: text("client"),
    createdAt: millis("created_at").notNull(),
    /** Kept to the minute, for the list of where the account is signed in. */
    lastUsedAt: millis("last_used_at"),
    expiresAt: millis("expires_at").notNull(),
  },
  (table) => [
    index("sessions_user_id_idx").on(table.userId),
    index("sessions_expires_at_idx").on(table.expiresAt),
  ],
);

export const apiTokens = sqliteTable(
  "api_tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    /** The first characters of the token, shown so people can tell tokens apart. */
    tokenPrefix: text("token_prefix").notNull(),
    /** `read` keys can only use safe methods, however much their owner may do. */
    level: text("level", { enum: ["read", "write"] })
      .notNull()
      .default("write"),
    /** The only projects the key reaches. Null means every project its owner reaches. */
    projects: text("projects", { mode: "json" }).$type<string[] | null>(),
    /**
     * Held by a delivery pipeline, which makes the few calls it needs and no other. Its `level` is `read`, so
     * that a version that knows nothing of pipelines lets it change nothing.
     */
    pipeline: integer("pipeline", { mode: "boolean" }).notNull().default(false),
    /**
     * What a program may have copied into a sandbox, when that is all its key is for. Its `level` is `read` and its
     * `projects` are none, so that a version that knows nothing of sandboxes gives it nothing.
     */
    sandboxModels: text("sandbox_models", { mode: "json" }).$type<string[] | null>(),
    createdAt: millis("created_at").notNull(),
    lastUsedAt: millis("last_used_at"),
    expiresAt: millis("expires_at"),
  },
  (table) => [index("api_tokens_user_id_idx").on(table.userId)],
);

/**
 * What programs asked a person for, with the calls to make once somebody approves and what came of them.
 * The key is kept by its id and its name: a request ends with it, and still says who made it.
 */
export const approvals = sqliteTable(
  "approvals",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Null when it was asked from a session. */
    tokenId: text("token_id"),
    tokenName: text("token_name"),
    /** Where it was asked from. */
    address: text("address"),
    reason: text("reason").notNull(),
    calls: text("calls", { mode: "json" }).$type<ApprovalCall[]>().notNull(),
    /** One past its date is still `waiting` here: it is read as expired. */
    status: text("status").$type<ApprovalStatus>().notNull(),
    askedAt: millis("asked_at").notNull(),
    expiresAt: millis("expires_at").notNull(),
    /** The e-mail of whoever approved, refused or withdrew it. */
    answeredBy: text("answered_by"),
    answeredAt: millis("answered_at"),
    comment: text("comment"),
    /** The last time this account asked for the same and was refused. */
    refusedBefore: text("refused_before", { mode: "json" }).$type<EarlierRefusal>(),
  },
  (table) => [index("approvals_status_idx").on(table.status, table.askedAt)],
);

/** Who may do what inside a project. Administrators reach everything without a row here. */
export const projectMembers = sqliteTable(
  "project_members",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectName: text("project_name")
      .notNull()
      .references(() => projects.name, { onDelete: "cascade" }),
    role: text("role", { enum: ["viewer", "operator", "maintainer"] }).notNull(),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.projectName] }),
    index("project_members_project_idx").on(table.projectName),
    check("project_members_role_check", sql`${table.role} IN ('viewer', 'operator', 'maintainer')`),
  ],
);

/**
 * An account someone was asked to create, with a link that works once. Only the link's hash is kept,
 * and the invitation goes with the administrator who sent it.
 */
export const invitations = sqliteTable(
  "invitations",
  {
    id: text("id").primaryKey(),
    /** Trimmed and in lower case, as it will sign in. One invitation per address. */
    email: text("email").notNull(),
    role: text("role", { enum: ["admin", "member"] }).notNull(),
    /** What a member will reach, checked again against the projects that exist when it is accepted. */
    projects: text("projects", { mode: "json" }).$type<ProjectGrant[]>().notNull(),
    /** The role a member will hold in every project, those created later included. */
    allProjectsRole: text("all_projects_role", { enum: ["viewer", "operator", "maintainer"] }),
    /** SHA-256 of the current link's token. Sending the invitation again replaces it. */
    tokenHash: text("token_hash").notNull().unique(),
    invitedBy: text("invited_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** How the current link reaches the person: handed to an administrator, or e-mailed. */
    delivery: text("delivery", { enum: ["link", "sending", "sent", "failed"] }).notNull(),
    /** The SMTP channel of the latest e-mail, by name, so the record survives the channel. */
    channelName: text("channel_name"),
    sentAt: millis("sent_at"),
    /** Why the latest e-mail was not sent, with any secret removed. */
    deliveryError: text("delivery_error"),
    createdAt: millis("created_at").notNull(),
    expiresAt: millis("expires_at").notNull(),
  },
  (table) => [
    uniqueIndex("invitations_email_unique").on(table.email),
    index("invitations_invited_by_idx").on(table.invitedBy),
    check("invitations_role_check", sql`${table.role} IN ('admin', 'member')`),
    check("invitations_delivery_check", sql`${table.delivery} IN ('link', 'sending', 'sent', 'failed')`),
  ],
);

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value", { mode: "json" }).$type<unknown>().notNull(),
  updatedAt: millis("updated_at").notNull(),
});

export const projects = sqliteTable("projects", {
  name: text("name").primaryKey(),
  /** Dotenv text every service of the project receives, sealed. Empty when there is none. */
  sealedEnv: text("env").notNull().default(""),
  /** Values these variables used to have, sealed, so that output can go on hiding them. */
  sealedRetired: text("sealed_retired"),
  /** When the project and everything in it is removed. Null on a project that stays. */
  expiresAt: millis("expires_at"),
  /** Whether that removal takes the volumes its services kept, too. */
  expiryDeletesVolumes: integer("expiry_deletes_volumes", { mode: "boolean" }).notNull().default(false),
  /** When the notification channels were told the date is near. Cleared whenever the date changes. */
  expiryWarnedAt: millis("expiry_warned_at"),
  /** When the removal started, so that it is announced once. Cleared whenever the date changes. */
  expiryStartedAt: millis("expiry_started_at"),
  /** What last held the removal up, until it goes on. */
  expiryBlocked: text("expiry_blocked"),
  /** Whether its services reach each other by their names from one server to another. */
  privateNetwork: integer("private_network", { mode: "boolean" }).notNull().default(false),
  /** Whether its networks lead nowhere out of the server. Decided when it is made, and never changed. */
  closedNetwork: integer("closed_network", { mode: "boolean" }).notNull().default(false),
  /** Which of the `sandboxes` it is. Null for any other project, one made later under the same name included. */
  sandbox: text("sandbox"),
  createdAt: millis("created_at").notNull(),
  updatedAt: millis("updated_at").notNull(),
});

export const services = sqliteTable(
  "services",
  {
    /** Stays the same for the life of the service, whatever it is renamed to or moved into. */
    id: text("id"),
    projectName: text("project_name")
      .notNull()
      .references(() => projects.name, { onDelete: "cascade" }),
    name: text("name").notNull(),
    type: text("type").notNull(),
    /** Type-specific configuration. Validated with Zod by the feature that owns the type. */
    spec: text("spec", { mode: "json" }).$type<unknown>().notNull(),
    /** Sealed: what the last successful deployment put in place. Null until there has been one. */
    applied: text("applied"),
    /** Whether the last deployment found the service answering, or somebody who looked since. Null when it could not tell. */
    answering: integer("answering", { mode: "boolean" }),
    /** Set while nobody can say for certain what is running. Only a successful deployment clears it. */
    runtimeUncertain: text("runtime_uncertain", { mode: "json" }).$type<RuntimeUncertainty | null>(),
    /** The image the last successful deployment ran. Gone with what ran it, as after a rename. */
    deployed: text("deployed", { mode: "json" }).$type<DeployedImage | null>(),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectName, table.name] }),
    uniqueIndex("services_id_unique").on(table.id),
  ],
);

/**
 * What a successful deployment leaves behind to go back to. Rows belong to the service by its
 * identifier, so they follow it through a rename. They are only ever added and removed: a kept version
 * cannot change.
 */
export const serviceReleases = sqliteTable(
  "service_releases",
  {
    serviceId: text("service_id").notNull(),
    /** Counts up for each service and is never reused. */
    number: integer("number").notNull(),
    image: text("image").notNull(),
    imageId: text("image_id").notNull(),
    digest: text("digest"),
    sizeBytes: integer("size_bytes"),
    requestedRef: text("requested_ref"),
    builtCommit: text("built_commit"),
    ociRevision: text("oci_revision"),
    /** The version this one went back to, when it is a rollback. */
    rollbackOf: integer("rollback_of"),
    actorEmail: text("actor_email"),
    actionId: text("action_id"),
    /** Sealed: the compiled configuration with its secrets filled in. Never leaves the server. */
    snapshot: text("snapshot").notNull(),
    createdAt: millis("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.serviceId, table.number] })],
);

export const domains = sqliteTable(
  "domains",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    host: text("host").notNull(),
    path: text("path").notNull().default("/"),
    /** Takes `path` off the request before it reaches the container. */
    stripPath: integer("strip_path", { mode: "boolean" }).notNull().default(false),
    port: integer("port").notNull(),
    https: integer("https", { mode: "boolean" }).notNull().default(true),
    /** The one domain behind Open, `$(PRIMARY_DOMAIN)` and `PORT`. */
    isPrimary: integer("is_primary", { mode: "boolean" }).notNull().default(false),
    /** HTTP or HTTPS towards the container. */
    destinationProtocol: text("destination_protocol", { enum: ["http", "https"] })
      .notNull()
      .default("http"),
    /** Prefixed to the request path before it reaches the container. */
    destinationPath: text("destination_path").notNull().default("/"),
    /** With an HTTPS upstream, the name its certificate must carry. Null means the public hostname. */
    upstreamServerName: text("upstream_server_name"),
    /** With an HTTPS upstream, the PEM certificates to trust. Null means the public authorities. */
    upstreamCa: text("upstream_ca"),
    /** Null means the default certificate resolver. */
    certificateResolver: text("certificate_resolver"),
    /** Answers on every direct subdomain of `host` instead of on `host` itself. */
    wildcard: integer("wildcard", { mode: "boolean" }).notNull().default(false),
    /** Names of the Traefik middlewares this domain uses. */
    middlewares: text("middlewares", { mode: "json" }).$type<string[]>().notNull().default([]),
    /** On a Compose stack, the child this routes to. Empty until one is chosen. Null on anything else. */
    composeService: text("compose_service"),
    /** The hostname every visitor is sent on to, before any password. Null when it leads to the service. */
    redirectTo: text("redirect_to"),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [
    foreignKey({
      name: "domains_service_fk",
      columns: [table.projectName, table.serviceName],
      foreignColumns: [services.projectName, services.name],
    }).onDelete("cascade"),
    // A wildcard entry and the exact entry for its root are different routes.
    uniqueIndex("domains_host_path_unique").on(table.host, table.path, table.wildcard),
    index("domains_service_idx").on(table.projectName, table.serviceName),
    uniqueIndex("domains_one_primary_per_service")
      .on(table.projectName, table.serviceName)
      .where(sql`${table.isPrimary} = 1`),
    check("domains_port_check", sql`${table.port} BETWEEN 1 AND 65535`),
  ],
);

export const actions = sqliteTable(
  "actions",
  {
    /** Insertion order: the stable sort key behind newest-first paging. */
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().unique(),
    type: text("type").notNull(),
    title: text("title").notNull(),
    status: text("status", {
      enum: ["queued", "running", "succeeded", "failed", "cancelled", "uncertain"],
    }).notNull(),
    // Plain names, not references: the record must outlive the service it describes.
    projectName: text("project_name"),
    serviceName: text("service_name"),
    /** The node it ran on, by name. Null for this server: only what a node did is copied here. */
    node: text("node"),
    /** Whether its project had a date to go. These are counted apart when the oldest are forgotten. */
    ephemeral: integer("ephemeral", { mode: "boolean" }).notNull().default(false),
    actorEmail: text("actor_email"),
    /** How this came to be started. Null on rows from before it was recorded. */
    origin: text("origin", { enum: ["session", "api_key", "trigger", "webhook", "system"] }),
    /** What the origin leaves out, such as an API key's name or the commit a push announced. */
    originDetail: text("origin_detail"),
    /** On a deployment: what it was asked for and what it really put in place. */
    deployment: text("deployment", { mode: "json" }).$type<DeploymentRecord | null>(),
    hasLog: integer("has_log", { mode: "boolean" }).notNull().default(false),
    logTruncated: integer("log_truncated", { mode: "boolean" }).notNull().default(false),
    /** The step under way, or the last one reached: a key the interface has words for. */
    phase: text("phase"),
    error: text("error"),
    createdAt: millis("created_at").notNull(),
    startedAt: millis("started_at"),
    finishedAt: millis("finished_at"),
  },
  (table) => [
    index("actions_status_idx").on(table.status),
    index("actions_service_idx").on(table.projectName, table.serviceName),
    index("actions_type_idx").on(table.type),
    check(
      "actions_status_check",
      sql`${table.status} IN ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'uncertain')`,
    ),
  ],
);

/**
 * One row per bucket of a measured series. `scope` is `system` or `<project>/<service>`, and
 * `resolution` is the width of the bucket in seconds: raw readings first, then coarser roll-ups.
 */
export const metricSamples = sqliteTable(
  "metric_samples",
  {
    scope: text("scope").notNull(),
    resolution: integer("resolution").notNull(),
    /** Start of the bucket, in milliseconds. */
    at: integer("at").notNull(),
    cpu: real("cpu"),
    memoryUsed: real("memory_used"),
    memoryTotal: real("memory_total"),
    diskUsed: real("disk_used"),
    diskTotal: real("disk_total"),
    rx: real("rx"),
    tx: real("tx"),
    /** How many raw readings went into this bucket. */
    readings: integer("readings").notNull().default(1),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.resolution, table.at] }),
    index("metric_samples_resolution_at_idx").on(table.resolution, table.at),
  ],
);

/** A hostname that points at servers outside the panel, rather than at one of its services. */
export const customDomains = sqliteTable(
  "custom_domains",
  {
    id: text("id").primaryKey(),
    host: text("host").notNull(),
    path: text("path").notNull().default("/"),
    stripPath: integer("strip_path", { mode: "boolean" }).notNull().default(false),
    https: integer("https", { mode: "boolean" }).notNull().default(true),
    servers: text("servers", { mode: "json" }).$type<Array<{ url: string; weight: number }>>().notNull(),
    certificateResolver: text("certificate_resolver"),
    wildcard: integer("wildcard", { mode: "boolean" }).notNull().default(false),
    middlewares: text("middlewares", { mode: "json" }).$type<string[]>().notNull().default([]),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [uniqueIndex("custom_domains_host_path_unique").on(table.host, table.path, table.wildcard)],
);

/** How full each disk was when a channel last heard of them, by server and path. */
export interface DiskTold {
  at: number;
  percents: Record<string, number>;
}

export const notificationChannels = sqliteTable("notification_channels", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  type: text("type").notNull(),
  /** Everything but the secrets, validated by the contract when it is read. */
  config: text("config", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  /** Sealed JSON holding the channel's secrets. Null when it has none. */
  sealedSecrets: text("sealed_secrets"),
  events: text("events", { mode: "json" }).$type<unknown>().notNull(),
  /** When the disks were last looked at for this channel, so that it is done once per cron match. */
  lastDiskCheckAt: millis("last_disk_check_at"),
  /** What it was last told of the disks, so that it isn't told the same thing each day. Null under its level. */
  diskTold: text("disk_told", { mode: "json" }).$type<DiskTold>(),
  createdAt: millis("created_at").notNull(),
  updatedAt: millis("updated_at").notNull(),
});

/** One message for one channel. Kept so that retries, duplicates and failures can be seen. */
export const notificationDeliveries = sqliteTable(
  "notification_deliveries",
  {
    id: text("id").primaryKey(),
    /** The same across retries, and what makes a duplicate a duplicate. */
    eventId: text("event_id").notNull(),
    channelId: text("channel_id"),
    channelName: text("channel_name").notNull(),
    event: text("event").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    status: text("status", { enum: ["pending", "sent", "failed"] }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    /** For what went as planned: it goes with the next message, or by itself from then on. */
    dueAt: millis("due_at"),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("notification_deliveries_event_channel_unique").on(table.eventId, table.channelId),
    index("notification_deliveries_created_idx").on(table.createdAt),
  ],
);

/**
 * One Git push delivery that started a deployment, kept so that a redelivery starts nothing, across
 * restarts too. A sender's delivery id is not covered by its signature, so the hash of the signed body
 * is checked as well: a captured delivery replayed under a new id is still the same delivery.
 */
export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    /** The webhook's own id, which outlives rotations and renames. */
    hookId: text("hook_id").notNull(),
    deliveryId: text("delivery_id"),
    bodyHash: text("body_hash").notNull(),
    actionId: text("action_id"),
    createdAt: millis("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("webhook_deliveries_hook_delivery_unique").on(table.hookId, table.deliveryId),
    uniqueIndex("webhook_deliveries_hook_body_unique").on(table.hookId, table.bodyHash),
    index("webhook_deliveries_created_idx").on(table.createdAt),
  ],
);

/** The SSH host keys Git may connect to. Nothing outside this list is ever trusted. */
export const gitKnownHosts = sqliteTable(
  "git_known_hosts",
  {
    id: text("id").primaryKey(),
    host: text("host").notNull(),
    port: integer("port").notNull().default(22),
    keyType: text("key_type").notNull(),
    publicKey: text("public_key").notNull(),
    fingerprint: text("fingerprint").notNull(),
    /** Who confirmed it. Null for a key learned on first contact before this registry existed. */
    addedBy: text("added_by"),
    createdAt: millis("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("git_known_hosts_key_unique").on(table.host, table.port, table.keyType, table.publicKey),
  ],
);

/** A line a service printed, kept while log storage is on and within its limits. */
export const logEntries = sqliteTable(
  "log_entries",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    at: integer("at").notNull(),
    stream: text("stream", { enum: ["stdout", "stderr"] }).notNull(),
    level: text("level", { enum: ["error", "warn", "info", "debug", "none"] }).notNull(),
    line: text("line").notNull(),
  },
  (table) => [
    index("log_entries_service_at_idx").on(table.projectName, table.serviceName, table.at),
    index("log_entries_at_idx").on(table.at),
  ],
);

/** Where each service's stored lines end, exactly, so that a restart picks up instead of starting over. */
export const logCursors = sqliteTable(
  "log_cursors",
  {
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    /** Docker's own timestamp of the newest stored line, which is finer than `log_entries.at`. */
    lastAt: text("last_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.projectName, table.serviceName] })],
);

/**
 * A console whose process may still be running. Written before the process starts and removed once it
 * has ended, so that the next boot can find what a dead panel left behind. The id is the marker in that
 * process's environment and also the id of its entry on the activity log.
 */
export const consoleSessions = sqliteTable("console_sessions", {
  id: text("id").primaryKey(),
  projectName: text("project_name").notNull(),
  serviceName: text("service_name").notNull(),
  /** The task it was opened in or, for a Compose stack, the container. */
  task: text("task").notNull(),
  startedAt: millis("started_at").notNull(),
});

/** Where backups can be sent. Only the settings that are safe to show are stored in the clear. */
export const storageProviders = sqliteTable(
  "storage_providers",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    builtIn: integer("built_in", { mode: "boolean" }).notNull().default(false),
    /** Host, bucket, path and the like, validated by the contract when it is read. */
    config: text("config", { mode: "json" }).$type<unknown>().notNull(),
    /** Passwords, keys and tokens, sealed. Null when there are none. */
    sealedSecrets: text("sealed_secrets"),
    /** False until a Dropbox or Google Drive entry has been authorized. */
    connected: integer("connected", { mode: "boolean" }).notNull().default(true),
    lastCheckAt: millis("last_check_at"),
    lastCheckError: text("last_check_error"),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [uniqueIndex("storage_providers_name_unique").on(table.name)],
);

/** One way of backing up one database or volume. Follows its service when that is renamed. */
export const backupConfigs = sqliteTable(
  "backup_configs",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    kind: text("kind", { enum: ["database", "volume"] }).notNull(),
    /** What each run exports. A volume configuration's is always `volume`, whatever is stored. */
    scope: text("scope", { enum: ["database", "instance", "accounts", "volume"] })
      .notNull()
      .default("database"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    schedule: text("schedule").notNull(),
    /** How many scheduled runs to keep. Null keeps all of them. */
    retention: integer("retention"),
    databaseName: text("database_name"),
    volumeName: text("volume_name"),
    /** Null once its provider has been deleted. The row stays so that its history makes sense. */
    storageProviderId: text("storage_provider_id").references(() => storageProviders.id, {
      onDelete: "set null",
    }),
    path: text("path").notNull(),
    /** The next due time. Stored, so that the schedule outlives the panel. */
    nextRunAt: millis("next_run_at"),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [
    foreignKey({
      name: "backup_configs_service_fk",
      columns: [table.projectName, table.serviceName],
      foreignColumns: [services.projectName, services.name],
    }).onDelete("cascade"),
    index("backup_configs_service_idx").on(table.projectName, table.serviceName),
    index("backup_configs_next_run_idx").on(table.nextRunAt),
    check("backup_configs_kind_check", sql`${table.kind} IN ('database', 'volume')`),
  ],
);

/** One run of a backup, whatever its outcome. The file it produced outlives the service it came from. */
export const backups = sqliteTable(
  "backups",
  {
    /** Insertion order: the stable sort key behind newest-first listings. */
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().unique(),
    // Plain names, not references: the record must outlive the service and the provider.
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    configId: text("config_id").references(() => backupConfigs.id, { onDelete: "set null" }),
    kind: text("kind", { enum: ["database", "volume"] }).notNull(),
    /** Retention only touches `schedule`: a backup taken by hand is someone's decision to keep it. */
    origin: text("origin", { enum: ["manual", "schedule", "safety"] }).notNull(),
    name: text("name"),
    status: text("status", { enum: ["running", "succeeded", "failed", "cancelled"] }).notNull(),
    databaseName: text("database_name"),
    volumeName: text("volume_name"),
    engine: text("engine"),
    engineVersion: text("engine_version"),
    format: text("format"),
    scope: text("scope", { enum: ["database", "instance", "accounts", "volume"] }).notNull(),
    storageProviderId: text("storage_provider_id"),
    storageProviderName: text("storage_provider_name").notNull(),
    path: text("path").notNull(),
    sizeBytes: integer("size_bytes"),
    sha256: text("sha256"),
    actionId: text("action_id"),
    error: text("error"),
    cleanupError: text("cleanup_error"),
    createdAt: millis("created_at").notNull(),
    finishedAt: millis("finished_at"),
    deletedAt: millis("deleted_at"),
  },
  (table) => [
    index("backups_service_idx").on(table.projectName, table.serviceName, table.seq),
    index("backups_config_idx").on(table.configId),
    index("backups_status_idx").on(table.status),
  ],
);

/** One restore: where it came from, what it replaced, how far it got and how it ended. */
export const backupRestores = sqliteTable(
  "backup_restores",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().unique(),
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    kind: text("kind", { enum: ["database", "volume"] }).notNull(),
    /** What is being put back, which decides how an interrupted restore is settled at boot. */
    scope: text("scope", { enum: ["database", "instance", "accounts", "volume"] })
      .notNull()
      .default("database"),
    backupId: text("backup_id"),
    /** A file from elsewhere rather than a backup. One sent from a browser names no provider. */
    imported: integer("imported", { mode: "boolean" }).notNull().default(false),
    storageProviderName: text("storage_provider_name").notNull(),
    sourcePath: text("source_path").notNull(),
    databaseName: text("database_name"),
    volumeName: text("volume_name"),
    status: text("status", { enum: ["running", "succeeded", "failed", "cancelled"] }).notNull(),
    phase: text("phase").notNull(),
    safetyBackupId: text("safety_backup_id"),
    /** The folder a volume restore moved the old contents to. */
    earlierCopy: text("earlier_copy"),
    /** How many tasks were running before the restore stopped them, for a volume. */
    previousReplicas: integer("previous_replicas"),
    actorEmail: text("actor_email"),
    actionId: text("action_id"),
    error: text("error"),
    /** The panel died at a point it can't recover from by itself. Data operations stay refused. */
    unresolved: integer("unresolved", { mode: "boolean" }).notNull().default(false),
    createdAt: millis("created_at").notNull(),
    finishedAt: millis("finished_at"),
  },
  (table) => [
    index("backup_restores_service_idx").on(table.projectName, table.serviceName, table.seq),
    index("backup_restores_status_idx").on(table.status),
  ],
);

/**
 * A named volume left on the server when the service using it was destroyed. A row is what makes a
 * volume deletable by hand, so a deletion can never reach a volume the panel did not keep itself.
 */
export const retainedVolumes = sqliteTable(
  "retained_volumes",
  {
    name: text("name").primaryKey(),
    // Plain names, not references: the record must outlive the service and its project.
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    kind: text("kind", { enum: ["app", "database", "compose", "registry"] }).notNull(),
    retainedAt: millis("retained_at").notNull(),
    /** Programs were kept from the service it is of, and are from what it left behind. */
    peopleOnly: integer("people_only", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    index("retained_volumes_service_idx").on(table.projectName, table.serviceName),
    check("retained_volumes_kind_check", sql`${table.kind} IN ('app', 'database', 'compose', 'registry')`),
  ],
);

/** The next due time of a script's schedule. One row per script that has a schedule. */
export const scriptSchedules = sqliteTable(
  "script_schedules",
  {
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    scriptName: text("script_name").notNull(),
    /** Stored, so that a schedule outlives the panel. */
    nextRunAt: millis("next_run_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectName, table.serviceName, table.scriptName] }),
    foreignKey({
      name: "script_schedules_service_fk",
      columns: [table.projectName, table.serviceName],
      foreignColumns: [services.projectName, services.name],
    }).onDelete("cascade"),
    index("script_schedules_next_run_idx").on(table.nextRunAt),
  ],
);

/**
 * One attempt to run a script, written before anything starts. What a process in a container goes on
 * doing after the panel dies is found again through this row: `id` is the marker in its environment.
 */
export const scriptRuns = sqliteTable(
  "script_runs",
  {
    /** Insertion order: the stable sort key behind newest-first paging. */
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().unique(),
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    scriptName: text("script_name").notNull(),
    origin: text("origin", { enum: ["manual", "api", "schedule", "hook", "console"] }).notNull(),
    actorEmail: text("actor_email"),
    originDetail: text("origin_detail"),
    status: text("status", {
      enum: ["queued", "running", "succeeded", "failed", "timed_out", "cancelled", "skipped", "unknown"],
    }).notNull(),
    exitCode: integer("exit_code"),
    taskId: text("task_id"),
    taskSlot: integer("task_slot"),
    /** Docker's id for the process, which is how a later panel asks how it went. */
    execId: text("exec_id"),
    maxDurationSeconds: integer("max_duration_seconds").notNull(),
    noteCode: text("note_code"),
    note: text("note"),
    /** The end of what it printed, bounded by the contract. Written while it runs, so a crash keeps most of it. */
    output: text("output").notNull().default(""),
    outputTruncated: integer("output_truncated", { mode: "boolean" }).notNull().default(false),
    outputComplete: integer("output_complete", { mode: "boolean" }).notNull().default(true),
    dueAt: millis("due_at"),
    createdAt: millis("created_at").notNull(),
    startedAt: millis("started_at"),
    finishedAt: millis("finished_at"),
  },
  (table) => [
    foreignKey({
      name: "script_runs_service_fk",
      columns: [table.projectName, table.serviceName],
      foreignColumns: [services.projectName, services.name],
    }).onDelete("cascade"),
    index("script_runs_script_idx").on(table.projectName, table.serviceName, table.scriptName),
    index("script_runs_status_idx").on(table.status),
    check(
      "script_runs_status_check",
      sql`${table.status} IN ('queued', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled', 'skipped', 'unknown')`,
    ),
    check(
      "script_runs_origin_check",
      sql`${table.origin} IN ('manual', 'api', 'schedule', 'hook', 'console')`,
    ),
  ],
);

/** The operating system a scan recognized in an image. */
export interface ImageScanOs {
  family: string;
  name: string;
  endOfLife: boolean;
}

/**
 * What a vulnerability scan found in the image a service ran. Only the newest few are kept for each
 * service, and they follow it through a rename like its other history.
 */
export const imageScans = sqliteTable(
  "image_scans",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    actionId: text("action_id"),
    imageId: text("image_id").notNull(),
    image: text("image").notNull(),
    scannerVersion: text("scanner_version").notNull(),
    databaseUpdatedAt: millis("database_updated_at"),
    os: text("os", { mode: "json" }).$type<ImageScanOs | null>(),
    javaSkipped: integer("java_skipped", { mode: "boolean" }).notNull().default(false),
    simulated: integer("simulated", { mode: "boolean" }).notNull().default(false),
    summary: text("summary", { mode: "json" }).$type<ImageScanSummary>().notNull(),
    findings: text("findings", { mode: "json" }).$type<VulnerabilityFinding[]>().notNull(),
    omitted: integer("omitted").notNull().default(0),
    scannedAt: millis("scanned_at").notNull(),
  },
  (table) => [
    foreignKey({
      name: "image_scans_service_fk",
      columns: [table.projectName, table.serviceName],
      foreignColumns: [services.projectName, services.name],
    }).onDelete("cascade"),
    index("image_scans_service_idx").on(table.projectName, table.serviceName, table.scannedAt),
  ],
);

/**
 * What the last check of a box's projects found, and what its last update did to them. One of each, for
 * only the newest says anything about the files there now. They follow the box through a rename.
 */
export const boxDependencyReports = sqliteTable(
  "box_dependency_reports",
  {
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    report: text("report", { mode: "json" }).$type<DependencyReport | null>(),
    lastUpdate: text("last_update", { mode: "json" }).$type<DependencyUpdate | null>(),
  },
  (table) => [
    primaryKey({ columns: [table.projectName, table.serviceName] }),
    foreignKey({
      name: "box_dependency_reports_service_fk",
      columns: [table.projectName, table.serviceName],
      foreignColumns: [services.projectName, services.name],
    }).onDelete("cascade"),
  ],
);

/**
 * What a service's site was checked for, and its Playwright suites: the newest runs of each service. The
 * pictures of a run and its report are files next to the database, in `tests/<id>`. Runs follow the
 * service through a rename.
 */
export const testRuns = sqliteTable(
  "test_runs",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    actionId: text("action_id"),
    kind: text("kind").$type<TestKind>().notNull(),
    /** Which of the ready-made checks it is, for a suite that the panel brought along. */
    check: text("ready_check").$type<ReadyCheck>(),
    status: text("status").$type<TestRun["status"]>().notNull(),
    counts: text("counts", { mode: "json" }).$type<TestCounts>().notNull(),
    warnings: integer("warnings").notNull().default(0),
    address: text("address").notNull(),
    folder: text("folder"),
    /** The suite came with the request, and is in no workspace. */
    sent: integer("sent", { mode: "boolean" }).notNull().default(false),
    playwright: text("playwright").notNull(),
    reportBytes: integer("report_bytes"),
    simulated: integer("simulated", { mode: "boolean" }).notNull().default(false),
    findings: text("findings", { mode: "json" }).$type<TestFindings>().notNull(),
    startedAt: millis("started_at").notNull(),
    durationMs: integer("duration_ms").notNull(),
  },
  (table) => [
    foreignKey({
      name: "test_runs_service_fk",
      columns: [table.projectName, table.serviceName],
      foreignColumns: [services.projectName, services.name],
    }).onDelete("cascade"),
    index("test_runs_service_idx").on(table.projectName, table.serviceName, table.startedAt),
  ],
);

/**
 * What a service did under many visitors, with one number of copies after another: the newest measures of each.
 * `copiesBefore` is how many ran until then. A panel that stops in the middle of one puts them back when it starts.
 */
export const loadChecks = sqliteTable(
  "load_checks",
  {
    /** The id of its Action. */
    id: text("id").primaryKey(),
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    status: text("status").$type<LoadCheck["status"]>().notNull(),
    copiesBefore: integer("copies_before").notNull(),
    asked: text("asked", { mode: "json" }).$type<AskedLoad>().notNull(),
    found: text("found", { mode: "json" }).$type<LoadFindings>().notNull(),
    simulated: integer("simulated", { mode: "boolean" }).notNull().default(false),
    startedAt: millis("started_at").notNull(),
    durationMs: integer("duration_ms").notNull(),
  },
  (table) => [
    foreignKey({
      name: "load_checks_service_fk",
      columns: [table.projectName, table.serviceName],
      foreignColumns: [services.projectName, services.name],
    }).onDelete("cascade"),
    index("load_checks_service_idx").on(table.projectName, table.serviceName, table.startedAt),
  ],
);

/** What a service's site is checked for when nothing else is asked. A service without a row has the defaults. */
export const siteTestSettings = sqliteTable(
  "site_test_settings",
  {
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    settings: text("settings", { mode: "json" }).$type<SiteTestSettings>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectName, table.serviceName] }),
    foreignKey({
      name: "site_test_settings_service_fk",
      columns: [table.projectName, table.serviceName],
      foreignColumns: [services.projectName, services.name],
    }).onDelete("cascade"),
  ],
);

/**
 * Deployments that checked themselves: the newest of each service. Their pictures are files next to the
 * database, in `tests/<id>` as those of tests. They follow the service through a rename.
 */
export const checkedDeploys = sqliteTable(
  "checked_deploys",
  {
    /** The id of its Action. */
    id: text("id").primaryKey(),
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    status: text("status").$type<CheckedDeployStatus>().notNull(),
    record: text("record", { mode: "json" }).$type<CheckedDeployRecord>().notNull(),
    actorEmail: text("actor_email"),
    startedAt: millis("started_at").notNull(),
    finishedAt: millis("finished_at"),
  },
  (table) => [
    foreignKey({
      name: "checked_deploys_service_fk",
      columns: [table.projectName, table.serviceName],
      foreignColumns: [services.projectName, services.name],
    }).onDelete("cascade"),
    index("checked_deploys_service_idx").on(table.projectName, table.serviceName, table.startedAt),
  ],
);

/** What a service's checked deployments look after. A service without a row has the defaults. */
export const checkedDeploySettings = sqliteTable(
  "checked_deploy_settings",
  {
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    settings: text("settings", { mode: "json" }).$type<CheckedDeploySettings>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectName, table.serviceName] }),
    foreignKey({
      name: "checked_deploy_settings_service_fk",
      columns: [table.projectName, table.serviceName],
      foreignColumns: [services.projectName, services.name],
    }).onDelete("cascade"),
  ],
);

/** The folders of other servers a service takes files from. */
export const fileSources = sqliteTable(
  "file_sources",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    settings: text("settings", { mode: "json" }).$type<FileSourceSettings>().notNull(),
    publicKey: text("public_key").notNull(),
    sealedPrivateKey: text("sealed_private_key").notNull(),
    lastComparison: text("last_comparison", { mode: "json" }).$type<FileComparison>(),
    lastCopy: text("last_copy", { mode: "json" }).$type<FileCopy>(),
    createdBy: text("created_by"),
    createdAt: millis("created_at").notNull(),
  },
  (table) => [
    foreignKey({
      name: "file_sources_service_fk",
      columns: [table.projectName, table.serviceName],
      foreignColumns: [services.projectName, services.name],
    }).onDelete("cascade"),
    index("file_sources_service_idx").on(table.projectName, table.serviceName, table.createdAt),
  ],
);

/** The accounts at DNS providers this panel may change records with. */
export const dnsAccounts = sqliteTable(
  "dns_accounts",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    kind: text("kind", { enum: dnsAccountKinds }).notNull(),
    accessKeyId: text("access_key_id").notNull(),
    sealedSecret: text("sealed_secret").notNull(),
    /** The zones to keep to. Empty for all those the key can list. */
    zoneIds: text("zone_ids", { mode: "json" }).$type<string[]>().notNull(),
    /** What it held when it was last read. */
    zones: text("zones", { mode: "json" }).$type<DnsZone[]>().notNull(),
    lastCheckAt: millis("last_check_at"),
    lastCheckError: text("last_check_error"),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [uniqueIndex("dns_accounts_name_unique").on(table.name)],
);

/** A record as its provider holds it, with the text it takes to put it back exactly. */
export interface StoredRecord {
  name: string;
  type: string;
  ttl: number | null;
  values: string[];
  alias: string | null;
  routed: boolean;
  raw: string;
}

/**
 * The records this panel changed. A row is there before the change is asked for, so that what a name held
 * is never lost.
 */
export const dnsChanges = sqliteTable(
  "dns_changes",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().unique(),
    /** Null once the account is gone: the record of the change stays. */
    accountId: text("account_id").references(() => dnsAccounts.id, { onDelete: "set null" }),
    zoneId: text("zone_id").notNull(),
    zoneName: text("zone_name").notNull(),
    name: text("name").notNull(),
    /** That name, and those that followed it when it was a wildcard. */
    affected: text("affected", { mode: "json" }).$type<string[]>().notNull(),
    before: text("before", { mode: "json" }).$type<StoredRecord[]>().notNull(),
    after: text("after", { mode: "json" }).$type<StoredRecord[]>().notNull(),
    /** Where the name led, and leads since: a wildcard above it counts. */
    ledTo: text("led_to", { mode: "json" }).$type<string[]>().notNull(),
    leadsTo: text("leads_to", { mode: "json" }).$type<string[]>().notNull(),
    /** The addresses it ended up at, and does since. Null when nobody could say. */
    addressesBefore: text("addresses_before", { mode: "json" }).$type<string[]>(),
    addresses: text("addresses", { mode: "json" }).$type<string[]>(),
    /** Until then, whoever is asked where it leads may still give the answer from before. */
    settledAt: millis("settled_at").notNull(),
    actionId: text("action_id"),
    actorEmail: text("actor_email"),
    createdAt: millis("created_at").notNull(),
    /** Null while nobody knows whether the provider took it. */
    appliedAt: millis("applied_at"),
    undoneAt: millis("undone_at"),
  },
  (table) => [index("dns_changes_name_idx").on(table.name)],
);

/** What a template created in a project, so its parts can be shown, resumed and removed together. */
export const templateInstalls = sqliteTable(
  "template_installs",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name")
      .notNull()
      .references(() => projects.name, { onDelete: "cascade" }),
    templateId: text("template_id").notNull(),
    templateVersion: text("template_version").notNull(),
    templateName: text("template_name").notNull(),
    category: text("category").notNull(),
    /** True when it came from a pasted document, not from the catalogue. */
    custom: integer("custom", { mode: "boolean" }).notNull().default(false),
    /** What to do next, already filled in with this install's names. */
    instructions: text("instructions", { mode: "json" }).$type<{ en: string; fr: string } | null>(),
    createdAt: millis("created_at").notNull(),
  },
  (table) => [index("template_installs_project_idx").on(table.projectName)],
);

/**
 * A service linked to the Studio: its live preview, and the folder the agent works in, as the agent
 * server sees it. It follows the service through a rename and goes with it.
 */
export const studioApps = sqliteTable("studio_apps", {
  serviceId: text("service_id")
    .primaryKey()
    .references(() => services.id, { onDelete: "cascade" }),
  workspaceDir: text("workspace_dir").notNull(),
  /**
   * The project's own agent server, when each project has one: a service in the project's own
   * Opsifier project, next to its preview. Null on the shared agent server.
   */
  agentServiceId: text("agent_service_id").references(() => services.id, { onDelete: "set null" }),
  /** The Git host of the repository, with its port when it has one of its own. */
  gitHost: text("git_host").notNull().default(GITHUB_HOST),
  /** The repository, by its path there, that the project's own agent reaches through the panel. */
  repository: text("repository"),
  /** The hash of the credential the project's own agent pulls and pushes through the panel with. */
  gitTokenHash: text("git_token_hash"),
  /** The number of the project's last remark: a number, once given, is never given again. */
  remarkCounter: integer("remark_counter").notNull().default(0),
  /**
   * An earlier version shown in the preview, in JSON: its commit, what it says, when it was saved, the
   * branch the folder goes back to, who showed it and since when. Null while the folder is on its branch.
   */
  viewing: text("viewing"),
  /**
   * Put on pause, in JSON: when, and by whom. Its preview and its own agent server stay stopped, and
   * nothing wakes them, until someone resumes it. Null while it is not.
   */
  paused: text("paused"),
  /**
   * The only branch the project's own agent may push to, made for it. Null for a project whose agent
   * works on the repository's own branches, which the panel then leaves to it.
   */
  pushesTo: text("pushes_to"),
  /** The branch that one was made from, which its changes are meant for in the end. */
  madeFrom: text("made_from"),
  /** What its preview runs, in JSON. Null for the Studio's own Vite, and for a service linked by hand. */
  setup: text("setup"),
  /** The site its preview shows, in JSON, when that one runs its own image in a copied project. */
  site: text("site"),
  createdAt: millis("created_at").notNull(),
  updatedAt: millis("updated_at").notNull(),
});

/** The Studio's conversations. The agent server keeps what was said; the panel keeps who started each. */
export const studioConversations = sqliteTable(
  "studio_conversations",
  {
    /** The agent server's own identifier for it. */
    id: text("id").primaryKey(),
    serviceId: text("service_id")
      .notNull()
      .references(() => studioApps.serviceId, { onDelete: "cascade" }),
    title: text("title"),
    createdBy: text("created_by"),
    /** It lives with the agent server shared by every project, not with the project's own. */
    sharedAgent: integer("shared_agent", { mode: "boolean" }).notNull().default(true),
    /** The model it works with, as last known: its agent server says nothing of it while it sleeps. */
    model: text("model", { mode: "json" }).$type<StudioModel>(),
    /** When the panel gave it that model, in place of another. Null for the one it started with. */
    modelSince: millis("model_since"),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [index("studio_conversations_service_idx").on(table.serviceId, table.updatedAt)],
);

/**
 * The accounts a Studio project is shared with. An administrator reaches every project; anyone else
 * reaches the ones shared with them, their conversations and their preview, and nothing more.
 */
export const studioMembers = sqliteTable(
  "studio_members",
  {
    serviceId: text("service_id")
      .notNull()
      .references(() => studioApps.serviceId, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: millis("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.serviceId, table.userId] }),
    index("studio_members_user_idx").on(table.userId),
  ],
);

/**
 * Links that open a Studio project's preview to someone without an account, a client most often. The
 * link holds a secret the panel keeps only the hash of: it is shown once, when it is made.
 */
export const studioGuestLinks = sqliteTable(
  "studio_guest_links",
  {
    id: text("id").primaryKey(),
    serviceId: text("service_id")
      .notNull()
      .references(() => studioApps.serviceId, { onDelete: "cascade" }),
    /** Who it is for, as its maker wrote it: it signs that person's remarks. */
    label: text("label").notNull(),
    /** SHA-256 of the link's secret, in hexadecimal. */
    tokenHash: text("token_hash").notNull(),
    /** Whether it opens the preview with the remarks tool shown. */
    remarks: integer("remarks", { mode: "boolean" }).notNull().default(true),
    createdBy: text("created_by"),
    createdAt: millis("created_at").notNull(),
    /** Null: it opens the preview until it is taken back. */
    expiresAt: millis("expires_at"),
    lastUsedAt: millis("last_used_at"),
  },
  (table) => [
    uniqueIndex("studio_guest_links_token_idx").on(table.tokenHash),
    index("studio_guest_links_service_idx").on(table.serviceId),
  ],
);

/** What someone wrote about a page of a Studio project's preview, pinned to one of its elements. */
export const studioRemarks = sqliteTable(
  "studio_remarks",
  {
    id: text("id").primaryKey(),
    serviceId: text("service_id")
      .notNull()
      .references(() => studioApps.serviceId, { onDelete: "cascade" }),
    /** Its number in the project, which its pin shows. */
    number: integer("number").notNull(),
    path: text("path").notNull(),
    /** The element, where in it the pin goes, and the window's size, as the inspector saw them. */
    element: text("element", { mode: "json" }).$type<StudioRemarkElement | null>(),
    point: text("point", { mode: "json" }).$type<StudioRemarkPoint | null>(),
    viewport: text("viewport", { mode: "json" }).$type<StudioRemarkViewport | null>(),
    text: text("text").notNull(),
    /** Who wrote it, as shown: who the link was made for, or an account's e-mail. */
    author: text("author").notNull(),
    /** Written through a client's link, or by an account of the panel. */
    authorKind: text("author_kind", { enum: ["guest", "account"] }).notNull(),
    guestLinkId: text("guest_link_id").references(() => studioGuestLinks.id, { onDelete: "set null" }),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    status: text("status", { enum: ["new", "in_progress", "done"] })
      .notNull()
      .default("new"),
    /** The conversation it was handed to, if it was. */
    conversationId: text("conversation_id"),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("studio_remarks_number_idx").on(table.serviceId, table.number),
    index("studio_remarks_guest_link_idx").on(table.guestLinkId),
  ],
);

/**
 * The screenshot a remark came with: the window its writer saw, with the element outlined and the pin
 * drawn. Apart from the remark, so that listing remarks never reads it, and gone with it.
 */
export const studioRemarkScreenshots = sqliteTable("studio_remark_screenshots", {
  remarkId: text("remark_id")
    .primaryKey()
    .references(() => studioRemarks.id, { onDelete: "cascade" }),
  /** The image's type, as its first bytes say: JPEG, PNG or WebP. */
  type: text("type", { enum: ["image/jpeg", "image/png", "image/webp"] }).notNull(),
  data: blob("data", { mode: "buffer" }).notNull(),
  createdAt: millis("created_at").notNull(),
});

/**
 * A copy of each conversation with a project's own agent server, kept as it is read and before that
 * server is put to sleep: a read never wakes it, and its conversations show from this copy until a
 * message does. The copy only grows from where it ends, so it has no gap, keeps the newest events,
 * and goes with its conversation.
 */
export const studioConversationEvents = sqliteTable(
  "studio_conversation_events",
  {
    conversationId: text("conversation_id")
      .notNull()
      .references(() => studioConversations.id, { onDelete: "cascade" }),
    /** Its place in the conversation, from 1. */
    position: integer("position").notNull(),
    /** The agent server's identifier for the event: what a page that follows it starts from. */
    eventId: text("event_id").notNull(),
    /** The event as the agent server gave it, in JSON: the Studio reads it its own way when shown. */
    data: text("data").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.conversationId, table.position] }),
    uniqueIndex("studio_conversation_events_event_unique").on(table.conversationId, table.eventId),
  ],
);

/** Whether the security watch surveys a project by itself. A project without a row is surveyed. */
export const securityWatchProjects = sqliteTable("security_watch_projects", {
  projectName: text("project_name")
    .primaryKey()
    .references(() => projects.name, { onDelete: "cascade" }),
  watched: integer("watched", { mode: "boolean" }).notNull(),
  updatedAt: millis("updated_at").notNull(),
});

/** One survey of a project by the security watch, and how each of its services went. */
export const securitySurveys = sqliteTable(
  "security_surveys",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name")
      .notNull()
      .references(() => projects.name, { onDelete: "cascade" }),
    trigger: text("trigger", { enum: ["schedule", "catch_up", "manual"] }).notNull(),
    status: text("status", { enum: ["running", "done", "failed", "cancelled", "missed"] }).notNull(),
    /** The Action that ran it. Null for a survey that never started. */
    actionId: text("action_id"),
    reason: text("reason"),
    /** The day of the window a survey that started by itself belongs to, as `YYYY-MM-DD`. */
    windowDay: text("window_day"),
    counts: text("counts", { mode: "json" }).$type<VulnerabilityCounts>().notNull(),
    newCount: integer("new_count").notNull().default(0),
    fixedCount: integer("fixed_count").notNull().default(0),
    targets: text("targets", { mode: "json" }).$type<WatchSurveyTarget[]>().notNull(),
    startedAt: millis("started_at").notNull(),
    finishedAt: millis("finished_at"),
  },
  (table) => [index("security_surveys_project_idx").on(table.projectName, table.startedAt)],
);

/**
 * What one scan, or one check of a box's packages, found on a service, compared with the result before
 * it. Every successful one counts, whoever started it, and each is numbered per service and source.
 */
export const securityResults = sqliteTable(
  "security_results",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    source: text("source", { enum: ["image", "dependencies"] }).notNull(),
    seq: integer("seq").notNull(),
    surveyId: text("survey_id"),
    actionId: text("action_id"),
    imageId: text("image_id"),
    databaseUpdatedAt: millis("database_updated_at"),
    counts: text("counts", { mode: "json" }).$type<VulnerabilityCounts>().notNull(),
    total: integer("total").notNull(),
    newCount: integer("new_count").notNull(),
    fixedCount: integer("fixed_count").notNull(),
    unchangedCount: integer("unchanged_count").notNull(),
    partial: integer("partial", { mode: "boolean" }).notNull().default(false),
    fingerprint: text("fingerprint").notNull(),
    createdAt: millis("created_at").notNull(),
  },
  (table) => [
    foreignKey({
      name: "security_results_service_fk",
      columns: [table.projectName, table.serviceName],
      foreignColumns: [services.projectName, services.name],
    }).onDelete("cascade"),
    uniqueIndex("security_results_seq_unique").on(
      table.projectName,
      table.serviceName,
      table.source,
      table.seq,
    ),
    index("security_results_action_idx").on(table.actionId),
    index("security_results_survey_idx").on(table.surveyId),
    index("security_results_created_idx").on(table.createdAt),
  ],
);

/**
 * One vulnerability of a service, from the result that found it (`first_seq`) to the first that no
 * longer did (`gone_seq`). A survey that finds the same as the one before writes nothing here.
 */
export const securityFindings = sqliteTable(
  "security_findings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    source: text("source", { enum: ["image", "dependencies"] }).notNull(),
    key: text("key").notNull(),
    advisory: text("advisory").notNull(),
    packageName: text("package_name").notNull(),
    installedVersion: text("installed_version").notNull(),
    location: text("location").notNull(),
    severity: text("severity").$type<VulnerabilitySeverity>().notNull(),
    fixedVersion: text("fixed_version"),
    title: text("title"),
    url: text("url"),
    firstSeq: integer("first_seq").notNull(),
    firstSeenAt: millis("first_seen_at").notNull(),
    goneSeq: integer("gone_seq"),
    goneAt: millis("gone_at"),
  },
  (table) => [
    foreignKey({
      name: "security_findings_service_fk",
      columns: [table.projectName, table.serviceName],
      foreignColumns: [services.projectName, services.name],
    }).onDelete("cascade"),
    index("security_findings_open_idx").on(table.projectName, table.serviceName, table.source, table.goneSeq),
    index("security_findings_key_idx").on(table.projectName, table.serviceName, table.key),
  ],
);

/** A false positive or an accepted risk on one vulnerability of a service, until its end date. */
export const securityExceptions = sqliteTable(
  "security_exceptions",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name").notNull(),
    serviceName: text("service_name").notNull(),
    source: text("source", { enum: ["image", "dependencies"] }).notNull(),
    key: text("key").notNull(),
    advisory: text("advisory").notNull(),
    packageName: text("package_name").notNull(),
    installedVersion: text("installed_version").notNull(),
    location: text("location").notNull(),
    kind: text("kind", { enum: ["false_positive", "accepted_risk"] }).notNull(),
    reason: text("reason").notNull(),
    author: text("author"),
    createdAt: millis("created_at").notNull(),
    endsAt: millis("ends_at").notNull(),
    /** When somebody ended it before its date. */
    endedAt: millis("ended_at"),
    /** When the end was announced, for a vulnerability still there. */
    announcedAt: millis("announced_at"),
  },
  (table) => [
    foreignKey({
      name: "security_exceptions_service_fk",
      columns: [table.projectName, table.serviceName],
      foreignColumns: [services.projectName, services.name],
    }).onDelete("cascade"),
    index("security_exceptions_key_idx").on(table.projectName, table.serviceName, table.key),
  ],
);

/** A vulnerability in what the watch has to say. */
export interface NewsFinding {
  key: string;
  advisory: string;
  packageName: string;
  installedVersion: string;
  fixedVersion: string | null;
  severity: VulnerabilitySeverity;
  /** An exception covered it. Only said to the panel by a node, which passes it on all the same. */
  excepted?: true;
}

/**
 * What the security watch has to say and has not said yet. A night of surveys makes one message: each
 * scan, check and survey leaves its part here, and the rows go once they are told. A node tells its panel,
 * which tells people: `counts_again` is only ever written on a node.
 */
export const securityNews = sqliteTable("security_news", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", {
    enum: ["new", "fixed", "counts_again", "scan_failed", "check_failed", "missed"],
  }).notNull(),
  projectName: text("project_name").notNull(),
  /** The service, as `shop/web`, or the branch, as `org/app@main`. Null for the project as a whole. */
  place: text("place"),
  findings: text("findings", { mode: "json" }).$type<NewsFinding[]>().notNull().default([]),
  /** Why it failed or did not run. */
  reason: text("reason"),
  /** The day of the window a survey did not run in, as `YYYY-MM-DD`. */
  windowDay: text("window_day"),
  createdAt: millis("created_at").notNull(),
});

/** Repository reads belong to an exact project, provider and branch. No service or workspace is needed. */
export const trackedSources = sqliteTable(
  "tracked_sources",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name")
      .notNull()
      .references(() => projects.name, { onDelete: "cascade" }),
    identity: text("identity").notNull(),
    spec: text("spec", { mode: "json" }).$type<BranchSpec>().notNull(),
    sealedToken: text("sealed_token"),
    inventory: text("inventory", { mode: "json" }).$type<InventoryPackage[]>().notNull(),
    findings: text("findings", { mode: "json" }).$type<PackageFinding[]>().notNull(),
    commit: text("commit_sha"),
    checkedAt: millis("checked_at"),
    error: text("error"),
  },
  (t) => [uniqueIndex("tracked_sources_identity").on(t.projectName, t.identity)],
);

export const eventSubscriptions = sqliteTable("event_subscriptions", {
  id: text("id").primaryKey(),
  projectName: text("project_name")
    .notNull()
    .references(() => projects.name, { onDelete: "cascade" }),
  spec: text("spec", { mode: "json" }).$type<EventSubscription>().notNull(),
  sealed: text("sealed").notNull(),
});
export const eventOutbox = sqliteTable(
  "event_outbox",
  {
    id: text("id").primaryKey(),
    subscriptionId: text("subscription_id")
      .notNull()
      .references(() => eventSubscriptions.id, { onDelete: "cascade" }),
    eventId: text("event_id").notNull(),
    event: text("event", { mode: "json" }).$type<MaintenanceEvent>().notNull(),
    attempts: integer("attempts").notNull().default(0),
    next: millis("next"),
    sentAt: millis("sent_at"),
    createdAt: millis("created_at").notNull(),
  },
  (t) => [index("events_due").on(t.next), uniqueIndex("events_once").on(t.subscriptionId, t.eventId)],
);
export const dependencyEvidence = sqliteTable(
  "dependency_evidence",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name")
      .notNull()
      .references(() => projects.name, { onDelete: "cascade" }),
    serviceName: text("service_name").notNull(),
    report: text("report", { mode: "json" }).$type<DependencyReport>().notNull(),
    createdAt: millis("created_at").notNull(),
  },
  (t) => [index("dependency_retention").on(t.createdAt)],
);
export const siteChecks = sqliteTable(
  "site_checks",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name")
      .notNull()
      .references(() => projects.name, { onDelete: "cascade" }),
    identity: text("identity").notNull(),
    baseline: integer("baseline", { mode: "boolean" }).notNull(),
    createdAt: millis("created_at").notNull(),
    report: text("report", { mode: "json" }).$type<CheckReport>().notNull(),
  },
  (t) => [index("checks_history").on(t.projectName, t.identity, t.baseline, t.createdAt)],
);
export const publicationGrants = sqliteTable("publication_grants", {
  sourceId: text("source_id")
    .primaryKey()
    .references(() => trackedSources.id, { onDelete: "cascade" }),
  spec: text("spec", { mode: "json" }).$type<PublicationGrant>().notNull(),
  sealed: text("sealed").notNull(),
  nonce: text("nonce").notNull(),
});
export const publicationPulls = sqliteTable(
  "publication_pulls",
  {
    projectName: text("project_name")
      .notNull()
      .references(() => projects.name, { onDelete: "cascade" }),
    advisory: text("advisory").notNull(),
    record: text("record", { mode: "json" }).$type<PullRecord>().notNull(),
  },
  (t) => [uniqueIndex("publication_per_advisory").on(t.projectName, t.advisory)],
);

export const scenarioRuns = sqliteTable(
  "scenario_runs",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name").notNull(),
    requestKey: text("request_key").notNull(),
    createdAt: millis("created_at").notNull(),
    finishedAt: millis("finished_at"),
    /** On whose behalf its steps are done: whoever asked for it, then whoever decided last that it goes on. */
    askedBy: text("asked_by", { mode: "json" }).$type<ActionSource>(),
    data: text("data", { mode: "json" }).$type<ScenarioRun>().notNull(),
  },
  (t) => [
    uniqueIndex("scenario_request").on(t.projectName, t.requestKey),
    index("scenario_retention").on(t.finishedAt),
  ],
);

export const branchInventories = sqliteTable(
  "branch_inventories",
  {
    sourceId: text("source_id")
      .notNull()
      .references(() => trackedSources.id, { onDelete: "cascade" }),
    commit: text("commit_sha").notNull(),
    checkedAt: millis("checked_at").notNull(),
    inventory: text("inventory", { mode: "json" }).$type<InventoryPackage[]>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.commit, t.sourceId] }),
    index("branch_inventory_expiry").on(t.checkedAt),
    index("branch_inventory_source").on(t.sourceId),
  ],
);

export const projectProfiles = sqliteTable("project_profiles", {
  projectName: text("project_name")
    .primaryKey()
    .references(() => projects.name, { onDelete: "cascade" }),
  profile: text("profile", { mode: "json" }).$type<PanelProfile>().notNull(),
  updatedAt: millis("updated_at").notNull(),
});
export const projectManifests = sqliteTable("project_manifests", {
  sourceId: text("source_id")
    .primaryKey()
    .references(() => trackedSources.id, { onDelete: "cascade" }),
  validated: text("validated", { mode: "json" }).$type<ValidatedManifest>().notNull(),
});

export const branchAudits = sqliteTable(
  "branch_audits",
  {
    id: text("id").primaryKey(),
    sourceId: text("source_id")
      .notNull()
      .references(() => trackedSources.id, { onDelete: "cascade" }),
    checkedAt: millis("checked_at").notNull(),
    result: text("result", { mode: "json" }).$type<BranchAudit>().notNull(),
  },
  (t) => [index("branch_audits_by_date").on(t.sourceId, t.checkedAt)],
);

export const branchExclusions = sqliteTable(
  "branch_exclusions",
  {
    id: text("id").primaryKey(),
    sourceId: text("source_id")
      .notNull()
      .references(() => trackedSources.id, { onDelete: "cascade" }),
    entry: text("entry", { mode: "json" }).$type<BranchException>().notNull(),
    endsAt: millis("ends_at").notNull(),
    announced: integer("announced", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [index("branch_exclusions_by_source").on(t.sourceId)],
);

export const maintenanceRecords = sqliteTable(
  "maintenance_records",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name")
      .notNull()
      .references(() => projects.name, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    data: text("data", { mode: "json" }).$type<unknown>().notNull(),
    createdAt: millis("created_at").notNull(),
  },
  (t) => [index("maintenance_history").on(t.projectName, t.kind, t.createdAt)],
);

/** A server this panel manages beside its own, over SSH. Its engine keeps everything about its services. */
export const nodes = sqliteTable(
  "nodes",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    /** Where it is, as people say it. */
    place: text("place"),
    /** Takes no new service. */
    closed: integer("closed", { mode: "boolean" }).notNull().default(false),
    /** Where the panel reaches it. Null until it was reached a first time or somebody set it. */
    address: text("address"),
    port: integer("port"),
    /** Where to look for it until one of these answers, the likeliest first. No port: the one it says. */
    candidates: text("candidates", { mode: "json" })
      .$type<Array<{ address: string; port: number | null }>>()
      .notNull()
      .default([]),
    /** The identities it gave when it was added, as `type base64`. Nothing else is ever accepted. */
    hostKeys: text("host_keys", { mode: "json" }).$type<string[]>().notNull().default([]),
    /** The command under way: its id is in the address, its secret signs the exchange. */
    joinId: text("join_id"),
    sealedJoin: text("sealed_join"),
    joinExpiresAt: millis("join_expires_at"),
    /** When that command had the node connected. From then on it brings in nobody else. */
    joinUsedAt: millis("join_used_at"),
    /** The server it is held by, the first that used it, as a digest of its identities. */
    joinServer: text("join_server"),
    /** What a person has to look at before the panel tries again. */
    blocked: text("blocked", { mode: "json" }).$type<NodeProblem | null>(),
    version: text("version"),
    /** The last version this panel asked it to go to, the Action it did so in and what stopped it. */
    updateTo: text("update_to"),
    updateAction: text("update_action"),
    updateStartedAt: millis("update_started_at"),
    updateError: text("update_error"),
    system: text("system", { mode: "json" }).$type<NodeSystem | null>(),
    /** What its proxy shows this panel's own, which passes on the visitors of sites whose names lead here. */
    relayCertificate: text("relay_certificate"),
    /**
     * How this panel's proxy gets to it: straight to its port 443, or through the panel's own link to it.
     * Null until one of them was seen to work.
     */
    relayWay: text("relay_way").$type<"direct" | "link" | null>(),
    /** The names of its sites lead straight to it, those to come included: its visitors don't pass by here. */
    directVisitors: integer("direct_visitors", { mode: "boolean" }).notNull().default(false),
    /** What the other servers know it by on the private network. Null for one that has no such network yet. */
    networkKey: text("network_key"),
    /** The UDP port they look for it on. Null for the usual one. */
    networkPort: integer("network_port"),
    /** How far into the node's own activity this panel has copied. */
    actionsSeq: integer("actions_seq").notNull().default(0),
    /** The GitHub account it was given the token of. Another one connected since is not given with it. */
    githubLogin: text("github_login"),
    /** The last time its engine answered, give or take a minute. */
    lastSeenAt: millis("last_seen_at"),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("nodes_name_unique").on(table.name),
    uniqueIndex("nodes_join_unique").on(table.joinId),
  ],
);

/** What a service answers to on its project's network, beside the names every service has. */
export interface ServiceEndpoint {
  /** Those of the services it is a copy of. */
  formerNames: string[];
  port: number | null;
}

/** Which node holds a service that isn't on this server, with what was last known of it. */
/** The projects that may be copied into sandboxes, as an administrator said, and what their copies are held to. */
export const sandboxModels = sqliteTable("sandbox_models", {
  projectName: text("project_name")
    .primaryKey()
    .references(() => projects.name, { onDelete: "cascade" }),
  /** For each service with no limit of its own. */
  memoryMb: integer("memory_mb").notNull(),
  cpus: real("cpus").notNull(),
  changedBy: text("changed_by"),
  changedAt: millis("changed_at").notNull(),
});

/**
 * Every sandbox there is, and for a while those there were. The project it is points here, and not the other way:
 * one made later under the same name is nobody's sandbox.
 */
export const sandboxes = sqliteTable(
  "sandboxes",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name").notNull(),
    model: text("model").notNull(),
    /** The key that asked for it, whose own it is. Null when a person did. */
    tokenId: text("token_id"),
    /** What to call whoever asked: the name of the key, or an account. */
    madeBy: text("made_by").notNull(),
    requestKey: text("request_key"),
    actionId: text("action_id"),
    /** Why it could not be made. */
    error: text("error"),
    createdAt: millis("created_at").notNull(),
    expiresAt: millis("expires_at").notNull(),
    /** When the last of it was gone. It counts among those there are until then. */
    endedAt: millis("ended_at"),
  },
  (table) => [uniqueIndex("sandboxes_request_idx").on(table.tokenId, table.requestKey)],
);

/** The same checks on several projects, one after the other, asked for once. */
export const series = sqliteTable("series", {
  id: text("id").primaryKey(),
  recipe: text("recipe", { mode: "json" }).$type<SeriesRecipe>().notNull(),
  state: text("state", { enum: seriesStates }).notNull(),
  /** What to call whoever asked: an account, or the name of an API key. */
  askedBy: text("asked_by").notNull(),
  /** The Action that runs it, or ran it last. */
  actionId: text("action_id"),
  createdAt: millis("created_at").notNull(),
  finishedAt: millis("finished_at"),
});

/** What came of a series on each of its projects. They are kept by name: the table outlives them. */
export const seriesRows = sqliteTable(
  "series_rows",
  {
    seriesId: text("series_id")
      .notNull()
      .references(() => series.id, { onDelete: "cascade" }),
    /** Its place in the recipe, which is the order they are taken in. */
    position: integer("position").notNull(),
    projectName: text("project_name").notNull(),
    state: text("state", { enum: seriesRowStates }).notNull(),
    doing: text("doing", { enum: seriesDoings }),
    /** The project that is its copy, as long as there is one. */
    copyName: text("copy_name"),
    /** When that copy was made: a project made later under the same name is somebody's. */
    copySince: millis("copy_since"),
    /** When the series has it go. A copy that goes at another time is one that somebody chose to keep. */
    copyUntil: millis("copy_until"),
    before: text("before", { mode: "json" }).$type<SeriesFinding[]>(),
    after: text("after", { mode: "json" }).$type<SeriesFinding[]>(),
    error: text("error"),
    startedAt: millis("started_at"),
    finishedAt: millis("finished_at"),
  },
  (table) => [primaryKey({ columns: [table.seriesId, table.position] })],
);

/**
 * What a service is for, as an administrator said of it, whichever server it runs on. It is known by its own id,
 * which goes with it to a new name, another project or another server, and is never given to another: one that
 * isn't in here has not been said, a copy of one that is included.
 */
export const serviceEnvironments = sqliteTable("service_environments", {
  serviceId: text("service_id").primaryKey(),
  /** The project it was in when somebody said so. */
  projectName: text("project_name").notNull(),
  environment: text("environment", { enum: ["staging", "production"] }).notNull(),
  changedBy: text("changed_by"),
  changedAt: millis("changed_at").notNull(),
});

/** Whether delivery pipelines may act in a project. In one that isn't in here, they may not. */
export const pipelineProjects = sqliteTable("pipeline_projects", {
  projectName: text("project_name")
    .primaryKey()
    .references(() => projects.name, { onDelete: "cascade" }),
  isOn: integer("is_on", { mode: "boolean" }).notNull(),
  /** Why the panel stopped them by itself, until somebody turns them on again. */
  stop: text("stop", { mode: "json" }).$type<PipelineStop | null>(),
  changedBy: text("changed_by"),
  changedAt: millis("changed_at").notNull(),
});

/** What became of what a pipeline asked for, in the words of a checked deployment. */
export type PipelineOutcome = Exclude<CheckedDeployStatus, "running">;

/** What delivery pipelines had done to a service, and what became of it. */
export const pipelineRequests = sqliteTable(
  "pipeline_requests",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name")
      .notNull()
      .references(() => projects.name, { onDelete: "cascade" }),
    serviceId: text("service_id").notNull(),
    serviceName: text("service_name").notNull(),
    kind: text("kind", { enum: ["deploy", "revert"] }).notNull(),
    tokenId: text("token_id").notNull(),
    tokenName: text("token_name").notNull(),
    /** The node it is done on. Null for this server. */
    nodeId: text("node_id"),
    /** The Action that does it, whose id a checked deployment shares. Null until the server has said it. */
    actionId: text("action_id"),
    /** What became of it. Null for as long as nobody knows. */
    outcome: text("outcome").$type<PipelineOutcome | null>(),
    askedAt: millis("asked_at").notNull(),
    endedAt: millis("ended_at"),
  },
  (table) => [
    index("pipeline_requests_project_idx").on(table.projectName, table.outcome),
    index("pipeline_requests_action_idx").on(table.actionId),
  ],
);

/**
 * What was asked for under a key somebody chose, and what it became. The same request sent again with the same
 * key is answered from here and starts nothing.
 */
export const requestKeys = sqliteTable(
  "request_keys",
  {
    projectName: text("project_name")
      .notNull()
      .references(() => projects.name, { onDelete: "cascade" }),
    key: text("key").notNull(),
    /** A digest of all that was asked, to tell another request that takes the same key. */
    print: text("print").notNull(),
    kind: text("kind", { enum: ["action", "build"] }).notNull(),
    /** The id of the Action or of the build it became. */
    subject: text("subject").notNull(),
    askedAt: millis("asked_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectName, table.key] }),
    index("request_keys_subject_idx").on(table.subject),
  ],
);

export const nodeServices = sqliteTable(
  "node_services",
  {
    projectName: text("project_name")
      .notNull()
      .references(() => projects.name, { onDelete: "cascade" }),
    name: text("name").notNull(),
    nodeId: text("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    /** The service's own id on its node, which outlives a rename. */
    serviceId: text("service_id"),
    summary: text("summary", { mode: "json" }).$type<ServiceSummary | null>(),
    /** What a deployment trigger or a push webhook names, to know which node it is for. */
    deployTokenHash: text("deploy_token_hash"),
    webhookId: text("webhook_id"),
    /** Whether what runs in it has the run of the node. */
    reachesServer: integer("reaches_server", { mode: "boolean" }).notNull().default(false),
    /** The addresses it answers on, as the node says. */
    routes: text("routes", { mode: "json" }).$type<ServiceRoute[]>().notNull().default([]),
    /** What it answers to among its project. Null when no name leads to it, or the node doesn't say. */
    endpoint: text("endpoint", { mode: "json" }).$type<ServiceEndpoint | null>(),
    /** Set while the service is being created: the name is taken, and nothing answers to it yet. */
    reservedAt: millis("reserved_at"),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectName, table.name] }),
    index("node_services_node_idx").on(table.nodeId),
    index("node_services_token_idx").on(table.deployTokenHash),
    index("node_services_webhook_idx").on(table.webhookId),
  ],
);

/**
 * The projects somebody brought to a node. It is told nothing of any other, and what it says of another is
 * not taken in: a project gives a server its variables and its people.
 */
export const nodeProjects = sqliteTable(
  "node_projects",
  {
    nodeId: text("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    projectName: text("project_name")
      .notNull()
      .references(() => projects.name, { onDelete: "cascade" }),
    /** False once nothing of it was left there. It takes somebody to bring it there again. */
    open: integer("open", { mode: "boolean" }).notNull().default(true),
    createdAt: millis("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.nodeId, table.projectName] })],
);

/** What a service asks for on one of its addresses before it lets anyone in: its own basic auth. */
export interface RouteBasicAuth {
  /** `name:hash`, as the proxy of its own server has them. */
  users: string[];
  /** This address asks for nothing. Those users get past the server's password there all the same. */
  spared?: boolean | undefined;
  /** The requests that go through without it. */
  exceptions?: Array<{ kind: "path" | "method"; value: string; path?: string | undefined }> | undefined;
}

/** One address a service answers on, whichever server it is on. */
export interface ServiceRoute {
  host: string;
  path: string;
  /** Every direct subdomain of `host` rather than `host` itself. */
  wildcard: boolean;
  https: boolean;
  /** The hostname its visitors are sent on to. Left out for one that leads to the service. */
  redirectTo?: string | null | undefined;
  /** Only said by a node to its panel, and never shown to anyone. Left out for one without users. */
  basicAuth?: RouteBasicAuth | null | undefined;
}

/**
 * Addresses of services of nodes whose names lead to this server: its proxy passes their visitors on to
 * the node. A service that moved keeps the addresses it had, and one that was given a name that leads
 * here is reached the same way.
 */
export const siteRelays = sqliteTable(
  "site_relays",
  {
    host: text("host").notNull(),
    path: text("path").notNull(),
    wildcard: integer("wildcard", { mode: "boolean" }).notNull().default(false),
    https: integer("https", { mode: "boolean" }).notNull().default(true),
    /** The service's own id, which outlives a rename and a move. */
    serviceId: text("service_id").notNull(),
    /** Who certifies the name here. Null means the default resolver. */
    certificateResolver: text("certificate_resolver"),
    /** It was this server's before the service went: it stays passed on wherever its name leads. */
    moved: integer("moved", { mode: "boolean" }).notNull().default(false),
    /** Its name leads to the node as well, which then needs a certificate of its own for it. */
    direct: integer("direct", { mode: "boolean" }).notNull().default(false),
    createdAt: millis("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.host, table.path, table.wildcard] }),
    index("site_relays_service_idx").on(table.serviceId),
  ],
);

/**
 * Names of sites of nodes that this panel sends straight to their server, or was told to leave alone. One
 * that never led anywhere but through here has no row.
 */
export const directNames = sqliteTable(
  "direct_names",
  {
    name: text("name").primaryKey(),
    nodeId: text("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    /** What somebody chose for this name alone. Null: it goes the way of its server. */
    choice: text("choice").$type<"direct" | "panel" | null>(),
    /** The DNS change that sent it there. Null while it comes through here. */
    changeId: text("change_id"),
    /** Why it did not go the last time. */
    problem: text("problem"),
    triedAt: millis("tried_at"),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [index("direct_names_node_idx").on(table.nodeId)],
);

/** What a move of a project still has to know of one of its services, should the panel stop halfway. */
export interface MovingService {
  id: string;
  name: string;
  /** Whether it ran before, and so has to run again wherever it ends up. */
  running: boolean;
}

/** An app that calls what moves, and where it runs: a node's identifier, or null for the panel's own server. */
export interface MovingUser {
  id: string;
  name: string;
  server: string | null;
  /** Whether it ran as it should. That one which didn't goes on not doing so is no reason to go back. */
  running: boolean;
}

/**
 * Services of a project on their way from one server to another. The row outlives the panel: a move that
 * was cut short is undone, or finished once the services had changed servers.
 */
export const projectMoves = sqliteTable(
  "project_moves",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name").notNull(),
    /** The nodes' identifiers. Null for the panel's own server. */
    fromNode: text("from_node"),
    toNode: text("to_node"),
    services: text("services", { mode: "json" }).$type<MovingService[]>().notNull().default([]),
    /** The one service that was asked for. Null when it was everything the project had there. */
    service: text("service"),
    /**
     * Apps that stay where they are and call what moves: stopped for the length of the copy, and taken off
     * this list one server at a time, once they run and are open to visitors again.
     */
    users: text("users", { mode: "json" }).$type<MovingUser[]>().notNull().default([]),
    /** Whether the private network of the project is only on for this move, and goes off if it is undone. */
    turnedNetworkOn: integer("turned_network_on", { mode: "boolean" }).notNull().default(false),
    /**
     * `prepare` while everything still runs, `copy` once it is stopped, `join` once it runs on the other
     * server and what stayed is put back to work with it. Then they count as the other server's, and it is
     * at `clear`, for what they leave behind. A move that goes back is at `discard` once they run again
     * where they were, for what was made of them on the other server, and at `restart` for whatever else
     * was stopped.
     */
    step: text("step", {
      enum: ["prepare", "copy", "join", "discard", "restart", "clear", "done", "undone"],
    }).notNull(),
    actionId: text("action_id"),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
    finishedAt: millis("finished_at"),
  },
  (table) => [index("project_moves_open_idx").on(table.finishedAt)],
);

/**
 * The addresses servers and services have on the private network. A number is given once and never again,
 * not even when its owner is gone: a server that comes back after weeks still holds what it was last told,
 * and must never find another service behind an address it knew.
 */
export const privateAddresses = sqliteTable(
  "private_addresses",
  {
    number: integer("number").primaryKey({ autoIncrement: true }),
    /** `main` for the panel's own server, or the id of a node or of a service. */
    owner: text("owner").notNull(),
    /** Of a service first heard of from a node: which one. */
    node: text("node"),
  },
  (table) => [uniqueIndex("private_addresses_owner_unique").on(table.owner)],
);

/**
 * What is wrong at this moment and has to be told, or was. A row goes when it is over, so what is told
 * twice is only what happened twice, a restart of the panel in between or not.
 */
export const alerts = sqliteTable("alerts", {
  /** What it is about, such as `service:shop/web`. */
  id: text("id").primaryKey(),
  since: millis("since").notNull(),
  /** Null until it has lasted long enough to be worth a word. */
  toldAt: millis("told_at"),
});

/** Certificates an administrator brought, which this server's proxy serves and nothing renews. */
export const importedCertificates = sqliteTable("imported_certificates", {
  id: text("id").primaryKey(),
  /** The certificate, then those that lead to its authority, in PEM. */
  chain: text("chain").notNull(),
  sealedKey: text("sealed_key").notNull(),
  /** The names it is for, its main one first. */
  names: text("names", { mode: "json" }).$type<string[]>().notNull(),
  notBefore: millis("not_before").notNull(),
  notAfter: millis("not_after").notNull(),
  createdAt: millis("created_at").notNull(),
  /** The email of whoever imported it. */
  createdBy: text("created_by"),
});

/**
 * Certificates the proxy of another server asked for, handed to this one so that it has them before the
 * names lead to it. It asks for its own in good time, and lets go of these then.
 */
export const handedCertificates = sqliteTable("handed_certificates", {
  id: text("id").primaryKey(),
  /** The certificate, then those that lead to its authority, in PEM. */
  chain: text("chain").notNull(),
  sealedKey: text("sealed_key").notNull(),
  /** The names it is for, its main one first. */
  names: text("names", { mode: "json" }).$type<string[]>().notNull(),
  notBefore: millis("not_before").notNull(),
  notAfter: millis("not_after").notNull(),
  takenAt: millis("taken_at").notNull(),
  /** When this server last asked for one of its own in its place. */
  askedAt: millis("asked_at"),
});

/** The backup destinations an administrator gave a node, which holds their credentials from then on. */
export const nodeDestinations = sqliteTable(
  "node_destinations",
  {
    nodeId: text("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    providerId: text("provider_id")
      .notNull()
      .references(() => storageProviders.id, { onDelete: "cascade" }),
  },
  (table) => [primaryKey({ columns: [table.nodeId, table.providerId] })],
);

/**
 * What CrowdSec would have blocked on this server, copied from it as it comes: it only keeps the last few
 * days itself. Gone once attacks are no longer watched for.
 */
export const attackAlerts = sqliteTable(
  "attack_alerts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** CrowdSec's own number, which starts again with it: the time tells two apart. */
    number: integer("number").notNull(),
    at: millis("at").notNull(),
    rule: text("rule").notNull(),
    address: text("address").notNull(),
    country: text("country"),
    network: text("network"),
    /** The sites it was after, by the name the proxy knows them by. */
    sites: text("sites", { mode: "json" }).$type<string[]>().notNull(),
    /** Some of what was asked for, without what followed the `?`. */
    paths: text("paths", { mode: "json" }).$type<string[]>().notNull(),
  },
  (table) => [
    uniqueIndex("attack_alerts_number_unique").on(table.number, table.at),
    index("attack_alerts_at_idx").on(table.at),
  ],
);

/** A registry the panel sends images to, or reads private ones from, and the account it uses there. */
export const imageDestinations = sqliteTable(
  "image_destinations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    /** `external` for one that runs elsewhere, whose address and account somebody typed. */
    kind: text("kind", { enum: ["external"] })
      .notNull()
      .default("external"),
    /** A host name, with its port when it isn't 443. `docker.io` for Docker Hub. */
    address: text("address").notNull(),
    username: text("username").notNull(),
    sealedPassword: text("sealed_password").notNull(),
    lastCheckAt: millis("last_check_at"),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [uniqueIndex("image_destinations_name_unique").on(table.name)],
);

/** What is known of a server's builder since it was last started. */
export interface ImageBuilderState {
  status: "idle" | "preparing" | "ready" | "failed";
  problem: ImageProblem | null;
  /** The version of BuildKit. */
  engine: string | null;
  platforms: ImageBuilderPlatform[];
  preparedAt: string | null;
}

/** The servers an administrator lets build images, and what their builder may take of them. */
export const imageBuilders = sqliteTable(
  "image_builders",
  {
    /** The id of the node, or `main` for the panel's own server. */
    id: text("id").primaryKey(),
    nodeId: text("node_id").references(() => nodes.id, { onDelete: "cascade" }),
    /** Builds the images that name no server. */
    isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
    cpus: real("cpus").notNull(),
    memoryMb: integer("memory_mb").notNull(),
    /** How many builds it runs at the same time. */
    atOnce: integer("at_once").notNull(),
    cacheGb: integer("cache_gb").notNull(),
    /** The registry tried first for what comes from Docker Hub. */
    mirrorId: text("mirror_id").references(() => imageDestinations.id, { onDelete: "set null" }),
    state: text("state", { mode: "json" }).$type<ImageBuilderState>().notNull(),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("image_builders_one_default").on(table.isDefault).where(sql`${table.isDefault} = 1`),
  ],
);

/** A rule as it is kept. Its arguments are sealed like the image's own. */
export interface StoredImageRule {
  id: string;
  on: ImageRefKind;
  pattern: string;
  tags: string[];
  dockerfile: string | null;
  context: string | null;
  stage: string | null;
  sealedArguments: string;
}

/** What a Git host calls when something is pushed. Its secret can't be hashed: each call is signed with it. */
export interface StoredImageSignal {
  sealedSecret: string;
  /** The repository it was made for: nothing else is heard through it. */
  repository: string;
  /** What GitHub calls it, when the panel put it there itself. */
  githubId: number | null;
  createdAt: string;
}

/** An image built from a repository and sent to registries. It runs nothing by itself. */
export const images = sqliteTable(
  "images",
  {
    id: text("id").primaryKey(),
    projectName: text("project_name")
      .notNull()
      .references(() => projects.name, { onDelete: "cascade" }),
    name: text("name").notNull(),
    source: text("source", { mode: "json" }).$type<ImageSource>().notNull(),
    /** Its deploy key, bound to the first repository it was used for. */
    sshKey: text("ssh_key", { mode: "json" }).$type<{
      sealedPrivateKey: string;
      publicKey: string;
      boundTo: string | null;
      createdAt: string;
    } | null>(),
    dockerfile: text("dockerfile").notNull(),
    context: text("context").notNull(),
    stage: text("stage").notNull().default(""),
    /** Build arguments, as sealed dotenv text. */
    sealedArguments: text("sealed_arguments").notNull().default(""),
    /** Build secrets, sealed one by one and only ever replaced. */
    secrets: text("secrets", { mode: "json" })
      .$type<Record<string, { sealed: string; updatedAt: string; tagsOnly: boolean }>>()
      .notNull()
      .default({}),
    platform: text("platform").$type<ImagePlatform>().notNull(),
    /** Null for whichever server is the default at the time. */
    builderId: text("builder_id").references(() => imageBuilders.id, { onDelete: "set null" }),
    /** The name of the server it was built on, once that one is gone. Nothing builds it until another is chosen. */
    lostServer: text("lost_server"),
    targets: text("targets", { mode: "json" })
      .$type<Array<{ destinationId: string; repository: string }>>()
      .notNull(),
    /** The other destinations whose private images it is built on. */
    reads: text("reads", { mode: "json" }).$type<string[]>().notNull().default([]),
    /** The addresses of the registries it takes images from, as its Dockerfile last said. */
    bases: text("bases", { mode: "json" }).$type<string[]>().notNull().default([]),
    rules: text("rules", { mode: "json" }).$type<StoredImageRule[]>().notNull().default([]),
    watch: integer("watch", { mode: "boolean" }).notNull().default(true),
    /** Names its signal in the address a Git host calls, and proves nothing. */
    signalId: text("signal_id"),
    signal: text("signal", { mode: "json" }).$type<StoredImageSignal | null>(),
    /** The repository whose branches and tags are known. Another one starts again from nothing. */
    knownRepository: text("known_repository"),
    watchedAt: millis("watched_at"),
    /** What kept the repository from being read the last time somebody or something tried. */
    repositoryProblem: text("repository_problem", { mode: "json" }).$type<ImageProblem | null>(),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("images_project_name_unique").on(table.projectName, table.name),
    uniqueIndex("images_signal_unique").on(table.signalId),
  ],
);

/** Where each branch and tag of an image's repository was at the last look, so that a push is seen once. */
export const imageKnownRefs = sqliteTable(
  "image_known_refs",
  {
    imageId: text("image_id")
      .notNull()
      .references(() => images.id, { onDelete: "cascade" }),
    kind: text("kind").$type<ImageRefKind>().notNull(),
    name: text("name").notNull(),
    commit: text("commit").notNull(),
    /** Where somebody moved a Git tag to since. It is told and never built: a version stays what it was. */
    movedTo: text("moved_to"),
  },
  (table) => [primaryKey({ columns: [table.imageId, table.kind, table.name] })],
);

/** Every build asked of an image: the queue while it waits, and its history from then on. */
export const imageBuilds = sqliteTable(
  "image_builds",
  {
    id: text("id").primaryKey(),
    imageId: text("image_id")
      .notNull()
      .references(() => images.id, { onDelete: "cascade" }),
    /** From 1, for each image. */
    number: integer("number").notNull(),
    /** Its place among the image's builds. One done again keeps the place of the first. */
    rank: integer("rank").notNull(),
    status: text("status", { enum: ["waiting", "running", "succeeded", "failed", "cancelled"] }).notNull(),
    trigger: text("trigger", { enum: ["manual", "push", "watch", "retry"] }).notNull(),
    actorEmail: text("actor_email"),
    origin: text("origin", { enum: ["session", "api_key", "trigger", "webhook", "system"] }).notNull(),
    originDetail: text("origin_detail"),
    /** The repository, as it was written then. */
    repository: text("repository").notNull(),
    refKind: text("ref_kind", { enum: ["branch", "tag", "commit"] }).notNull(),
    refName: text("ref_name").notNull(),
    commit: text("commit").notNull(),
    /** The rule whose recipe it follows. Null for the image's own. */
    ruleId: text("rule_id"),
    /** Somebody chose its names, in place of those of the rule. */
    chosen: integer("chosen", { mode: "boolean" }).notNull().default(false),
    dockerfile: text("dockerfile").notNull(),
    context: text("context").notNull(),
    stage: text("stage").notNull(),
    fresh: integer("fresh", { mode: "boolean" }).notNull().default(false),
    /** Takes over names a registry gives to an image this panel didn't build. */
    replace: integer("replace", { mode: "boolean" }).notNull().default(false),
    /** Only a delivery pipeline wants it: it goes when they are turned off before its turn. */
    pipeline: integer("pipeline", { mode: "boolean" }).notNull().default(false),
    names: text("names", { mode: "json" }).$type<ImageBuildName[]>().notNull(),
    /** Where it goes, by registry and repository. */
    repositories: text("repositories", { mode: "json" }).$type<string[]>().notNull(),
    platform: text("platform").$type<ImagePlatform>().notNull(),
    /** The builder that took it. Kept once the server may no longer build. */
    builderId: text("builder_id"),
    /** What that server was called. */
    server: text("server"),
    /** A digest of all that decides what is in the image, so that the same is not built twice. */
    contentKey: text("content_key"),
    digest: text("digest"),
    sizeBytes: integer("size_bytes"),
    /** The number of the build whose image it only gave names to. */
    reusedBuild: integer("reused_build"),
    /** How many times it was started: one that a restart cut is started once more. */
    attempts: integer("attempts").notNull().default(0),
    /** How many times it went back in line for something that was not its own doing. */
    returns: integer("returns").notNull().default(0),
    /** Nothing is built beside it: with others, it filled the server's disk. */
    alone: integer("alone", { mode: "boolean" }).notNull().default(false),
    problem: text("problem", { mode: "json" }).$type<ImageProblem | null>(),
    actionId: text("action_id"),
    requestedAt: millis("requested_at").notNull(),
    /** Its place in line: when it was asked for, or when it last went back behind the others. */
    queuedAt: millis("queued_at").notNull(),
    startedAt: millis("started_at"),
    finishedAt: millis("finished_at"),
  },
  (table) => [
    uniqueIndex("image_builds_number_unique").on(table.imageId, table.number),
    index("image_builds_open_idx").on(table.queuedAt).where(sql`${table.status} IN ('waiting', 'running')`),
    index("image_builds_content_idx").on(table.imageId, table.contentKey),
  ],
);

/** The names of an image as this panel last gave them. The registries are asked before any is given again. */
export const imageTags = sqliteTable(
  "image_tags",
  {
    imageId: text("image_id")
      .notNull()
      .references(() => images.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** False for a version, which is given once. */
    moves: integer("moves", { mode: "boolean" }).notNull(),
    /** The number of the build it leads to, and that build's place: a name never goes back to an older one. */
    build: integer("build").notNull(),
    rank: integer("rank").notNull(),
    digest: text("digest").notNull(),
    /** Who gave it by hand. Null when a build did. */
    actorEmail: text("actor_email"),
    updatedAt: millis("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.imageId, table.name] }),
    index("image_tags_updated_idx").on(table.imageId, table.updatedAt),
  ],
);

/**
 * What keeps several images from being built at once: a Git host, a registry or a server. Each is looked at
 * again now and then, and gone once it works.
 */
export const imageTroubles = sqliteTable(
  "image_troubles",
  {
    kind: text("kind", { enum: ["host", "registry", "server"] }).notNull(),
    /** The name of the host, or the id of the destination or of the builder. */
    subject: text("subject").notNull(),
    problem: text("problem", { mode: "json" }).$type<ImageProblem>().notNull(),
    since: millis("since").notNull(),
    /** How many times it was looked at in vain, and the last of them. */
    looks: integer("looks").notNull(),
    lookedAt: millis("looked_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.kind, table.subject] })],
);

/** What a person is told of a site somebody else runs, so that nobody hears the same thing twice. */
export interface OutsideTold {
  /** What was said not to be as expected, by its key, and how: a certificate is worth a word again as it ends. */
  broken: Record<string, string>;
  /** How many readings in a row found nothing out. */
  blind: number;
}

/** A site that runs elsewhere, which the panel looks at as a visitor does, and what is expected of it. */
export const outsideSites = sqliteTable(
  "outside_sites",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    host: text("host").notNull(),
    projectName: text("project_name").references(() => projects.name, { onDelete: "set null" }),
    reference: text("reference"),
    witness: text("witness").notNull(),
    expectations: text("expectations", { mode: "json" }).$type<OutsideExpectation[]>().notNull(),
    /** Null when it is only read on demand. */
    schedule: text("schedule"),
    notify: integer("notify", { mode: "boolean" }).notNull(),
    nextAt: millis("next_at"),
    told: text("told", { mode: "json" }).$type<OutsideTold>().notNull(),
    changedBy: text("changed_by"),
    changedAt: millis("changed_at").notNull(),
  },
  (table) => [
    uniqueIndex("outside_sites_name_idx").on(table.name),
    index("outside_sites_next_idx").on(table.nextAt),
  ],
);

/** What was found of one, for as long as it stayed the same: readings that agree are one row. */
export const outsideReadings = sqliteTable(
  "outside_readings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    siteId: text("site_id")
      .notNull()
      .references(() => outsideSites.id, { onDelete: "cascade" }),
    /** The first of them, and the last. */
    at: millis("at").notNull(),
    until: millis("until").notNull(),
    times: integer("times").notNull(),
    trigger: text("trigger", { enum: ["schedule", "asked"] }).notNull(),
    askedBy: text("asked_by"),
    verdict: text("verdict", { enum: ["held", "broken", "unmeasured"] }).notNull(),
    findings: text("findings", { mode: "json" }).$type<OutsideReading["findings"]>().notNull(),
  },
  (table) => [index("outside_readings_site_idx").on(table.siteId, table.id)],
);

/** What puts new versions of a site elsewhere online: the program on its own server, and what was heard of it. */
export const outsidePrograms = sqliteTable(
  "outside_programs",
  {
    siteId: text("site_id")
      .primaryKey()
      .references(() => outsideSites.id, { onDelete: "cascade" }),
    steps: text("steps", { mode: "json" }).$type<OutsideProgram["steps"]>().notNull(),
    versions: text("versions").notNull(),
    stepMinutes: integer("step_minutes").notNull(),
    settleMinutes: integer("settle_minutes").notNull(),
    /** As it was written then. The one over there has to be the same, to the letter. */
    text: text("text").notNull(),
    digest: text("digest").notNull(),
    keyHash: text("key_hash"),
    keyMadeAt: millis("key_made_at"),
    keyMadeBy: text("key_made_by"),
    seenAt: millis("seen_at"),
    seenDigest: text("seen_digest"),
    /** When it was last seen to ask from two servers. */
    seenTwiceAt: millis("seen_twice_at"),
    /** What its first step said last. */
    version: text("version"),
    versionAt: millis("version_at"),
    changedBy: text("changed_by").notNull(),
    changedAt: millis("changed_at").notNull(),
  },
  (table) => [uniqueIndex("outside_programs_key_idx").on(table.keyHash)],
);

/** One new version of a site elsewhere, or the way back from one. */
export const outsideDeliveries = sqliteTable(
  "outside_deliveries",
  {
    /** That of its Action. */
    id: text("id").primaryKey(),
    siteId: text("site_id")
      .notNull()
      .references(() => outsideSites.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["deliver", "back"] }).notNull(),
    version: text("version").notNull(),
    previous: text("previous"),
    /** The last line of what came before it, for whoever goes back. */
    saved: text("saved"),
    status: text("status", { enum: ["running", "delivered", "undone", "stopped", "stuck"] }).notNull(),
    reason: text("reason").$type<OutsideDelivery["reason"]>(),
    trouble: text("trouble").$type<OutsideDelivery["trouble"]>(),
    params: text("params", { mode: "json" }).$type<OutsideDelivery["params"]>().notNull(),
    /** What was as expected before, by its key: what the site is held against afterwards. */
    held: text("held", { mode: "json" }).$type<string[]>().notNull(),
    worse: text("worse", { mode: "json" }).$type<OutsideDelivery["worse"]>().notNull(),
    already: text("already", { mode: "json" }).$type<OutsideDelivery["already"]>().notNull(),
    steps: text("steps", { mode: "json" }).$type<OutsideDelivery["steps"]>().notNull(),
    note: text("note"),
    askedBy: text("asked_by").notNull(),
    at: millis("at").notNull(),
    endedAt: millis("ended_at"),
  },
  (table) => [index("outside_deliveries_site_idx").on(table.siteId, table.at)],
);

/** A version given to whoever runs a site elsewhere, for them to install: what they were told, and whether it is there. */
export const outsideHandovers = sqliteTable(
  "outside_handovers",
  {
    id: text("id").primaryKey(),
    siteId: text("site_id")
      .notNull()
      .references(() => outsideSites.id, { onDelete: "cascade" }),
    version: text("version").notNull(),
    brings: text("brings").notNull(),
    reference: text("reference"),
    steps: text("steps", { mode: "json" }).$type<OutsideHandover["steps"]>().notNull(),
    checks: text("checks", { mode: "json" }).$type<OutsideHandover["checks"]>().notNull(),
    back: text("back").notNull(),
    proofs: text("proofs", { mode: "json" }).$type<OutsideHandover["proofs"]>().notNull(),
    signs: text("signs", { mode: "json" }).$type<OutsideExpectation[]>().notNull(),
    /** Null while it is being written. */
    handedAt: millis("handed_at"),
    handedBy: text("handed_by"),
    seen: text("seen", { mode: "json" }).$type<OutsideHandover["seen"]>(),
    installedAt: millis("installed_at"),
    changedBy: text("changed_by").notNull(),
    changedAt: millis("changed_at").notNull(),
  },
  (table) => [index("outside_handovers_site_idx").on(table.siteId, table.handedAt)],
);

/** What the access log of a site elsewhere said of some days, in numbers. The log itself never comes here. */
export const outsideLogCounts = sqliteTable(
  "outside_log_counts",
  {
    /** That of its Action. */
    id: text("id").primaryKey(),
    siteId: text("site_id")
      .notNull()
      .references(() => outsideSites.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["running", "counted", "failed"] }).notNull(),
    reason: text("reason").$type<OutsideLogCount["reason"]>(),
    params: text("params", { mode: "json" }).$type<OutsideLogCount["params"]>().notNull(),
    /** The days, and what was counted of them. */
    asked: text("asked", { mode: "json" })
      .$type<Pick<OutsideLogCount, "from" | "until" | "dates" | "timeZone" | "except" | "agent" | "paths">>()
      .notNull(),
    note: text("note"),
    askedBy: text("asked_by").notNull(),
    at: millis("at").notNull(),
    endedAt: millis("ended_at"),
    numbers: text("numbers", { mode: "json" }).$type<OutsideLogCount["numbers"]>(),
  },
  (table) => [index("outside_log_counts_site_idx").on(table.siteId, table.at)],
);
