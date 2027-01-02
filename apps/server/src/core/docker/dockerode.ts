import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { basename, dirname, join, posix } from "node:path";
import type { Duplex, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import Dockerode from "dockerode";
import { ArchiveFilter } from "./archive-filter";
import {
  assertContainerRef,
  assertImageReference,
  assertNetworkName,
  assertServiceName,
  assertServiceSpec,
  assertVolumeName,
  type BuildCacheRecord,
  type ComposeContainerInfo,
  type ContainerEnd,
  type ContainerInfo,
  type ContainerWrites,
  type ContainerWritesOptions,
  type CopyIntoVolumeOptions,
  type CreateNetworkOptions,
  type CreateVolumeOptions,
  type DockerDriver,
  DockerDriverError,
  type EngineDiskUsage,
  type EngineEvent,
  type EngineEventOptions,
  type EngineInfo,
  type ExecOptions,
  type ExecSession,
  type ExecState,
  type ExecTarget,
  HELPER_LABEL,
  type HelperOptions,
  type HelperResult,
  type ImageContents,
  type ImageDetail,
  type ImageInfo,
  InvalidDockerInputError,
  type LogLine,
  type LogOptions,
  type NetworkEndpoint,
  type NetworkInfo,
  type NodeAvailability,
  type NodeInfo,
  type NodeState,
  OtherProcessorError,
  type PathInfo,
  type PipedHelperOptions,
  type PlainContainerInfo,
  type PlainContainerSpec,
  type PullOptions,
  type RegistryAuth,
  type RegistryOptions,
  type ServiceInfo,
  type SwarmContents,
  type SwarmInfo,
  type SwarmInitOptions,
  type SwarmServiceSpec,
  type SwarmState,
  type TaskAccess,
  type TaskInfo,
  type TaskState,
  type TaskStats,
  type VolumeInfo,
} from "./driver";
import { DockerLogParser } from "./log-parser";
import { eachOf } from "./long-list";

const DEFAULT_SOCKET = "/var/run/docker.sock";
const DEFAULT_TCP_PORT = 2375;
const DEFAULT_TAIL = 100;
const UPDATE_ATTEMPTS = 3;
const ENDED_POLL_MS = 100;
/** How long the output of a helper that ended may take to arrive. */
const HELPER_DRAIN_MS = 5000;

/**
 * What a plain container may keep of what it prints. The proxy writes a line for each request and is
 * replaced once in months, so without a limit its log alone ends up filling the server's disk.
 */
const PLAIN_CONTAINER_LOGS = { Type: "json-file", Config: { "max-size": "50m", "max-file": "5" } };
/** Docker's logging drivers that put no end to a log unless they are told to. */
const UNBOUNDED_LOG_DRIVERS = new Set(["", "json-file"]);

/** Set on every exec, and inherited by what it starts, so that the whole session can be found again. */
const EXEC_MARKER = "OPSIFIER_EXEC_ID";

/**
 * Runs inside the container to end one exec. Docker has no call for it, and the process IDs it reports
 * mean nothing in the container. `$1` is the marker's `NAME=value`, so nothing is interpolated here.
 */
const TERMINATE_SCRIPT = `
find_marked() {
  for dir in /proc/[0-9]*; do
    if { tr '\\0' '\\n' < "$dir/environ" | grep -qx "$1"; } 2>/dev/null; then
      echo "\${dir#/proc/}"
    fi
  done
}
pids=$(find_marked "$1")
[ -n "$pids" ] || exit 0
kill -HUP $pids 2>/dev/null
sleep 1
pids=$(find_marked "$1")
[ -n "$pids" ] || exit 0
kill -KILL $pids 2>/dev/null
exit 0
`;

interface RawService {
  ID: string;
  Version: { Index: number };
  CreatedAt: string;
  UpdatedAt: string;
  Spec: SwarmServiceSpec;
}

interface RawTask {
  ID: string;
  ServiceID: string;
  Slot?: number;
  NodeID?: string;
  DesiredState: TaskState;
  CreatedAt: string;
  UpdatedAt: string;
  Spec: {
    ContainerSpec?: {
      Image?: string;
      Mounts?: Array<{ Type?: string; Source?: string }>;
      CapabilityAdd?: string[] | null;
    };
    Resources?: { Limits?: { NanoCPUs?: number } };
  };
  Status: {
    Timestamp?: string;
    State: TaskState;
    Message?: string;
    Err?: string;
    ContainerStatus?: { ContainerID?: string };
  };
}

interface RawVolume {
  Name: string;
  Driver: string;
  Mountpoint: string;
  Labels: Record<string, string> | null;
  CreatedAt?: string;
  Options?: Record<string, string> | null;
}

interface RawNetwork {
  Id: string;
  Name: string;
  Driver: string;
  Scope: string;
  Attachable?: boolean;
  Internal?: boolean;
  Labels?: Record<string, string> | null;
  IPAM?: { Config?: Array<{ Subnet?: string }> | null } | null;
}

export interface RawNode {
  ID: string;
  Description?: {
    Hostname?: string;
    Platform?: { Architecture?: string; OS?: string };
    Resources?: { NanoCPUs?: number; MemoryBytes?: number };
    Engine?: { EngineVersion?: string };
  };
  Spec?: { Role?: string; Availability?: string };
  Status?: { State?: string; Addr?: string };
  ManagerStatus?: { Leader?: boolean; Addr?: string };
}

interface RawStats {
  cpu_stats?: {
    cpu_usage?: { total_usage?: number; percpu_usage?: number[] };
    system_cpu_usage?: number;
    online_cpus?: number;
  };
  precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
  memory_stats?: {
    usage?: number;
    limit?: number;
    stats?: { inactive_file?: number; total_inactive_file?: number };
  };
  networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>;
}

interface RawEngineInfo {
  ServerVersion?: string;
  OperatingSystem?: string;
  KernelVersion?: string;
  Architecture?: string;
  NCPU?: number;
  MemTotal?: number;
  DockerRootDir?: string;
  Swarm?: { LocalNodeState?: string; ControlAvailable?: boolean };
  Plugins?: { Network?: string[] | null; Volume?: string[] | null };
  DriverStatus?: [name: string, value: string][] | null;
  LiveRestoreEnabled?: boolean;
  SecurityOptions?: string[] | null;
}

interface RawEngineEvent {
  Type?: string;
  Action?: string;
  status?: string;
  id?: string;
  Actor?: { ID?: string; Attributes?: Record<string, string> };
  scope?: string;
  time?: number;
  timeNano?: number;
}

const toBuildCacheRecords = (raw: RawDiskUsage): BuildCacheRecord[] =>
  (raw.BuildCache ?? []).map((record) => ({
    id: record.ID,
    sizeBytes: record.Size ?? 0,
    inUse: record.InUse === true,
    shared: record.Shared === true,
    description: record.Description ?? "",
    createdAt: record.CreatedAt ?? null,
    lastUsedAt: record.LastUsedAt ?? null,
  }));

interface RawImageUsage {
  Id: string;
  Size?: number;
  /** -1 when the daemon did not add it up. */
  SharedSize?: number;
}

interface RawDiskUsage {
  LayersSize?: number;
  /** In both places as of Engine API 1.52, which does away with the first one day. */
  Images?: RawImageUsage[] | null;
  ImageUsage?: { Items?: RawImageUsage[] | null };
  Containers?: Array<{ SizeRw?: number }>;
  Volumes?: Array<{ UsageData?: { Size?: number } }>;
  BuildCache?: Array<{
    ID: string;
    Size?: number;
    InUse?: boolean;
    Shared?: boolean;
    Description?: string;
    CreatedAt?: string;
    LastUsedAt?: string;
  }>;
}

/** The parts of `GET /containers/{id}/json` a plain container is read from. */
interface RawContainerDetail {
  Id: string;
  Name?: string;
  RestartCount?: number;
  State?: {
    Status?: string;
    ExitCode?: number;
    StartedAt?: string;
    FinishedAt?: string;
    OOMKilled?: boolean;
    /** Its `Status` says nothing of a container that ended: Docker has them all unhealthy then. */
    Health?: { FailingStreak?: number } | null;
  };
  Config?: {
    Image?: string;
    Env?: string[] | null;
    Labels?: Record<string, string> | null;
    Healthcheck?: { Retries?: number } | null;
  };
  HostConfig?: {
    /** In bytes, and 0 without a limit. */
    Memory?: number;
    Mounts?: Array<{ Type?: string; Source: string; Target: string }> | null;
    PortBindings?: Record<string, unknown> | null;
    LogConfig?: { Type?: string; Config?: Record<string, string> | null };
  };
  NetworkSettings?: { Networks?: Record<string, { NetworkID?: string; IPAddress?: string }> | null };
}

/** How often a health check that doesn't say may fail in a row, for Docker. */
const HEALTH_RETRIES = 3;

/** The host ports a container publishes over one protocol. */
const publishedPorts = (raw: RawContainerDetail, protocol: "tcp" | "udp"): number[] =>
  Object.keys(raw.HostConfig?.PortBindings ?? {})
    .map((key) => key.split("/"))
    .filter(([, over = "tcp"]) => over === protocol)
    .map(([port]) => Number(port))
    .filter((port) => Number.isInteger(port));

interface DockerApiError {
  statusCode?: number;
  reason?: string;
  json?: { message?: string } | null;
  message?: string;
}

/** What sends each question of the library, which its types keep to itself. */
interface Sender {
  buildRequest: (options: object, ...rest: unknown[]) => void;
}

/**
 * Has a question that Docker sends to another address fail like any other. It does so with one about nothing,
 * `/containers//logs`, and the library would go there by itself: it takes the first word of that address for a
 * server's name, and nothing hears that there is no such server, which ends the panel.
 */
function stayWithDocker(sender: Sender): void {
  const send = sender.buildRequest.bind(sender);
  sender.buildRequest = (options, ...rest) => send({ ...options, maxRedirects: 0 }, ...rest);
}

/** The socket path wins over the host, and with neither set the local socket is used. */
function connectionOptions(options: { socketPath?: string; host?: string }): Dockerode.DockerOptions {
  if (options.socketPath !== undefined) {
    return { socketPath: options.socketPath };
  }
  if (options.host === undefined) {
    return { socketPath: DEFAULT_SOCKET };
  }
  let url: URL;
  try {
    url = new URL(options.host);
  } catch {
    throw new InvalidDockerInputError(`Invalid Docker host: ${JSON.stringify(options.host)}.`);
  }
  if (url.protocol === "unix:" && url.pathname !== "") {
    return { socketPath: url.pathname };
  }
  if (url.protocol === "tcp:" && url.hostname !== "") {
    return {
      host: url.hostname,
      port: url.port === "" ? DEFAULT_TCP_PORT : Number(url.port),
      protocol: "http",
    };
  }
  throw new InvalidDockerInputError(`Unsupported Docker host: ${JSON.stringify(options.host)}.`);
}

/** Streamed responses carry no parsed body, so Docker's reason is only in the error's message. */
function causeFromMessage(message: string | undefined): string | undefined {
  return message?.match(/^\(HTTP code \d+\) .*? - ([\s\S]*?)\s*$/)?.[1];
}

function toDriverError(what: string, error: unknown): DockerDriverError {
  if (error instanceof DockerDriverError) {
    return error;
  }
  const apiError = error as DockerApiError;
  const detail =
    apiError.json?.message ??
    causeFromMessage(apiError.message) ??
    apiError.reason ??
    apiError.message ??
    "unknown error";
  return new DockerDriverError(`${what}: ${detail}`, apiError.statusCode, { cause: error });
}

/** Docker has no plain words for an image that exists, and not for the processor of this server. */
function pullError(ref: string, error: DockerDriverError): DockerDriverError {
  const platform = /no matching manifest for ([\w/.-]+)/.exec(error.message)?.[1];
  return platform === undefined
    ? error
    : new OtherProcessorError(
        `The image ${ref} is not made for this server's processor (${platform}). Use one that is, or run it on a server with another processor.`,
        error.statusCode,
        { cause: error },
      );
}

/** What Docker says of a file it sends. */
interface PathStat {
  size: number;
  /** As Go has it, where the first bit is a folder's. */
  mode: number;
  mtime: string;
  /** Where a link leads in the end, inside the container. Empty for what is no link. */
  linkTarget?: string;
}

const statIn = (header: string | string[] | undefined): Partial<PathStat> =>
  typeof header === "string" ? (JSON.parse(Buffer.from(header, "base64").toString("utf8")) as PathStat) : {};

const FOLDER_MODE = 2 ** 31;

/** Where the container that fills a volume has it too, under a name of our choosing. */
const HOLDER_FOLDER = "/.opsifier-volume";

/** What Docker calls each way a path of a container differs from its image. */
const ADDED = 1;
const REMOVED = 2;

/** The name Docker makes up for a volume nobody named. */
const NAMELESS_VOLUME = /^[0-9a-f]{64}$/;

/** The folders an image keeps apart, as Docker mounts them: `/data/` is `/data`. */
const foldersApart = (volumes: object | null | undefined): string[] => [
  ...new Set(Object.keys(volumes ?? {}).map((folder) => posix.resolve("/", folder))),
];

/** Docker writes the zero time for what has not happened to a container. */
const timeOf = (time = ""): string | null => (time === "" || time.startsWith("0001-") ? null : time);

const TAR_BLOCK = 512;
/** Entries of a tar archive that say something of the next one, and are no file themselves. */
const TAR_ABOUT_NEXT = new Set(["x", "g", "L", "K"]);

/** How the first file of a tar archive begins. Null when the archive starts with anything but a file. */
async function firstFileOf(archive: AsyncIterable<Buffer>, bytes: number): Promise<Buffer | null> {
  let held = Buffer.alloc(0);
  let header = 0;
  for await (const chunk of archive) {
    held = Buffer.concat([held, chunk]);
    while (held.length >= header + TAR_BLOCK) {
      const size = Number.parseInt(held.toString("latin1", header + 124, header + 136), 8) || 0;
      const kind = String.fromCharCode(held[header + 156] ?? 0);
      const start = header + TAR_BLOCK;
      if (TAR_ABOUT_NEXT.has(kind)) {
        header = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
        continue;
      }
      if (kind !== "0" && kind !== "\0") {
        return null;
      }
      const end = start + Math.min(bytes, size);
      if (held.length < end) {
        break;
      }
      return held.subarray(start, end);
    }
  }
  return null;
}

/** What Docker said, whichever way the client reports it. */
function messageOf(error: unknown): string {
  return (error as DockerApiError).json?.message ?? (error as DockerApiError).message ?? "";
}

function isNotFound(error: unknown): boolean {
  return (error as DockerApiError).statusCode === 404;
}

function isUpdateConflict(error: unknown): boolean {
  const message = (error as DockerApiError).json?.message ?? (error as DockerApiError).message ?? "";
  return message.includes("update out of sequence");
}

function toServiceInfo(raw: RawService): ServiceInfo {
  return {
    id: raw.ID,
    name: raw.Spec.Name,
    version: raw.Version.Index,
    spec: raw.Spec,
    createdAt: raw.CreatedAt,
    updatedAt: raw.UpdatedAt,
  };
}

function toTaskInfo(raw: RawTask, serviceNames: ReadonlyMap<string, string>): TaskInfo {
  const nanoCpus = raw.Spec.Resources?.Limits?.NanoCPUs ?? 0;
  return {
    id: raw.ID,
    serviceId: raw.ServiceID,
    serviceName: serviceNames.get(raw.ServiceID) ?? "",
    slot: raw.Slot ?? null,
    nodeId: raw.NodeID ?? null,
    // Empty, and not missing, for a container that Docker could not even make.
    containerId: raw.Status.ContainerStatus?.ContainerID || null,
    image: raw.Spec.ContainerSpec?.Image ?? "",
    desiredState: raw.DesiredState,
    state: raw.Status.State,
    message: raw.Status.Message ?? "",
    error: raw.Status.Err ?? null,
    createdAt: raw.CreatedAt,
    updatedAt: raw.Status.Timestamp ?? raw.UpdatedAt,
    ...(nanoCpus > 0 ? { cpuLimitCores: nanoCpus / 1e9 } : {}),
  };
}

function toTaskAccess(raw: RawTask): TaskAccess {
  const container = raw.Spec.ContainerSpec;
  return {
    binds: (container?.Mounts ?? [])
      .filter((mount) => mount.Type === "bind" && typeof mount.Source === "string")
      .map((mount) => mount.Source as string),
    capabilityAdd: container?.CapabilityAdd ?? [],
  };
}

function toVolumeInfo(raw: RawVolume): VolumeInfo {
  return {
    name: raw.Name,
    driver: raw.Driver,
    mountpoint: raw.Mountpoint,
    labels: raw.Labels ?? {},
    createdAt: raw.CreatedAt ?? null,
    options: raw.Options ?? {},
  };
}

function toNetworkInfo(raw: RawNetwork): NetworkInfo {
  return {
    id: raw.Id,
    name: raw.Name,
    driver: raw.Driver,
    scope: raw.Scope,
    attachable: raw.Attachable === true,
    labels: raw.Labels ?? {},
    internal: raw.Internal === true,
    subnets: (raw.IPAM?.Config ?? []).flatMap((config) => config.Subnet ?? []),
  };
}

const NODE_STATES: readonly NodeState[] = ["ready", "down", "disconnected"];
const NODE_AVAILABILITIES: readonly NodeAvailability[] = ["active", "pause", "drain"];

/** Docker gives 0.0.0.0 for a node it reaches through its managers: the manager's address says more. */
function nodeAddress(raw: RawNode): string | null {
  const own = raw.Status?.Addr;
  if (own !== undefined && own !== "" && own !== "0.0.0.0") {
    return own;
  }
  const manager = raw.ManagerStatus?.Addr;
  if (manager === undefined || manager === "") {
    return null;
  }
  return manager.replace(/:\d+$/, "").replace(/^\[(.*)\]$/, "$1");
}

export function toNodeInfo(raw: RawNode): NodeInfo {
  const state = raw.Status?.State as NodeState | undefined;
  const availability = raw.Spec?.Availability as NodeAvailability | undefined;
  const nanoCpus = raw.Description?.Resources?.NanoCPUs;
  return {
    id: raw.ID,
    hostname: raw.Description?.Hostname ?? raw.ID.slice(0, 12),
    role: raw.Spec?.Role === "manager" ? "manager" : "worker",
    leader: raw.ManagerStatus?.Leader === true,
    state: state !== undefined && NODE_STATES.includes(state) ? state : "unknown",
    availability:
      availability !== undefined && NODE_AVAILABILITIES.includes(availability) ? availability : "active",
    address: nodeAddress(raw),
    engineVersion: raw.Description?.Engine?.EngineVersion ?? null,
    os: raw.Description?.Platform?.OS ?? null,
    architecture: raw.Description?.Platform?.Architecture ?? null,
    cpus: typeof nanoCpus === "number" ? nanoCpus / 1e9 : null,
    memoryBytes: raw.Description?.Resources?.MemoryBytes ?? null,
  };
}

const SWARM_SERVICE_ID_LABEL = "com.docker.swarm.service.id";
const COMPOSE_PROJECT_LABEL = "com.docker.compose.project";
const COMPOSE_SERVICE_LABEL = "com.docker.compose.service";
const COMPOSE_NUMBER_LABEL = "com.docker.compose.container-number";

function composeHealth(status: string): ComposeContainerInfo["health"] {
  if (status.includes("(unhealthy)")) {
    return "unhealthy";
  }
  if (status.includes("(health: starting)")) {
    return "starting";
  }
  return status.includes("(healthy)") ? "healthy" : null;
}

function toComposeContainer(container: Dockerode.ContainerInfo): ComposeContainerInfo {
  const labels = container.Labels ?? {};
  const status = container.Status ?? "";
  const exited = /\((\d+)\)/.exec(status);
  return {
    id: container.Id,
    name: (container.Names?.[0] ?? "").replace(/^\//, ""),
    image: container.Image ?? "",
    project: labels[COMPOSE_PROJECT_LABEL] ?? "",
    child: labels[COMPOSE_SERVICE_LABEL] ?? "",
    number: Number(labels[COMPOSE_NUMBER_LABEL] ?? "1") || 1,
    state: container.State ?? "",
    status,
    exitCode:
      container.State === "exited" || container.State === "restarting" ? Number(exited?.[1] ?? 0) : null,
    health: composeHealth(status),
    ports: (container.Ports ?? [])
      .filter((port) => port.PublicPort !== undefined && port.PublicPort !== 0)
      .map((port) => `${port.PublicPort}:${port.PrivatePort}/${port.Type}`),
    labels,
    networks: Object.keys(container.NetworkSettings?.Networks ?? {}),
    // What Docker mounted, however it was asked: `Binds` and `Mounts` alike end up here.
    binds: (container.Mounts ?? [])
      .filter((mount) => mount.Type === "bind")
      .map((mount) => ({ source: mount.Source, rw: mount.RW })),
    volumes: (container.Mounts ?? []).flatMap(({ Type, Name, Destination }) =>
      Type === "volume" && Name !== undefined ? [{ name: Name, target: Destination }] : [],
    ),
  };
}

/** The CPU a container used between Docker's two samples. Null when there was no pair to compare. */
function cpuPercentOf(raw: RawStats, cpus: number): number | null {
  const now = raw.cpu_stats;
  const before = raw.precpu_stats;
  if (
    now?.cpu_usage?.total_usage === undefined ||
    before?.cpu_usage?.total_usage === undefined ||
    now.system_cpu_usage === undefined ||
    before.system_cpu_usage === undefined
  ) {
    return null;
  }
  const used = now.cpu_usage.total_usage - before.cpu_usage.total_usage;
  const elapsed = now.system_cpu_usage - before.system_cpu_usage;
  if (elapsed <= 0 || used < 0) {
    return null;
  }
  return (used / elapsed) * cpus * 100;
}

function toTaskStats(
  task: Pick<TaskInfo, "id" | "slot" | "cpuLimitCores">,
  containerId: string,
  raw: RawStats,
): TaskStats {
  const cpu = raw.cpu_stats;
  const cores = cpu?.online_cpus ?? cpu?.cpu_usage?.percpu_usage?.length ?? null;
  const capacity = task.cpuLimitCores ?? cores;
  const memory = raw.memory_stats;
  const inactive = memory?.stats?.inactive_file ?? memory?.stats?.total_inactive_file ?? 0;
  const networks = raw.networks === undefined ? null : Object.values(raw.networks);

  return {
    taskId: task.id,
    slot: task.slot,
    containerId,
    cpuPercent: cpuPercentOf(raw, cores ?? 1),
    cpuCapacityPercent: capacity === null ? null : capacity * 100,
    memoryUsedBytes: memory?.usage === undefined ? null : Math.max(0, memory.usage - inactive),
    memoryLimitBytes: memory?.limit ?? null,
    networkRxBytes: networks?.reduce((sum, network) => sum + (network.rx_bytes ?? 0), 0) ?? null,
    networkTxBytes: networks?.reduce((sum, network) => sum + (network.tx_bytes ?? 0), 0) ?? null,
    readAt: new Date().toISOString(),
  };
}

/** Talks to the Docker Engine API over its Unix socket. */
export class DockerodeDriver implements DockerDriver {
  readonly kind = "dockerode";

  private readonly docker: Dockerode;

  constructor(options: { socketPath?: string; host?: string } = {}) {
    this.docker = new Dockerode(connectionOptions(options));
    stayWithDocker(this.docker.modem as unknown as Sender);
  }

  async ping(): Promise<void> {
    await this.call("ping", () => this.docker.ping());
  }

  async swarmInfo(): Promise<SwarmInfo> {
    const info = await this.call("swarm info", () => this.docker.info());
    const swarm = (info as { Swarm?: Record<string, unknown> }).Swarm ?? {};
    const nodeId = typeof swarm.NodeID === "string" && swarm.NodeID !== "" ? swarm.NodeID : null;
    const nodeAddr = typeof swarm.NodeAddr === "string" && swarm.NodeAddr !== "" ? swarm.NodeAddr : null;
    return {
      state: (swarm.LocalNodeState as SwarmState | undefined) ?? "inactive",
      nodeId,
      nodeAddr,
      isManager: swarm.ControlAvailable === true,
    };
  }

  async listNodes(): Promise<NodeInfo[]> {
    const nodes = await this.call("list nodes", () => this.docker.listNodes());
    return (nodes as unknown as RawNode[]).map(toNodeInfo);
  }

  async swarmInit(options: SwarmInitOptions): Promise<{ nodeId: string }> {
    if (options.advertiseAddr !== undefined && isIP(options.advertiseAddr) === 0) {
      throw new InvalidDockerInputError(
        `Invalid advertise address: ${JSON.stringify(options.advertiseAddr)}.`,
      );
    }
    const nodeId = await this.call("swarm init", () =>
      this.docker.swarmInit({
        ListenAddr: options.listenAddr ?? "0.0.0.0:2377",
        ...(options.advertiseAddr === undefined ? {} : { AdvertiseAddr: options.advertiseAddr }),
      }),
    );
    return { nodeId: String(nodeId) };
  }

  async swarmLeave(options: { force?: boolean } = {}): Promise<void> {
    await this.call("swarm leave", () => this.docker.swarmLeave({ force: options.force === true }));
  }

  async swarmContents(): Promise<SwarmContents> {
    const [nodes, secrets, configs] = await Promise.all([
      this.call("list nodes", () => this.docker.listNodes()),
      this.call("list secrets", () => this.docker.listSecrets()),
      this.call("list configs", () => this.docker.listConfigs()),
    ]);
    return { nodes: nodes.length, secrets: secrets.length, configs: configs.length };
  }

  async listNetworks(): Promise<NetworkInfo[]> {
    const networks = await this.call("list networks", () => this.docker.listNetworks());
    return (networks as unknown as RawNetwork[]).map(toNetworkInfo);
  }

  async inspectNetwork(name: string): Promise<NetworkInfo | null> {
    assertNetworkName(name);
    return this.orNull("inspect network", async () => {
      const raw = await this.docker.getNetwork(name).inspect();
      return toNetworkInfo(raw as unknown as RawNetwork);
    });
  }

  async createNetwork(options: CreateNetworkOptions): Promise<NetworkInfo> {
    assertNetworkName(options.name);
    return this.call("create network", async () => {
      const network = await this.docker.createNetwork({
        Name: options.name,
        Driver: options.driver ?? "overlay",
        Attachable: options.attachable ?? false,
        Internal: options.internal ?? false,
        Labels: options.labels ?? {},
        CheckDuplicate: true,
        ...(options.addresses === undefined
          ? {}
          : {
              IPAM: {
                Config: [{ Subnet: options.addresses.subnet, IPRange: options.addresses.range }],
              },
            }),
      });
      return toNetworkInfo((await network.inspect()) as unknown as RawNetwork);
    });
  }

  async removeNetwork(name: string): Promise<void> {
    assertNetworkName(name);
    await this.ignoringNotFound("remove network", () => this.docker.getNetwork(name).remove());
  }

  async listServices(): Promise<ServiceInfo[]> {
    const services = await this.call("list services", () => this.docker.listServices());
    return (services as unknown as RawService[]).map(toServiceInfo);
  }

  async inspectService(name: string): Promise<ServiceInfo | null> {
    assertServiceName(name);
    return this.orNull("inspect service", async () =>
      toServiceInfo((await this.docker.getService(name).inspect()) as RawService),
    );
  }

  async createService(spec: SwarmServiceSpec, options: RegistryOptions = {}): Promise<ServiceInfo> {
    assertServiceSpec(spec);
    return this.call("create service", async () => {
      // Without an explicit first argument dockerode sends the whole spec as the auth header.
      const service = await this.docker.createService(
        (options.registryAuth ?? undefined) as Dockerode.AuthConfig,
        spec as unknown as Dockerode.ServiceSpec,
      );
      return toServiceInfo((await service.inspect()) as RawService);
    });
  }

  async updateService(
    name: string,
    spec: SwarmServiceSpec,
    options: RegistryOptions = {},
  ): Promise<ServiceInfo> {
    assertServiceName(name);
    assertServiceSpec(spec);
    if (spec.Name !== name) {
      throw new InvalidDockerInputError("A service cannot be renamed.");
    }

    const service = this.docker.getService(name);
    for (let attempt = 1; ; attempt += 1) {
      try {
        const current = (await service.inspect()) as RawService;
        await service.update({
          // Docker keeps the identity it had when none comes along, so an empty one is what says nobody.
          authconfig: options.registryAuth === null ? {} : options.registryAuth,
          _query: { version: current.Version.Index },
          _body: spec,
        });
        return toServiceInfo((await service.inspect()) as RawService);
      } catch (error) {
        // Swarm rejects a stale version when something else updated the service in between.
        if (attempt >= UPDATE_ATTEMPTS || !isUpdateConflict(error)) {
          throw toDriverError("update service", error);
        }
      }
    }
  }

  async removeService(name: string): Promise<void> {
    assertServiceName(name);
    await this.ignoringNotFound("remove service", () => this.docker.getService(name).remove());
  }

  async listTasks(filter: { service?: string } = {}): Promise<TaskInfo[]> {
    if (filter.service !== undefined) {
      assertServiceName(filter.service);
    }
    // Docker answers 404 when the filter names a service it does not know.
    const tasks = await this.orNull("list tasks", async () => {
      const [tasks, services] = await Promise.all([
        this.docker.listTasks(filter.service === undefined ? {} : { filters: { service: [filter.service] } }),
        this.docker.listServices(),
      ]);
      const names = new Map(
        (services as unknown as RawService[]).map((service) => [service.ID, service.Spec.Name]),
      );
      return (tasks as RawTask[]).map((task) => toTaskInfo(task, names));
    });
    return tasks ?? [];
  }

  async taskAccess(taskId: string): Promise<TaskAccess | null> {
    return this.orNull("inspect task", async () =>
      toTaskAccess((await this.docker.getTask(taskId).inspect()) as RawTask),
    );
  }

  async *serviceLogs(name: string, options: LogOptions = {}): AsyncGenerator<LogLine> {
    assertServiceName(name);
    if (options.follow === true) {
      yield* this.readLogs("service logs", options, (request) => this.docker.getService(name).logs(request));
      return;
    }
    // Asked for the service as a whole, Docker mixes what its containers said. With some hundreds of lines in
    // more than one of them it leaves a part out, and never ends its answer.
    const containers = await this.call("service logs", async () => {
      const { ID } = (await this.docker.getService(name).inspect()) as RawService;
      return this.docker.listContainers({
        all: true,
        filters: { label: [`${SWARM_SERVICE_ID_LABEL}=${ID}`] },
      });
    });
    for (const { Id } of containers.toSorted((one, other) => other.Created - one.Created)) {
      try {
        yield* this.containerLogs(Id, options);
      } catch (error) {
        // One that has stopped can be cleaned up in the middle of this.
        if (!(error instanceof DockerDriverError && error.statusCode === 404)) {
          throw error;
        }
      }
    }
  }

  async *containerLogs(id: string, options: LogOptions = {}): AsyncGenerator<LogLine> {
    yield* this.readLogs("container logs", options, (request) =>
      this.docker.getContainer(id).logs(request as Dockerode.ContainerLogsOptions & { follow: true }),
    );
  }

  private async *readLogs(
    what: string,
    options: LogOptions,
    open: (request: Dockerode.ContainerLogsOptions) => Promise<unknown>,
  ): AsyncGenerator<LogLine> {
    const timestamps = options.timestamps === true;
    const parser = new DockerLogParser({ timestamps, maxLineChars: options.maxLineChars });

    let source: unknown;
    try {
      // `_query` keeps the signal out of the URL Docker receives. The outer `follow` asks dockerode
      // for a stream even for a one-off read, so that a large log is never held in memory whole.
      source = await open({
        follow: true,
        abortSignal: options.signal,
        _query: {
          stdout: true,
          stderr: true,
          follow: options.follow === true,
          tail: options.tail ?? DEFAULT_TAIL,
          since: options.since ?? 0,
          timestamps,
        },
      } as unknown as Dockerode.ContainerLogsOptions);
    } catch (error) {
      if (options.signal?.aborted === true) {
        return;
      }
      throw toDriverError(what, error);
    }

    // Without `follow` Docker answers in one response: a Buffer, or JSON if the text parsed as such.
    if (!isReadable(source)) {
      const chunk = Buffer.isBuffer(source) ? source : Buffer.from(JSON.stringify(source));
      yield* parser.push(chunk);
      yield* parser.flush();
      return;
    }

    try {
      for await (const chunk of source) {
        yield* parser.push(chunk as Buffer);
      }
      yield* parser.flush();
    } catch (error) {
      if (options.signal?.aborted === true) {
        return;
      }
      throw toDriverError(what, error);
    } finally {
      source.destroy();
    }
  }

  async execAttach(options: ExecOptions): Promise<ExecSession> {
    assertServiceName(options.service);
    return this.call("exec", async () => {
      const containerId = options.containerId ?? (await this.runningTaskContainer(options));

      const tty = options.tty ?? true;
      const container = this.docker.getContainer(containerId);
      const marker = `${EXEC_MARKER}=${options.marker ?? randomBytes(16).toString("hex")}`;
      const exec = await container.exec({
        Cmd: options.command,
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: tty,
        Env: [...(options.env ?? []), marker],
        User: options.user,
        WorkingDir: options.workingDir,
      });
      const stream = (await exec.start({
        hijack: true,
        stdin: true,
        Tty: tty,
        ...(options.consoleSize === undefined
          ? {}
          : { ConsoleSize: [options.consoleSize.rows, options.consoleSize.columns] }),
      })) as Duplex;
      const closed = new Promise<void>((resolve) => stream.once("close", () => resolve()));
      stream.once("end", () => {
        if (stream.writableLength > 0) {
          void closeOnceEnded(stream, exec);
        }
      });

      return {
        id: exec.id,
        stream,
        resize: async (columns, rows) => {
          await exec.resize({ w: columns, h: rows });
        },
        exited: async () => {
          await closed;
          const inspected = await exec.inspect();
          return inspected.ExitCode ?? null;
        },
        terminate: async () => {
          stream.destroy();
          // Best effort: the container may have gone away, which ended the session anyway.
          await this.runTerminateScript(container, marker, options.user);
        },
      };
    });
  }

  async terminateExec(options: ExecTarget & { marker: string }): Promise<void> {
    assertServiceName(options.service);
    await this.call("end exec", async () => {
      const containerId = options.containerId ?? (await this.taskContainerOrNull(options));
      if (containerId === null) {
        return;
      }
      try {
        await this.runTerminateScript(
          this.docker.getContainer(containerId),
          `${EXEC_MARKER}=${options.marker}`,
        );
      } catch (error) {
        // Gone or stopped: whatever it held went with it.
        if (!isNotFound(error) && (error as DockerApiError).statusCode !== 409) {
          throw error;
        }
      }
    });
  }

  async inspectExec(id: string): Promise<ExecState | null> {
    return this.orNull("inspect exec", async () => {
      const inspected = await this.docker.getExec(id).inspect();
      return { running: inspected.Running === true, exitCode: inspected.ExitCode ?? null };
    });
  }

  /** `user` is the one the process was given: no other but root can find it, or end it. */
  private async runTerminateScript(
    container: Dockerode.Container,
    marker: string,
    user?: string,
  ): Promise<void> {
    const killer = await container.exec({
      Cmd: ["/bin/sh", "-c", TERMINATE_SCRIPT, "opsifier-terminate", marker],
      User: user,
      AttachStdout: false,
      AttachStderr: false,
    });
    await killer.start({ Detach: true });
  }

  async listVolumes(): Promise<VolumeInfo[]> {
    const result = await this.call("list volumes", () => this.docker.listVolumes());
    return (result.Volumes as unknown as RawVolume[]).map(toVolumeInfo);
  }

  async inspectVolume(name: string): Promise<VolumeInfo | null> {
    assertVolumeName(name);
    return this.orNull("inspect volume", async () =>
      toVolumeInfo((await this.docker.getVolume(name).inspect()) as unknown as RawVolume),
    );
  }

  async createVolume(options: CreateVolumeOptions): Promise<VolumeInfo> {
    assertVolumeName(options.name);
    return this.call("create volume", async () => {
      const volume = await this.docker.createVolume({
        Name: options.name,
        Driver: options.driver ?? "local",
        DriverOpts: options.driverOptions ?? {},
        Labels: options.labels ?? {},
      });
      return toVolumeInfo((await volume.inspect()) as unknown as RawVolume);
    });
  }

  async removeVolume(name: string, options: { force?: boolean } = {}): Promise<void> {
    assertVolumeName(name);
    // dockerode's Volume#remove sends no query string: the modem only adds one to a path holding "?".
    await this.ignoringNotFound("remove volume", () =>
      this.dial({
        path: `/volumes/${name}?`,
        method: "DELETE",
        statusCodes: { 204: true, 404: "no such volume", 409: "conflict", 500: "server error" },
        options: { force: options.force === true },
      }),
    );
  }

  async inspectImage(ref: string): Promise<ImageDetail | null> {
    assertImageReference(ref);
    return this.orNull("inspect image", async () => {
      const image = await this.docker.getImage(ref).inspect();
      return {
        id: image.Id,
        digests: image.RepoDigests ?? [],
        sizeBytes: image.Size,
        labels: image.Config?.Labels ?? {},
        user: image.Config?.User ?? "",
        architecture: image.Architecture || null,
        dataFolders: foldersApart(image.Config?.Volumes),
      };
    });
  }

  async readImage<T>(
    ref: string,
    read: (image: ImageContents) => Promise<T>,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<T> {
    assertImageReference(ref);
    signal?.throwIfAborted();
    const { Config: config } = await this.call("inspect image", () => this.docker.getImage(ref).inspect());
    const container = await this.call("read image", () =>
      this.docker.createContainer({
        Image: ref,
        // Asked for by Docker, and never run.
        Entrypoint: ["-"],
        Cmd: [],
        Healthcheck: { Test: ["NONE"] },
        Labels: { [HELPER_LABEL]: "true" },
        HostConfig: {
          NetworkMode: "none",
          // Otherwise each volume the image declares would be made, and filled with what the image has there.
          Mounts: Object.keys(config?.Volumes ?? {}).map((path) => ({
            Type: "tmpfs" as const,
            Source: "",
            Target: path,
          })),
        },
      }),
    );
    const head: ImageContents["head"] = async (path, bytes) => {
      let at = path;
      // Docker follows every link itself: what it answers for the first is no link any more.
      for (let asked = 0; asked < 2; asked += 1) {
        signal?.throwIfAborted();
        const archive = (await this.orNull("read image", () =>
          container.getArchive({ path: at, abortSignal: signal, _query: { path: at } } as { path: string }),
        )) as (Readable & { headers?: Record<string, string | undefined> }) | null;
        if (archive === null) {
          return null;
        }
        try {
          const stat = archive.headers?.["x-docker-container-path-stat"];
          const { linkTarget = "" } = statIn(stat);
          if (linkTarget === "") {
            return await firstFileOf(archive, bytes);
          }
          at = linkTarget;
        } finally {
          archive.destroy();
        }
      }
      return null;
    };
    try {
      return await read({
        argv: [config?.Entrypoint ?? [], config?.Cmd ?? []].flat(),
        env: config?.Env ?? [],
        directory: config?.WorkingDir || "/",
        head,
      });
    } finally {
      await container.remove({ force: true, v: true }).catch(() => undefined);
    }
  }

  async publishedPlatforms(
    ref: string,
    { registryAuth, signal }: { registryAuth?: RegistryAuth; signal?: AbortSignal } = {},
  ): Promise<string[]> {
    assertImageReference(ref);
    const { Platforms: platforms } = (await this.call("ask the registry", () =>
      this.dial({
        path: `/distribution/${ref}/json`,
        method: "GET",
        authconfig: registryAuth,
        abortSignal: signal,
        statusCodes: {
          200: true,
          401: "authentication failed",
          403: "access denied",
          404: "not found",
          500: "server error",
        },
      } as Parameters<Dockerode["modem"]["dial"]>[0]),
    )) as { Platforms?: Array<{ architecture?: string; os?: string }> | null };
    // An image can also list what it was built with, under a processor that isn't one.
    return [
      ...new Set(
        (platforms ?? [])
          .filter(({ os, architecture }) => os === "linux" && architecture !== undefined)
          .map(({ os, architecture }) => `${os}/${architecture}`),
      ),
    ];
  }

  async imageOrigins(id: string): Promise<string[]> {
    assertImageReference(id);
    const image = await this.orNull("inspect image", () => this.docker.getImage(id).inspect());
    const identity = (image as { Identity?: { Pull?: Array<{ Repository?: string }> } | null } | null)
      ?.Identity;
    if (identity != null) {
      return (identity.Pull ?? []).flatMap(({ Repository }) => Repository ?? []);
    }
    const digests = image?.RepoDigests ?? [];
    // The containerd store makes digests up for local builds too, so without an identity it says nothing.
    if (digests.length === 0 || (await this.storesInContainerd())) {
      return [];
    }
    return digests.map((digest) => digest.split("@", 1)[0] as string);
  }

  /** Asked once: Docker only changes its image store by restarting, and the panel restarts with it. */
  private containerdStore: Promise<boolean> | undefined;

  private storesInContainerd(): Promise<boolean> {
    this.containerdStore ??= this.engineInfo().then(
      ({ containerdImages }) => containerdImages,
      (error: unknown) => {
        this.containerdStore = undefined;
        throw error;
      },
    );
    return this.containerdStore;
  }

  async tagImage(ref: string, target: string): Promise<void> {
    assertImageReference(ref);
    assertImageReference(target);
    const separator = target.lastIndexOf(":");
    await this.call("tag image", () =>
      this.docker.getImage(ref).tag({ repo: target.slice(0, separator), tag: target.slice(separator + 1) }),
    );
  }

  async imageExposedPorts(ref: string): Promise<number[]> {
    assertImageReference(ref);
    const image = await this.orNull("inspect image", () => this.docker.getImage(ref).inspect());
    return Object.keys(image?.Config?.ExposedPorts ?? {})
      .filter((port) => port.endsWith("/tcp"))
      .map((port) => Number.parseInt(port, 10))
      .filter((port) => Number.isInteger(port) && port >= 1 && port <= 65535)
      .sort((a, b) => a - b);
  }

  async pullImage(ref: string, options: PullOptions = {}): Promise<void> {
    assertImageReference(ref);
    options.signal?.throwIfAborted();

    const stream = await this.call("pull image", () =>
      (
        this.docker.pull as unknown as (
          repoTag: string,
          options: { platform?: string },
          callback: undefined,
          auth?: unknown,
        ) => Promise<Readable>
      ).call(
        this.docker,
        ref,
        options.platform === undefined ? {} : { platform: options.platform },
        undefined,
        options.registryAuth,
      ),
    ).catch((error: DockerDriverError) => {
      throw pullError(ref, error);
    });

    const abort = () => stream.destroy(options.signal?.reason as Error | undefined);
    options.signal?.addEventListener("abort", abort, { once: true });
    try {
      let pending = "";
      for await (const chunk of stream) {
        pending += (chunk as Buffer).toString("utf8");
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          this.reportPullLine(line, options);
        }
      }
      this.reportPullLine(pending, options);
    } catch (error) {
      options.signal?.throwIfAborted();
      throw pullError(ref, toDriverError("pull image", error));
    } finally {
      options.signal?.removeEventListener("abort", abort);
    }
    options.signal?.throwIfAborted();
  }

  async listComposeContainers(project?: string): Promise<ComposeContainerInfo[]> {
    if (project !== undefined) {
      assertServiceName(project);
    }
    const containers = await this.call("list compose containers", () =>
      this.docker.listContainers({
        all: true,
        filters: {
          label: [project === undefined ? COMPOSE_PROJECT_LABEL : `${COMPOSE_PROJECT_LABEL}=${project}`],
        },
      }),
    );
    return containers.map(toComposeContainer);
  }

  async containerStats(id: string, options: { signal?: AbortSignal } = {}): Promise<TaskStats | null> {
    try {
      const raw = await this.docker.getContainer(id).stats({
        stream: false,
        abortSignal: options.signal,
        _query: { stream: false },
      } as { stream: false });
      return toTaskStats({ id, slot: null }, id, raw as unknown as RawStats);
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw toDriverError("container stats", error);
    }
  }

  async serviceStats(name: string, options: { signal?: AbortSignal } = {}): Promise<TaskStats[]> {
    assertServiceName(name);
    const running = (await this.listTasks({ service: name })).filter(
      (task) => task.state === "running" && task.containerId !== null,
    );

    const samples = await Promise.all(
      running.map(async (task): Promise<TaskStats | null> => {
        const containerId = task.containerId as string;
        try {
          // `_query` keeps the signal out of the URL Docker receives.
          const raw = await this.docker.getContainer(containerId).stats({
            stream: false,
            abortSignal: options.signal,
            _query: { stream: false },
          } as { stream: false });
          return toTaskStats(task, containerId, raw as unknown as RawStats);
        } catch (error) {
          // A task on another node, or one that just stopped, has no local stats to read.
          if (isNotFound(error)) {
            return null;
          }
          throw toDriverError("service stats", error);
        }
      }),
    );
    return samples.filter((sample) => sample !== null);
  }

  async engineInfo(): Promise<EngineInfo> {
    const [info, version] = await Promise.all([
      this.call("read engine info", () => this.docker.info()),
      this.call("read engine version", () => this.docker.version()),
    ]);
    const raw = info as RawEngineInfo;
    return {
      version: version.Version ?? raw.ServerVersion ?? "",
      apiVersion: version.ApiVersion ?? "",
      operatingSystem: raw.OperatingSystem ?? "",
      kernelVersion: raw.KernelVersion ?? "",
      architecture: raw.Architecture ?? "",
      cores: raw.NCPU ?? 0,
      memoryBytes: raw.MemTotal ?? 0,
      rootDir: raw.DockerRootDir ?? "",
      swarm: (raw.Swarm?.LocalNodeState || "inactive") as EngineInfo["swarm"],
      swarmAvailable: Boolean(raw.Swarm?.LocalNodeState),
      swarmManager: raw.Swarm?.ControlAvailable === true,
      networkDrivers: raw.Plugins?.Network ?? [],
      volumeDrivers: raw.Plugins?.Volume ?? [],
      containerdImages: (raw.DriverStatus ?? []).some(
        ([name, value]) => name === "driver-type" && value.startsWith("io.containerd."),
      ),
      liveRestore: raw.LiveRestoreEnabled === true,
      // Each option is a list of its own, as in "name=seccomp,profile=builtin".
      selinux: (raw.SecurityOptions ?? []).some((option) => option.split(",").includes("name=selinux")),
    };
  }

  async *events(options: EngineEventOptions = {}): AsyncGenerator<EngineEvent> {
    let source: Readable;
    try {
      source = (await this.docker.getEvents({
        ...(options.since === undefined ? {} : { since: options.since }),
      })) as unknown as Readable;
    } catch (error) {
      if (options.signal?.aborted === true) {
        return;
      }
      throw toDriverError("read events", error);
    }

    const abort = () => source.destroy();
    options.signal?.addEventListener("abort", abort, { once: true });
    let pending = "";
    try {
      for await (const chunk of source) {
        pending += (chunk as Buffer).toString("utf8");
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          const event = toEngineEvent(line);
          if (event !== null) {
            yield event;
          }
        }
      }
    } catch (error) {
      if (options.signal?.aborted === true) {
        return;
      }
      throw toDriverError("read events", error);
    } finally {
      options.signal?.removeEventListener("abort", abort);
      source.destroy();
    }
  }

  async diskUsage(options: { signal?: AbortSignal } = {}): Promise<EngineDiskUsage> {
    const raw = (await this.call("read disk usage", () =>
      (this.docker.df as (args?: unknown) => Promise<unknown>).call(this.docker, {
        abortSignal: options.signal,
        _query: {},
      }),
    )) as RawDiskUsage;
    const buildCache = toBuildCacheRecords(raw);
    return {
      // Layers are shared between images, so the daemon's own total is the only honest one.
      imagesBytes: raw.LayersSize ?? 0,
      containersBytes: (raw.Containers ?? []).reduce((total, entry) => total + (entry.SizeRw ?? 0), 0),
      volumesBytes: (raw.Volumes ?? []).reduce((total, entry) => total + (entry.UsageData?.Size ?? 0), 0),
      buildCacheBytes: buildCache.reduce((total, record) => total + record.sizeBytes, 0),
      buildCache,
    };
  }

  async listBuildCache(options: { signal?: AbortSignal } = {}): Promise<BuildCacheRecord[]> {
    const raw = (await this.call("read build cache", () =>
      this.dial({
        path: "/system/df?",
        method: "GET",
        statusCodes: { 200: true, 400: "bad parameter", 500: "server error" },
        abortSignal: options.signal,
        options: { type: "build-cache" },
      }),
    )) as RawDiskUsage;
    return toBuildCacheRecords(raw);
  }

  async imageSizes(options: { signal?: AbortSignal } = {}): Promise<Map<string, number>> {
    const raw = (await this.call("measure the images", () =>
      this.dial({
        path: "/system/df?",
        method: "GET",
        statusCodes: { 200: true, 400: "bad parameter", 500: "server error" },
        abortSignal: options.signal,
        options: { type: "image" },
      }),
    )) as RawDiskUsage;
    return new Map(
      (raw.Images ?? raw.ImageUsage?.Items ?? []).map(({ Id, Size = 0, SharedSize = 0 }) => [
        Id,
        Math.max(0, Size - Math.max(0, SharedSize)),
      ]),
    );
  }

  async listImages(): Promise<ImageInfo[]> {
    const images = await this.call("list images", () => this.docker.listImages({ all: false }));
    return images.map((image) => ({
      id: image.Id,
      tags: (image.RepoTags ?? []).filter((tag) => tag !== "<none>:<none>"),
      digests: (image.RepoDigests ?? []).filter((digest) => digest !== "<none>@<none>"),
      sizeBytes: image.Size ?? 0,
      labels: image.Labels ?? {},
      createdAt: typeof image.Created === "number" ? new Date(image.Created * 1000).toISOString() : null,
    }));
  }

  async listContainers(options: { size?: boolean } = {}): Promise<ContainerInfo[]> {
    const containers = await this.call("list containers", () =>
      this.docker.listContainers({ all: true, size: options.size !== false }),
    );
    return containers.map((container) => ({
      id: container.Id,
      name: (container.Names?.[0] ?? "").replace(/^\//, ""),
      image: container.Image ?? "",
      imageId: container.ImageID ?? "",
      state: container.State ?? "",
      labels: container.Labels ?? {},
      sizeBytes: (container as { SizeRw?: number }).SizeRw ?? null,
      ports: (container.Ports ?? []).flatMap((port) =>
        port.PublicPort === undefined || port.PublicPort === 0 || (port.Type !== "tcp" && port.Type !== "udp")
          ? []
          : [{ protocol: port.Type, port: port.PublicPort }],
      ),
      networks: Object.keys(container.NetworkSettings?.Networks ?? {}),
    }));
  }

  async containerWrites(
    id: string,
    { signal, wants = () => true }: ContainerWritesOptions = {},
  ): Promise<ContainerWrites | null> {
    assertContainerRef(id);
    const statusCodes = { 200: true, 404: "no such container", 500: "server error" };
    const about = { method: "GET", abortSignal: signal, statusCodes };
    return this.orNull("read container", async () => {
      const { State, Mounts = [] } = (await this.dial({ ...about, path: `/containers/${id}/json` })) as {
        State?: { StartedAt?: string };
        Mounts?: Array<{ Type: string; Name?: string; Destination: string }>;
      };
      const paths: ContainerWrites["paths"] = [];
      const changes = (await this.dial({
        ...about,
        path: `/containers/${id}/changes`,
        isStream: true,
      })) as Readable;
      await eachOf<{ Path: string; Kind: number }>(changes, ({ Path: path, Kind }) => {
        if (Kind !== REMOVED && wants(path)) {
          paths.push({ path, inImage: Kind !== ADDED });
        }
      });
      const isNameless = ({ Type, Name = "" }: (typeof Mounts)[number]) =>
        Type === "volume" && NAMELESS_VOLUME.test(Name);
      return {
        startedAt: timeOf(State?.StartedAt),
        paths,
        mounted: Mounts.filter((mount) => !isNameless(mount)).map(({ Destination }) => Destination),
        nameless: Mounts.filter(isNameless).map(({ Destination }) => Destination),
      };
    });
  }

  async statInContainer(
    id: string,
    path: string,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<PathInfo | null> {
    assertContainerRef(id);
    return this.orNull("read container", async () => {
      const answer = (await this.dial({
        path: `/containers/${id}/archive?`,
        method: "HEAD",
        isStream: true,
        abortSignal: signal,
        options: { path },
        statusCodes: { 200: true, 404: "nothing there", 500: "server error" },
      })) as IncomingMessage;
      answer.resume();
      const stat = statIn(answer.headers["x-docker-container-path-stat"]);
      const { size = 0, mode = 0, mtime, linkTarget = "" } = stat;
      return mtime === undefined
        ? null
        : {
            isFolder: mode >= FOLDER_MODE,
            bytes: size,
            modifiedAt: mtime,
            leadsTo: linkTarget === "" ? null : linkTarget,
          };
    });
  }

  async pauseContainer(id: string): Promise<void> {
    assertContainerRef(id);
    await this.call("pause container", () => this.docker.getContainer(id).pause());
  }

  async resumeContainer(id: string): Promise<boolean> {
    assertContainerRef(id);
    const container = this.docker.getContainer(id);
    try {
      await container.unpause();
      return true;
    } catch (error) {
      const { statusCode } = error as { statusCode?: number };
      if (statusCode === 404) {
        return false;
      }
      // What Docker answers for one that is not paused, whether it runs or has stopped.
      if (statusCode !== 409 && !/is not paused/.test(String(error))) {
        throw toDriverError("resume container", error);
      }
      return (
        (await this.orNull("read container", async () => (await container.inspect()).State.Running)) === true
      );
    }
  }

  async copyIntoVolume({
    container,
    from,
    path,
    volume,
    image,
    wants,
    maxBytes,
    signal,
  }: CopyIntoVolumeOptions): Promise<{ files: number; bytes: number }> {
    assertContainerRef(container);
    assertVolumeName(volume);
    assertImageReference(image);
    const { Config: config } = await this.call("inspect image", () => this.docker.getImage(image).inspect());
    const others = foldersApart(config?.Volumes).filter((folder) => folder !== path);
    // Making it is what fills an empty volume from the image. It never starts.
    const holder = await this.call("prepare volume", () =>
      this.docker.createContainer({
        Image: image,
        Entrypoint: ["-"],
        Cmd: [],
        Healthcheck: { Test: ["NONE"] },
        Labels: { [HELPER_LABEL]: "true" },
        HostConfig: {
          NetworkMode: "none",
          Mounts: [
            { Type: "volume" as const, Source: volume, Target: path },
            // The archive of a folder starts with its name, which may not be the one it goes by here.
            { Type: "volume" as const, Source: volume, Target: join(HOLDER_FOLDER, basename(from)) },
            ...others.map((folder) => ({ Type: "tmpfs" as const, Source: "", Target: folder })),
          ],
        },
      }),
    );
    const folder = dirname(from);
    const stop = new AbortController();
    const ended = signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal]);
    try {
      signal?.throwIfAborted();
      const archive = (await this.call("read container", () =>
        this.dial({
          path: `/containers/${container}/archive?`,
          method: "GET",
          isStream: true,
          abortSignal: ended,
          options: { path: from },
          statusCodes: { 200: true, 404: "nothing there", 500: "server error" },
        }),
      )) as Readable;
      const filter = new ArchiveFilter(
        ({ name, ...entry }) => wants({ path: join(folder, name), ...entry }),
        maxBytes,
      );
      const failures: unknown[] = [];
      // Either end would wait for the other one, so the first to fail stops both.
      const stopBoth = (error: unknown): void => {
        failures.push(error);
        stop.abort(error);
      };
      await Promise.all([
        pipeline(archive, filter, { signal: ended }).catch(stopBoth),
        this.call("fill volume", () =>
          this.dial({
            path: `/containers/${holder.id}/archive?`,
            method: "PUT",
            file: filter as unknown as string,
            abortSignal: ended,
            options: { path: HOLDER_FOLDER },
            statusCodes: { 200: true, 403: "read only", 404: "nothing there", 500: "server error" },
          }),
        ).catch(stopBoth),
      ]);
      signal?.throwIfAborted();
      if (failures.length > 0) {
        throw failures[0];
      }
      return { files: filter.files, bytes: filter.bytes };
    } finally {
      stop.abort();
      await holder.remove({ force: true, v: true }).catch(() => undefined);
    }
  }

  async removeImage(id: string): Promise<void> {
    await this.ignoringNotFound("remove image", () => this.docker.getImage(id).remove({ force: false }));
  }

  async removeContainer(id: string): Promise<void> {
    await this.ignoringNotFound("remove container", () =>
      this.docker.getContainer(id).remove({ force: false, v: false }),
    );
  }

  async createPlainContainer(spec: PlainContainerSpec): Promise<string> {
    assertContainerRef(spec.name);
    assertImageReference(spec.image);
    for (const network of spec.networks) {
      assertNetworkName(network);
    }
    const id = await this.call("create container", async () => {
      const published = [
        ...spec.ports.map((port) => ({ port, key: `${port}/tcp` })),
        ...(spec.udpPorts ?? []).map((port) => ({ port, key: `${port}/udp` })),
      ];
      const container = await this.docker.createContainer({
        name: spec.name,
        Image: spec.image,
        Env: [...spec.env],
        Labels: { ...spec.labels },
        ExposedPorts: Object.fromEntries(published.map(({ key }) => [key, {}])),
        StopTimeout: spec.stopTimeoutSeconds,
        ...(spec.command === undefined
          ? {}
          : { Entrypoint: [...spec.command], Cmd: [], Healthcheck: { Test: ["NONE"] } }),
        HostConfig: {
          Mounts: spec.binds.map(({ source, target, readOnly }) => ({
            Type: "bind",
            Source: source,
            Target: target,
            ...(readOnly === true ? { ReadOnly: true } : {}),
          })),
          PortBindings: Object.fromEntries(
            published.map(({ port, key }) => [key, [{ HostPort: String(port) }]]),
          ),
          RestartPolicy: { Name: "unless-stopped", MaximumRetryCount: 0 },
          LogConfig: PLAIN_CONTAINER_LOGS,
          ...(spec.nameServers === undefined ? {} : { Dns: [...spec.nameServers] }),
          ...(spec.confined === undefined
            ? {}
            : {
                CapDrop: ["ALL"],
                CapAdd: [...spec.confined.capabilities],
                Sysctls: { ...spec.confined.sysctls },
                SecurityOpt: ["no-new-privileges"],
                ReadonlyRootfs: true,
                Tmpfs: { "/run": "rw,nosuid,nodev,noexec,size=1m" },
              }),
          ...(spec.limits === undefined
            ? {}
            : {
                Memory: spec.limits.memoryBytes,
                // The same again, so that none of it is swap.
                MemorySwap: spec.limits.memoryBytes,
                NanoCpus: Math.round(spec.limits.cpus * 1e9),
                PidsLimit: spec.limits.processes,
              }),
        },
      });
      return container.id;
    });
    try {
      for (const network of spec.networks) {
        await this.connectNetwork(network, id);
      }
    } catch (error) {
      // Half a container is worse than none: the next attempt starts from nothing.
      await this.removeContainer(id).catch(() => undefined);
      throw error;
    }
    return id;
  }

  async containerStartedAt(id: string): Promise<string | null> {
    assertContainerRef(id);
    return this.orNull("inspect container", async () => {
      const { State } = (await this.docker.getContainer(id).inspect()) as unknown as RawContainerDetail;
      return timeOf(State?.StartedAt);
    });
  }

  async containerEnd(id: string): Promise<ContainerEnd | null> {
    assertContainerRef(id);
    return this.orNull("inspect container", async () => {
      const raw = (await this.docker.getContainer(id).inspect()) as unknown as RawContainerDetail;
      const { Status, ExitCode, FinishedAt, OOMKilled, Health } = raw.State ?? {};
      return Status !== "exited" && Status !== "dead" && Status !== "created"
        ? null
        : {
            endedAt: timeOf(FinishedAt),
            exitCode: ExitCode ?? 0,
            unhealthy: (Health?.FailingStreak ?? 0) >= (raw.Config?.Healthcheck?.Retries || HEALTH_RETRIES),
            outOfMemory: OOMKilled === true,
            memoryLimitBytes: raw.HostConfig?.Memory || null,
          };
    });
  }

  async inspectPlainContainer(nameOrId: string): Promise<PlainContainerInfo | null> {
    assertContainerRef(nameOrId);
    return this.orNull("inspect container", async () => {
      const raw = (await this.docker.getContainer(nameOrId).inspect()) as unknown as RawContainerDetail;
      const status = raw.State?.Status ?? "";
      return {
        id: raw.Id,
        name: (raw.Name ?? "").replace(/^\//, ""),
        image: raw.Config?.Image ?? "",
        state: status,
        exitCode: status === "exited" || status === "dead" ? (raw.State?.ExitCode ?? null) : null,
        startedAt: timeOf(raw.State?.StartedAt),
        restartCount: raw.RestartCount ?? 0,
        logsBounded:
          !UNBOUNDED_LOG_DRIVERS.has(raw.HostConfig?.LogConfig?.Type ?? "") ||
          raw.HostConfig?.LogConfig?.Config?.["max-size"] !== undefined,
        env: raw.Config?.Env ?? [],
        labels: raw.Config?.Labels ?? {},
        binds: (raw.HostConfig?.Mounts ?? [])
          .filter((mount) => mount.Type === "bind")
          .map((mount) => ({ source: mount.Source, target: mount.Target })),
        ports: publishedPorts(raw, "tcp"),
        udpPorts: publishedPorts(raw, "udp"),
        networks: Object.entries(raw.NetworkSettings?.Networks ?? {}).map(([name, network]) => ({
          name,
          id: network.NetworkID ?? "",
          // Docker leaves it empty for a container that is not running.
          address: network.IPAddress === undefined || network.IPAddress === "" ? null : network.IPAddress,
        })),
      };
    });
  }

  async startContainer(nameOrId: string): Promise<void> {
    assertContainerRef(nameOrId);
    try {
      await this.docker.getContainer(nameOrId).start();
    } catch (error) {
      // 304: it was running already.
      if ((error as DockerApiError).statusCode !== 304) {
        throw toDriverError("start container", error);
      }
    }
  }

  async stopContainer(nameOrId: string, options: { timeoutSeconds?: number } = {}): Promise<void> {
    assertContainerRef(nameOrId);
    try {
      await this.docker
        .getContainer(nameOrId)
        .stop(options.timeoutSeconds === undefined ? {} : { t: options.timeoutSeconds });
    } catch (error) {
      // 304: it was not running. 404: it has gone.
      const status = (error as DockerApiError).statusCode;
      if (status !== 304 && status !== 404) {
        throw toDriverError("stop container", error);
      }
    }
  }

  async killContainer(nameOrId: string): Promise<void> {
    assertContainerRef(nameOrId);
    try {
      await this.docker.getContainer(nameOrId).kill();
    } catch (error) {
      // 409: it was not running. 404: it has gone.
      const status = (error as DockerApiError).statusCode;
      if (status !== 409 && status !== 404) {
        throw toDriverError("end container", error);
      }
    }
  }

  async renameContainer(nameOrId: string, name: string): Promise<void> {
    assertContainerRef(nameOrId);
    assertContainerRef(name);
    await this.call("rename container", () => this.docker.getContainer(nameOrId).rename({ name }));
  }

  async connectNetwork(network: string, container: string, endpoint: NetworkEndpoint = {}): Promise<void> {
    assertNetworkName(network);
    assertContainerRef(container);
    const { aliases, address } = endpoint;
    try {
      await this.docker.getNetwork(network).connect({
        Container: container,
        ...(aliases === undefined && address === undefined
          ? {}
          : {
              EndpointConfig: {
                Aliases: [...(aliases ?? [])],
                ...(address === undefined ? {} : { IPAMConfig: { IPv4Address: address } }),
              },
            }),
      });
    } catch (error) {
      // Docker answers 403 « endpoint with name … already exists in network … » for one already on it.
      if (!/already exists in network/i.test(messageOf(error))) {
        throw toDriverError("connect network", error);
      }
    }
  }

  async disconnectNetwork(network: string, container: string): Promise<void> {
    assertNetworkName(network);
    assertContainerRef(container);
    try {
      await this.docker.getNetwork(network).disconnect({ Container: container, Force: false });
    } catch (error) {
      // 404 for a container or network that has gone; « … is not connected to network … » for one not on it.
      if (!isNotFound(error) && !/is not connected to( the)? network/i.test(messageOf(error))) {
        throw toDriverError("disconnect network", error);
      }
    }
  }

  async removeLeftoverHelpers(): Promise<number> {
    const helpers = await this.call("list helpers", () =>
      this.docker.listContainers({ all: true, filters: { label: [HELPER_LABEL] } }),
    );
    await Promise.all(
      helpers.map((helper) =>
        this.ignoringNotFound("remove helper", () =>
          this.docker.getContainer(helper.Id).remove({ force: true, v: true }),
        ),
      ),
    );
    return helpers.length;
  }

  async removeBuildCache(ids: readonly string[]): Promise<string[]> {
    const removed: string[] = [];
    // One call per record: Docker's filter takes one id at a time and a list would be ambiguous.
    for (const id of ids) {
      const result = (await this.call("prune build cache", () =>
        this.dial({
          path: "/build/prune?",
          method: "POST",
          statusCodes: { 200: true, 500: "server error" },
          // Without `all`, what an image has too is left in place, and so is everything under it.
          options: { all: true, filters: JSON.stringify({ id: [id] }) },
        }),
      )) as { CachesDeleted?: string[] | null } | undefined;
      removed.push(...(result?.CachesDeleted ?? []));
    }
    return removed;
  }

  async runHelper(options: HelperOptions): Promise<HelperResult> {
    assertImageReference(options.image);
    const container = await this.createHelper(options, { tty: false });
    const stop = () => {
      const { stopGraceSeconds } = options;
      const stopped =
        stopGraceSeconds === undefined
          ? container.remove({ force: true })
          : container.stop({ t: stopGraceSeconds });
      void stopped.catch(() => undefined);
    };
    options.signal?.addEventListener("abort", stop, { once: true });
    try {
      await container.start();
      // Asked to stop while it was only being made, it didn't hear.
      options.signal?.throwIfAborted();
      const { StatusCode } = (await container.wait()) as { StatusCode?: number };
      options.signal?.throwIfAborted();
      const logs = (await container.logs({ stdout: true, stderr: true, follow: false })) as unknown as Buffer;
      const parser = new DockerLogParser({ timestamps: false });
      let stdout = "";
      let stderr = "";
      for (const entry of [...parser.push(logs), ...parser.flush()]) {
        if (entry.stream === "stderr") {
          stderr += `${entry.line}\n`;
        } else {
          stdout += `${entry.line}\n`;
        }
      }
      return { exitCode: StatusCode ?? null, stdout, stderr };
    } catch (error) {
      options.signal?.throwIfAborted();
      throw toDriverError("run helper", error);
    } finally {
      options.signal?.removeEventListener("abort", stop);
      await container.remove({ force: true }).catch(() => undefined);
    }
  }

  async openHelper(
    options: HelperOptions & { consoleSize?: { columns: number; rows: number } },
  ): Promise<ExecSession> {
    assertImageReference(options.image);
    const container = await this.createHelper(options, { tty: true });
    const stream = (await this.call("attach helper", () =>
      container.attach({ stream: true, stdin: true, stdout: true, stderr: true, hijack: true }),
    )) as unknown as Duplex;
    await this.call("start helper", () => container.start());
    if (options.consoleSize !== undefined) {
      await container
        .resize({ w: options.consoleSize.columns, h: options.consoleSize.rows })
        .catch(() => undefined);
    }
    const closed = new Promise<void>((resolve) => stream.once("close", () => resolve()));
    return {
      stream,
      resize: async (columns, rows) => {
        await container.resize({ w: columns, h: rows });
      },
      exited: async () => {
        await closed;
        const inspected = await container.inspect().catch(() => undefined);
        return inspected?.State.ExitCode ?? null;
      },
      terminate: async () => {
        stream.destroy();
        await container.remove({ force: true }).catch(() => undefined);
      },
    };
  }

  async pipeHelper({ image, command, binds = [], user, env = [] }: PipedHelperOptions): Promise<ExecSession> {
    assertImageReference(image);
    const container = await this.createFrom(image, undefined, () =>
      this.docker.createContainer({
        Image: image,
        Entrypoint: command,
        Cmd: [],
        Healthcheck: { Test: ["NONE"] },
        User: user,
        Env: env,
        Tty: false,
        OpenStdin: true,
        // What ends its input is the end of the one connection to it, however that comes.
        StdinOnce: true,
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Labels: { [HELPER_LABEL]: "true" },
        HostConfig: {
          AutoRemove: false,
          NetworkMode: "none",
          CapDrop: ["ALL"],
          SecurityOpt: ["no-new-privileges", "label=disable"],
          ReadonlyRootfs: true,
          // Room for the names of the files that a copy may delete.
          Tmpfs: { "/run": "rw,nosuid,nodev,noexec,size=32m,mode=1777" },
          Binds: binds,
          // It may hold a long list in memory. When the server runs out of it, this goes first, and no app.
          OomScoreAdj: 1000,
          // What goes through is the data itself, which nobody would read in a log.
          LogConfig: { Type: "none", Config: {} },
        },
      }),
    );
    const remove = async () => {
      await container.remove({ force: true }).catch(() => undefined);
    };
    try {
      const attach = (parts: { stdin?: true; stdout?: true; stderr?: true }) =>
        this.call("attach helper", () =>
          container.attach({ stream: true, hijack: true, ...parts }),
        ) as unknown as Promise<Duplex>;
      const stream = await attach({ stdin: true, stdout: true });
      // On the same connection, its messages would wait behind an output that nobody takes yet. A program
      // held up on a message reads no more of its input, which may be what the others are waiting for.
      const messages = await attach({ stderr: true });
      const closed = Promise.all(
        [stream, messages].map(
          (connection) =>
            new Promise<void>((resolve) => connection.on("error", () => {}).once("close", () => resolve())),
        ),
      );
      await this.call("start helper", () => container.start());
      const ended = (container.wait() as Promise<{ StatusCode?: number }>).then(
        ({ StatusCode }) => StatusCode ?? null,
        () => null,
      );
      return {
        stream,
        messages,
        resize: async () => undefined,
        exited: async () => {
          const code = await ended;
          // The last of its output can still be on its way.
          await Promise.race([closed, sleep(HELPER_DRAIN_MS, undefined, { ref: false })]);
          return code;
        },
        terminate: async () => {
          stream.destroy();
          messages.destroy();
          await remove();
        },
      };
    } catch (error) {
      await remove();
      throw error;
    }
  }

  private createHelper(options: HelperOptions, how: { tty: boolean }): Promise<Dockerode.Container> {
    return this.createFrom(options.image, options.signal, () =>
      this.docker.createContainer({
        Image: options.image,
        // The panel's image starts the panel: a helper runs this command and nothing before it.
        Entrypoint: options.command,
        Cmd: [],
        Healthcheck: { Test: ["NONE"] },
        Tty: how.tty,
        OpenStdin: how.tty,
        AttachStdin: how.tty,
        AttachStdout: true,
        AttachStderr: true,
        Labels: { [HELPER_LABEL]: "true" },
        HostConfig: {
          AutoRemove: false,
          // Where Docker confines its containers with SELinux, one could not read the server's files.
          SecurityOpt: ["label=disable"],
          Privileged: options.privileged === true,
          ...(options.hostPid === true ? { PidMode: "host" } : {}),
          ...(options.hostNetwork === true ? { NetworkMode: "host" } : {}),
          ...(options.binds === undefined ? {} : { Binds: options.binds }),
        },
      }),
    );
  }

  private async createFrom(
    image: string,
    signal: AbortSignal | undefined,
    create: () => Promise<Dockerode.Container>,
  ): Promise<Dockerode.Container> {
    try {
      return await create();
    } catch (error) {
      if (!isNotFound(error)) {
        throw toDriverError("create helper", error);
      }
    }
    // The image isn't on this daemon yet. Fetching it is the only thing a helper ever pulls.
    await this.pullImage(image, { signal });
    return this.call("create helper", create);
  }

  async dispose(): Promise<void> {}

  /** The container of a running task of this service. */
  private async runningTaskContainer(options: ExecTarget): Promise<string> {
    const containerId = await this.taskContainerOrNull(options);
    if (containerId === null) {
      throw new DockerDriverError(`No running task for service ${options.service}.`, 409);
    }
    return containerId;
  }

  private async taskContainerOrNull(options: ExecTarget): Promise<string | null> {
    const task = (await this.listTasks({ service: options.service })).find(
      (candidate) =>
        candidate.state === "running" &&
        candidate.containerId !== null &&
        (options.taskId === undefined || candidate.id === options.taskId),
    );
    return task?.containerId ?? null;
  }

  private dial(options: Parameters<Dockerode["modem"]["dial"]>[0]): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.docker.modem.dial(options, (error, data) => {
        if (error) {
          reject(error);
        } else {
          resolve(data);
        }
      });
    });
  }

  private async call<T>(what: string, operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throw toDriverError(what, error);
    }
  }

  private async orNull<T>(what: string, operation: () => Promise<T>): Promise<T | null> {
    try {
      return await operation();
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw toDriverError(what, error);
    }
  }

  private async ignoringNotFound(what: string, operation: () => Promise<unknown>): Promise<void> {
    try {
      await operation();
    } catch (error) {
      if (!isNotFound(error)) {
        throw toDriverError(what, error);
      }
    }
  }

  private reportPullLine(line: string, options: PullOptions): void {
    if (line.trim() === "") {
      return;
    }
    let event: {
      status?: string;
      id?: string;
      error?: string;
      progressDetail?: { current?: number; total?: number };
    };
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    // Docker reports a failed pull inside a successful response.
    if (event.error !== undefined) {
      throw new DockerDriverError(`pull image: ${event.error}`);
    }
    options.onProgress?.({
      status: event.status ?? "",
      id: event.id,
      current: event.progressDetail?.current,
      total: event.progressDetail?.total,
    });
  }
}

function toEngineEvent(line: string): EngineEvent | null {
  if (line.trim() === "") {
    return null;
  }
  let raw: RawEngineEvent;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  const nanos = raw.timeNano;
  return {
    type: raw.Type ?? "",
    action: raw.Action ?? raw.status ?? "",
    actorId: raw.Actor?.ID ?? raw.id ?? "",
    attributes: raw.Actor?.Attributes ?? {},
    scope: raw.scope ?? null,
    at: typeof nanos === "number" ? Math.floor(nanos / 1e6) : (raw.time ?? 0) * 1000,
  };
}

/**
 * When a program ends before it has read all of its input, Docker closes only its own half of the
 * connection. The rest of the input then waits in the other half, which takes a minute to fail.
 */
async function closeOnceEnded(stream: Duplex, exec: Dockerode.Exec): Promise<void> {
  while (!stream.destroyed) {
    const state = await exec.inspect().catch(() => null);
    if (state?.Running !== true) {
      stream.destroy();
      return;
    }
    await sleep(ENDED_POLL_MS);
  }
}

function isReadable(value: unknown): value is Readable {
  return typeof (value as Readable | null)?.on === "function" && !Buffer.isBuffer(value);
}
