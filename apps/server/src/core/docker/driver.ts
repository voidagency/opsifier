import type { Duplex, Readable } from "node:stream";

/**
 * The one way the panel talks to Docker. `DockerodeDriver` implements it against the socket and
 * `FakeDriver` simulates it in memory. Names are checked by both implementations before use.
 */
export interface DockerDriver {
  readonly kind: "dockerode" | "fake";

  /** Resolves when the daemon answers, rejects otherwise. */
  ping(): Promise<void>;

  swarmInfo(): Promise<SwarmInfo>;
  /** Every node of the swarm, as its managers see them. Only a manager can answer. */
  listNodes(): Promise<NodeInfo[]>;
  swarmInit(options: SwarmInitOptions): Promise<{ nodeId: string }>;
  /** Leaves the swarm this node is in. Refused while it manages services, unless `force` is set. */
  swarmLeave(options?: { force?: boolean }): Promise<void>;
  /** What this swarm holds besides services and networks. */
  swarmContents(): Promise<SwarmContents>;

  listNetworks(): Promise<NetworkInfo[]>;
  /** Null when no network has this name. */
  inspectNetwork(name: string): Promise<NetworkInfo | null>;
  createNetwork(options: CreateNetworkOptions): Promise<NetworkInfo>;
  /** Removing a network that does not exist is not an error. */
  removeNetwork(name: string): Promise<void>;

  listServices(): Promise<ServiceInfo[]>;
  /** Null when no service has this name. */
  inspectService(name: string): Promise<ServiceInfo | null>;
  createService(spec: SwarmServiceSpec, options?: RegistryOptions): Promise<ServiceInfo>;
  updateService(name: string, spec: SwarmServiceSpec, options?: RegistryOptions): Promise<ServiceInfo>;
  /** Removing a service that does not exist is not an error. */
  removeService(name: string): Promise<void>;

  listTasks(filter?: { service?: string }): Promise<TaskInfo[]>;
  /**
   * What one task's container was given beyond its own volumes, as the task was made: it keeps that
   * however the service changes later. Null when Docker knows no task by this id.
   */
  taskAccess(taskId: string): Promise<TaskAccess | null>;

  /**
   * Yields lines until the logs end, the service goes away or `signal` aborts. Without `follow` they come one
   * container after the other, the last one made first.
   */
  serviceLogs(name: string, options?: LogOptions): AsyncIterable<LogLine>;
  /** The same for one container, which is what a Compose stack's children are. */
  containerLogs(id: string, options?: LogOptions): AsyncIterable<LogLine>;

  /** Attaches to a new process in a running task of the service. */
  execAttach(options: ExecOptions): Promise<ExecSession>;
  /**
   * Ends the process started with this marker and everything it started, for when the session object
   * that could have done it died with an earlier process of the panel. Nothing else in the container is
   * touched. A task or container that is no longer there means there is nothing left to end, which is
   * not an error; only a daemon that could not be asked rejects.
   */
  terminateExec(options: ExecTarget & { marker: string }): Promise<void>;
  /**
   * What Docker remembers about a process started by `execAttach`, however long ago and by whichever
   * run of the panel. Null once it has forgotten, as it does a few minutes after the process ended,
   * or as soon as its container is gone. Only a daemon that could not be asked rejects.
   */
  inspectExec(id: string): Promise<ExecState | null>;

  listVolumes(): Promise<VolumeInfo[]>;
  /** Null when no volume has this name. */
  inspectVolume(name: string): Promise<VolumeInfo | null>;
  createVolume(options: CreateVolumeOptions): Promise<VolumeInfo>;
  /** Removing a volume that does not exist is not an error. */
  removeVolume(name: string, options?: { force?: boolean }): Promise<void>;

  /** Pulls an image and reports progress. Rejects if `signal` aborts. */
  pullImage(ref: string, options?: PullOptions): Promise<void>;
  /** Null when this image is not on the daemon. */
  inspectImage(ref: string): Promise<ImageDetail | null>;
  /**
   * What an image starts and what its files begin with, for `read` to look at. Nothing of the image runs: its
   * files are read from a container that is made for it, never started, and gone once `read` is done.
   */
  readImage<T>(
    ref: string,
    read: (image: ImageContents) => Promise<T>,
    options?: { signal?: AbortSignal },
  ): Promise<T>;
  /** Which builds of an image its registry has, as `linux/amd64`. Rejects when the registry doesn't say. */
  publishedPlatforms(
    ref: string,
    options?: { registryAuth?: RegistryAuth; signal?: AbortSignal },
  ): Promise<string[]>;
  /**
   * The repositories an image was fetched from, so where it can be fetched again. Empty for one that was
   * built or loaded here, and for one Docker can't tell the origin of.
   */
  imageOrigins(id: string): Promise<string[]>;
  /** Gives an image already on this daemon one more name. */
  tagImage(ref: string, target: string): Promise<void>;
  /** The TCP ports an image's configuration declares. Empty when the image isn't on this daemon. */
  imageExposedPorts(ref: string): Promise<number[]>;

  /** One sample for each running task of the service. */
  serviceStats(name: string, options?: { signal?: AbortSignal }): Promise<TaskStats[]>;

  /** Containers Docker Compose started, of every stack or of one. Cheap enough to poll. */
  listComposeContainers(project?: string): Promise<ComposeContainerInfo[]>;
  /** One sample of a container, or null once it has gone. */
  containerStats(id: string, options?: { signal?: AbortSignal }): Promise<TaskStats | null>;

  /** What the engine says about itself. */
  engineInfo(): Promise<EngineInfo>;
  /** Yields daemon events until `signal` aborts or the connection ends. */
  events(options?: EngineEventOptions): AsyncIterable<EngineEvent>;
  /** What Docker holds on disk, by kind. Slow: the daemon adds up every volume to answer. */
  diskUsage(options?: { signal?: AbortSignal }): Promise<EngineDiskUsage>;
  /** Only the build cache, which the daemon can answer without measuring anything else. */
  listBuildCache(options?: { signal?: AbortSignal }): Promise<BuildCacheRecord[]>;
  listImages(): Promise<ImageInfo[]>;
  /**
   * What each image has on the disk that no other has, by its ID. Slow: the daemon adds up every layer to answer.
   * One that keeps its images in containerd counts their compressed layers with each, even the shared ones.
   */
  imageSizes(options?: { signal?: AbortSignal }): Promise<Map<string, number>>;
  /** Measuring each container's size is what makes this slow. Leave it out when nobody needs it. */
  listContainers(options?: { size?: boolean }): Promise<ContainerInfo[]>;
  /**
   * What a container holds beside its image and its mounts, which goes with it. Null when there is no such
   * container. Slow: Docker compares every file with the image's. There can be a million of them, so those that
   * `wants` has no use for are left out as they come.
   */
  containerWrites(id: string, options?: ContainerWritesOptions): Promise<ContainerWrites | null>;
  /** What a container has at a path. Null when that is nothing. */
  statInContainer(id: string, path: string, options?: { signal?: AbortSignal }): Promise<PathInfo | null>;
  /** Holds every process of a container still, wherever it is, until `resumeContainer`. */
  pauseContainer(id: string): Promise<void>;
  /** Answers whether the container runs. One that is not held, or gone, is not an error. */
  resumeContainer(id: string): Promise<boolean>;
  /**
   * Gives a volume what a container has in a folder, as it has it, for the entries that are wanted. An empty volume
   * first gets what `image` has at `path`, as from the first container that would mount it there. Nothing runs for
   * it. Rejects as soon as it adds up to more than `maxBytes`, with a volume that has part of it.
   */
  copyIntoVolume(options: CopyIntoVolumeOptions): Promise<{ files: number; bytes: number }>;
  /** Removing an image that does not exist is not an error. One still in use is. */
  removeImage(id: string): Promise<void>;
  /** Removing a container that does not exist is not an error. */
  removeContainer(id: string): Promise<void>;
  /**
   * Creates, without starting it, a container the panel runs itself outside Swarm: the proxy, or a part of
   * the private network. Docker restarts it by its restart policy, and it keeps the networks it joined across
   * restarts, panel or no panel. Returns its id.
   */
  createPlainContainer(spec: PlainContainerSpec): Promise<string>;
  /** Null when no container has that name or id. */
  inspectPlainContainer(nameOrId: string): Promise<PlainContainerInfo | null>;
  /** When any container was last started. Null once it has gone, or when it never was. */
  containerStartedAt(id: string): Promise<string | null>;
  /** How a container that no longer runs ended. Null once Docker has removed it, or while it runs. */
  containerEnd(id: string): Promise<ContainerEnd | null>;
  startContainer(nameOrId: string): Promise<void>;
  /** Stopping a container that is not running is not an error. */
  stopContainer(nameOrId: string, options?: { timeoutSeconds?: number }): Promise<void>;
  /** Ends a container at once, as a crash would: its program hears nothing of it. Not running is not an error. */
  killContainer(nameOrId: string): Promise<void>;
  renameContainer(nameOrId: string, name: string): Promise<void>;
  /**
   * Joins a container to an attachable network while it runs, with no restart. Already on it is not an
   * error. Swarm keeps the attachment as a task of its own, and refuses to remove the network until the
   * container leaves it.
   */
  connectNetwork(network: string, container: string, endpoint?: NetworkEndpoint): Promise<void>;
  /** Takes a container off a network while it runs. Not on it is not an error. */
  disconnectNetwork(network: string, container: string): Promise<void>;
  /**
   * Removes these build cache records in this order, and returns the ones that went. Docker keeps a layer
   * another is built on, which is not an error.
   */
  removeBuildCache(ids: readonly string[]): Promise<string[]>;
  /** Runs a one-off helper container to the end and returns what it printed. */
  runHelper(options: HelperOptions): Promise<HelperResult>;
  /** Starts a helper container with a terminal attached. Ending the session removes the container. */
  openHelper(
    options: HelperOptions & { consoleSize?: { columns: number; rows: number } },
  ): Promise<ExecSession>;
  /**
   * Starts a helper shut in with what it is given, and connects its input and its output, framed as a
   * process's are, and its messages apart. Its input ends with the connection: one that reads to the end
   * never outlives the panel. Ending the session removes the container.
   */
  pipeHelper(options: PipedHelperOptions): Promise<ExecSession>;
  /** Removes every helper container there is, running or not, and says how many it removed. */
  removeLeftoverHelpers(): Promise<number>;

  /** Releases timers and connections held by the driver. */
  dispose(): Promise<void>;
}

export type SwarmState = "inactive" | "pending" | "active" | "error" | "locked";

export interface SwarmInfo {
  state: SwarmState;
  nodeId: string | null;
  /** The address other nodes reach this one on. */
  nodeAddr: string | null;
  isManager: boolean;
}

export type NodeRole = "manager" | "worker";
export type NodeState = "ready" | "down" | "disconnected" | "unknown";
export type NodeAvailability = "active" | "pause" | "drain";

export interface NodeInfo {
  id: string;
  hostname: string;
  role: NodeRole;
  /** The manager the others follow. */
  leader: boolean;
  state: NodeState;
  availability: NodeAvailability;
  /** The address the node is reached on. Null when Docker does not say. */
  address: string | null;
  engineVersion: string | null;
  os: string | null;
  architecture: string | null;
  /** Its processors, in cores. */
  cpus: number | null;
  memoryBytes: number | null;
}

export interface SwarmContents {
  nodes: number;
  secrets: number;
  configs: number;
}

export interface SwarmInitOptions {
  /** Without it Docker picks the address itself, and refuses if the host leaves that ambiguous. */
  advertiseAddr?: string;
  listenAddr?: string;
}

export interface NetworkInfo {
  id: string;
  name: string;
  driver: string;
  scope: string;
  attachable: boolean;
  labels: Record<string, string>;
  /** Whether it leads nowhere else, as asked when it was made. */
  internal?: boolean;
  /** The address ranges Docker allocated for it, as CIDRs. */
  subnets?: string[];
}

export interface CreateNetworkOptions {
  name: string;
  /** Defaults to `overlay`. */
  driver?: string;
  attachable?: boolean;
  labels?: Record<string, string>;
  /** Leads nowhere else: what is only on it reaches nothing outside. */
  internal?: boolean;
  /** Its addresses, as CIDRs, when they can't be left to Docker. It gives out those of `range` by itself. */
  addresses?: { subnet: string; range: string };
}

/** Docker's own wire format, because this is what `compileService` will produce. */
export interface SwarmServiceSpec {
  Name: string;
  Labels?: Record<string, string>;
  TaskTemplate: {
    ContainerSpec: {
      Image: string;
      Labels?: Record<string, string>;
      Command?: string[];
      Args?: string[];
      Env?: string[];
      Dir?: string;
      User?: string;
      Hostname?: string;
      TTY?: boolean;
      Mounts?: Array<{
        Type: "bind" | "volume" | "tmpfs";
        Source?: string;
        Target: string;
        ReadOnly?: boolean;
        VolumeOptions?: {
          Labels?: Record<string, string>;
          /** Leaves an empty volume empty, rather than with the files the image has there. */
          NoCopy?: boolean;
          /** A folder of the volume. Docker looks for it without following a link out of the volume. */
          Subpath?: string;
          /** What makes the volume on the server that lacks it. */
          DriverConfig?: { Name: string; Options?: Record<string, string> };
        };
      }>;
      [key: string]: unknown;
    };
    Resources?: {
      Limits?: { NanoCPUs?: number; MemoryBytes?: number; Pids?: number };
      Reservations?: { NanoCPUs?: number; MemoryBytes?: number };
    };
    RestartPolicy?: {
      Condition?: "none" | "on-failure" | "any";
      Delay?: number;
      MaxAttempts?: number;
      Window?: number;
    };
    Placement?: { Constraints?: string[] };
    Networks?: Array<{ Target: string; Aliases?: string[] }>;
    ForceUpdate?: number;
    [key: string]: unknown;
  };
  Mode?: { Replicated?: { Replicas?: number }; Global?: Record<string, never> };
  UpdateConfig?: Record<string, unknown>;
  RollbackConfig?: Record<string, unknown>;
  EndpointSpec?: {
    Mode?: "vip" | "dnsrr";
    Ports?: Array<{
      Protocol?: "tcp" | "udp" | "sctp";
      TargetPort: number;
      PublishedPort?: number;
      PublishMode?: "ingress" | "host";
    }>;
  };
}

export interface RegistryOptions {
  /**
   * Who Docker asks for the image as, null being anybody. Left out, it goes on as whoever it was given for the
   * service before, whose registry can be another one.
   */
  registryAuth?: RegistryAuth | null;
}

export interface RegistryAuth {
  username: string;
  password: string;
  serveraddress: string;
}

export interface ServiceInfo {
  id: string;
  name: string;
  /** The Swarm object version. Updates are made against it. */
  version: number;
  spec: SwarmServiceSpec;
  createdAt: string;
  updatedAt: string;
}

export type TaskState =
  | "new"
  | "allocated"
  | "pending"
  | "assigned"
  | "accepted"
  | "preparing"
  | "ready"
  | "starting"
  | "running"
  | "complete"
  | "shutdown"
  | "failed"
  | "rejected"
  | "remove"
  | "orphaned";

export interface TaskAccess {
  /** The host paths bound into the container. */
  binds: string[];
  /** The Linux capabilities added to it. */
  capabilityAdd: string[];
}

export interface TaskInfo {
  id: string;
  serviceId: string;
  /** Empty for a task whose service has already gone. */
  serviceName: string;
  slot: number | null;
  nodeId: string | null;
  containerId: string | null;
  image: string;
  desiredState: TaskState;
  state: TaskState;
  message: string;
  error: string | null;
  createdAt: string;
  /** When it came to the state it is in, says Docker, which can date an old task again when it restarts. */
  updatedAt: string;
  /** The task's CPU limit in cores. Left out when it has none. */
  cpuLimitCores?: number;
}

export interface LogOptions {
  follow?: boolean;
  /** Lines of history to start from. Defaults to 100. */
  tail?: number;
  /** Seconds since the epoch. */
  since?: number;
  timestamps?: boolean;
  /** How long a line may get before it comes in pieces. Defaults to 64 Ki characters. */
  maxLineChars?: number;
  signal?: AbortSignal;
}

export interface LogLine {
  stream: "stdout" | "stderr";
  line: string;
  /** RFC 3339, present when `timestamps` was requested. */
  timestamp?: string;
}

/** The place an exec runs. */
export interface ExecTarget {
  service: string;
  /** The task to run in. Without it, any running task of the service. */
  taskId?: string;
  /** Runs in this container instead of a task, for a Compose stack whose children have no tasks. */
  containerId?: string;
}

export interface ExecOptions extends ExecTarget {
  /** Run as an argument vector: nothing here ever passes through a shell on the panel's side. */
  command: string[];
  /** Set for a process that a later run of the panel must be able to end with `terminateExec`. */
  marker?: string;
  tty?: boolean;
  env?: string[];
  user?: string;
  workingDir?: string;
  /** The terminal's size from the first byte, so programs do not start at 80x24 and jump. */
  consoleSize?: { columns: number; rows: number };
}

/** A process Docker started with `execAttach`. */
export interface ExecState {
  running: boolean;
  /** Null while it is running, and when Docker never learned how it ended. */
  exitCode: number | null;
}

export interface ExecSession {
  /** Docker's own id for this process, for asking about it later. Only test doubles leave it out. */
  id?: string;
  stream: Duplex;
  /**
   * What it says on its error output, where that has a connection of its own: it can be heard while the
   * other output has to wait for somebody to take it.
   */
  messages?: Readable;
  resize(columns: number, rows: number): Promise<void>;
  /** The exit code once the process ends, or null when Docker does not report one. */
  exited(): Promise<number | null>;
  /**
   * Ends the process and whatever it started. Hanging up is not enough: with a TTY attached,
   * Docker leaves a process running after its client goes away. Only test doubles leave it out.
   */
  terminate?(): Promise<void>;
}

export interface VolumeInfo {
  name: string;
  driver: string;
  mountpoint: string;
  labels: Record<string, string>;
  createdAt: string | null;
  /** The driver's options it was made with. Left out by simulations that have none to report. */
  options?: Record<string, string>;
}

export interface CreateVolumeOptions {
  name: string;
  driver?: string;
  /** Driver-specific options, such as binding a `local` volume to a host directory. */
  driverOptions?: Record<string, string>;
  labels?: Record<string, string>;
}

export interface ImageDetail {
  /** The user the image runs as, as its USER line has it. Empty means root. */
  user: string;
  id: string;
  /** Registry digests, such as `repo@sha256:...`. Empty for an image that never saw a registry. */
  digests: string[];
  sizeBytes: number;
  labels: Record<string, string>;
  /** The processor it says it is made for, by the name Docker gives it, such as `arm64`. */
  architecture: string | null;
  /**
   * The folders it keeps apart from the rest, for data. Without a mount there, Docker gives each container a volume
   * of its own, which goes with it.
   */
  dataFolders: string[];
}

/** See {@link DockerDriver.readImage}. */
export interface ImageContents {
  /** What it starts, its entry point then its command. Empty when it doesn't say. */
  argv: string[];
  env: string[];
  /** The folder it starts in. */
  directory: string;
  /** How a file begins, links followed. Null when there is no file there. */
  head(path: string, bytes: number): Promise<Buffer | null>;
}

export interface PullProgress {
  status: string;
  id?: string;
  current?: number;
  total?: number;
}

export interface PullOptions {
  registryAuth?: RegistryAuth;
  /** Which build of the image, such as `linux/arm64`. The one made for this server when left out. */
  platform?: string;
  signal?: AbortSignal;
  onProgress?: (progress: PullProgress) => void;
}

/** Docker leaves figures out while a container starts or dies. Those are null, never zero. */
export interface TaskStats {
  taskId: string;
  slot: number | null;
  containerId: string;
  cpuPercent: number | null;
  /** What `cpuPercent` can reach for this task: 100 per core it may use. */
  cpuCapacityPercent: number | null;
  memoryUsedBytes: number | null;
  memoryLimitBytes: number | null;
  networkRxBytes: number | null;
  networkTxBytes: number | null;
  readAt: string;
}

export interface EngineInfo {
  version: string;
  apiVersion: string;
  operatingSystem: string;
  kernelVersion: string;
  /** The server's processor, by the name its kernel gives it, such as `x86_64`. */
  architecture: string;
  cores: number;
  memoryBytes: number;
  rootDir: string;
  swarm: SwarmState;
  /** False when the daemon's answer has no Swarm section at all, as on an engine built without it. */
  swarmAvailable: boolean;
  /** Whether this node can issue Swarm commands, which only a manager can. */
  swarmManager: boolean;
  /** The network and volume drivers the daemon says it has. Empty when it doesn't say. */
  networkDrivers: string[];
  volumeDrivers: string[];
  /**
   * Whether images are kept in containerd, as on a recent Docker. They are then kept apart from the cache
   * they were built with, which is a second copy of them, when the older store has both in the same files.
   */
  containerdImages: boolean;
  /** Docker leaves containers running while it restarts, a setting Swarm refuses to start with. */
  liveRestore: boolean;
  /** Docker confines its containers with SELinux, which keeps them from any folder not labelled for them. */
  selinux: boolean;
}

export interface EngineEventOptions {
  /** Seconds since the epoch: start from this point in the daemon's history. */
  since?: number;
  signal?: AbortSignal;
}

export interface EngineEvent {
  type: string;
  action: string;
  actorId: string;
  attributes: Record<string, string>;
  scope: string | null;
  /** Milliseconds since the epoch. */
  at: number;
}

export interface BuildCacheRecord {
  id: string;
  sizeBytes: number;
  inUse: boolean;
  shared: boolean;
  description: string;
  createdAt: string | null;
  lastUsedAt: string | null;
}

export interface EngineDiskUsage {
  imagesBytes: number;
  containersBytes: number;
  volumesBytes: number;
  buildCacheBytes: number;
  buildCache: BuildCacheRecord[];
}

export interface ImageInfo {
  id: string;
  /** Repository tags. Empty for a dangling image. */
  tags: string[];
  /** `repo@sha256:...`. A name to know it by, not a proof that a registry has it: see `imageOrigins`. */
  digests?: string[];
  sizeBytes: number;
  labels: Record<string, string>;
  createdAt: string | null;
}

export interface ContainerInfo {
  id: string;
  /** Without the leading slash. */
  name: string;
  image: string;
  imageId: string;
  state: string;
  labels: Record<string, string>;
  sizeBytes: number | null;
  /** The host ports it holds. Only a running container has any. */
  ports?: Array<{ protocol: "tcp" | "udp"; port: number }>;
  /** The names of the networks it is on, or was on when it stopped. */
  networks?: string[];
}

/** See {@link DockerDriver.containerWrites}. */
export interface ContainerWritesOptions {
  signal?: AbortSignal;
  /** Asked of every path, in no order that can be counted on. */
  wants?: (path: string) => boolean;
}

export interface ContainerWrites {
  /** Null for a container that never started. */
  startedAt: string | null;
  /** What it added to its image, or changed there: files, and the folders that hold them. */
  paths: Array<{ path: string; inImage: boolean }>;
  /** Where something is mounted in it. A path may be there too, as an empty file or folder that holds the place. */
  mounted: string[];
  /** Folders its image keeps apart with nothing mounted there. What they hold is not among the paths. */
  nameless: string[];
}

export interface PathInfo {
  isFolder: boolean;
  bytes: number;
  modifiedAt: string;
  /** For a link, the path it leads to in the end. */
  leadsTo: string | null;
}

/** See {@link DockerDriver.copyIntoVolume}. */
export interface CopyIntoVolumeOptions {
  container: string;
  /** Where the container has it, with no link on the way. */
  from: string;
  /** Where the volume is to be mounted. */
  path: string;
  volume: string;
  image: string;
  /** Asked of every file and folder there, by its path in the container. */
  wants: (entry: { path: string; isFolder: boolean; modifiedAt: number }) => boolean;
  maxBytes: number;
  signal?: AbortSignal;
}

/** A container the panel runs itself, outside Swarm. */
export interface PlainContainerSpec {
  name: string;
  image: string;
  env: string[];
  labels: Record<string, string>;
  /** Host folders bound into it. */
  binds: Array<{ source: string; target: string; readOnly?: boolean }>;
  /** Host ports it publishes, each to the same port inside it, over TCP. */
  ports: number[];
  /** The same over UDP. */
  udpPorts?: number[];
  /**
   * The networks it joins before it first starts. It is created on Docker's default bridge, which
   * carries its published ports: a Swarm network as its main one would keep it from starting whenever
   * nothing else holds that network on this node, as after a reboot.
   */
  networks: string[];
  /** How long it gets to stop before Docker kills it. */
  stopTimeoutSeconds: number;
  /** Runs this instead of the image's own program, whose health check then means nothing. */
  command?: string[];
  /**
   * Shuts it in: these Linux capabilities and no other, and nothing it can write to but `/run`, which is
   * in memory. Left out, it runs as Docker runs any container.
   */
  confined?: {
    capabilities: string[];
    /** Kernel settings of its own network. */
    sysctls: Record<string, string>;
  };
  /** The most it may take of the server. It is killed past the memory, and refused another process past those. */
  limits?: { memoryBytes: number; cpus: number; processes: number };
  /** Where names go that none of its networks knows. Left out, to the servers of its host. */
  nameServers?: string[];
}

/** What a container is on one network. */
export interface NetworkEndpoint {
  /** Names it answers to there, besides its own. */
  aliases?: readonly string[];
  /** An address of its own choosing, for one the others have to find without asking. */
  address?: string;
}

export interface ContainerEnd {
  /** Null for one that never started. */
  endedAt: string | null;
  exitCode: number;
  /** Whether its health check failed as often in a row as it may. Docker has it stop for that, and it can end well. */
  unhealthy: boolean;
  /** Whether Linux stopped a program in it for lack of memory since it started: its main one, or one it did without. */
  outOfMemory: boolean;
  /** Null when it may use all the server has. */
  memoryLimitBytes: number | null;
}

export interface PlainContainerInfo {
  id: string;
  /** Without the leading slash. */
  name: string;
  image: string;
  /** created, running, restarting, paused, exited or dead. */
  state: string;
  /** Null while it has never exited. */
  exitCode: number | null;
  /** Null for a container that never started. */
  startedAt: string | null;
  /** How many times Docker restarted it by its restart policy. */
  restartCount: number;
  /** False when nothing stops its log from growing, as for a container made before these had a limit. */
  logsBounded: boolean;
  env: string[];
  labels: Record<string, string>;
  binds: Array<{ source: string; target: string }>;
  /** Over TCP. */
  ports: number[];
  udpPorts: number[];
  /** The networks it is on, and its address there while it runs. */
  networks: Array<{ id: string; name: string; address: string | null }>;
}

/** A container Docker Compose started: what a stack's state is read from. */
export interface ComposeContainerInfo {
  id: string;
  /** Without the leading slash. */
  name: string;
  image: string;
  /** The Compose project, which is the service's qualified name. */
  project: string;
  /** The name of the child in the Compose file. */
  child: string;
  /** Which replica of the child this is. */
  number: number;
  state: string;
  /** Docker's own sentence, such as `Up 3 minutes (healthy)` or `Exited (137) 2 minutes ago`. */
  status: string;
  /** Parsed from `status`. Null while the container has not exited. */
  exitCode: number | null;
  health: "healthy" | "unhealthy" | "starting" | null;
  /** Published ports, as `8080:80/tcp`. */
  ports: string[];
  /** Left out by simulations that have none to report. */
  labels?: Record<string, string>;
  /** The networks it is attached to, by name. Left out by simulations that have none to report. */
  networks?: string[];
  /**
   * What it mounts with bind mounts: the host path, and whether the container may write there. Left out
   * by simulations that have none to report.
   */
  binds?: Array<{ source: string; rw: boolean }>;
  /** Docker's volumes it mounts, by name, and where. Left out by simulations that have none to report. */
  volumes?: Array<{ name: string; target: string }>;
}

/**
 * Marks a container the panel runs for itself and throws away: a helper, or a build's tool. One still
 * there when the panel starts was left by the run before, and is removed.
 */
export const HELPER_LABEL = "opsifier.helper";

export interface HelperOptions {
  image: string;
  /** Run as an argument vector. Nothing here passes through a shell on the panel's side. */
  command: string[];
  binds?: string[];
  privileged?: boolean;
  hostPid?: boolean;
  hostNetwork?: boolean;
  signal?: AbortSignal;
  /** How long it may take to end by itself once `signal` aborts, for one with something to put away. Killed otherwise. */
  stopGraceSeconds?: number;
}

/** A helper with no network, no Linux capability, and nothing it can write to but its binds and `/run`. */
export interface PipedHelperOptions extends Pick<HelperOptions, "image" | "command" | "binds"> {
  /** The `uid:gid` it runs as. */
  user: string;
  env?: string[];
}

export interface HelperResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** Everything a driver reports that the caller may want to act on. */
export class DockerDriverError extends Error {
  override readonly name = "DockerDriverError";

  constructor(
    message: string,
    /** The HTTP status from the Docker API, when there was one. */
    readonly statusCode?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export class InvalidDockerInputError extends DockerDriverError {}

/** The image is there, and not for the processor it was asked for. */
export class OtherProcessorError extends DockerDriverError {}

/** A command that was refused because this daemon can't run it. Nothing was sent to Docker. */
export class DockerUnsupportedError extends DockerDriverError {
  constructor(message: string) {
    super(message, 503);
  }
}

// Docker requires service names to be valid DNS labels.
const SERVICE_NAME = /^[a-zA-Z0-9](?:[a-zA-Z0-9_-]{0,61}[a-zA-Z0-9])?$/;
const NETWORK_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/;
/** A container's name or id. */
const CONTAINER_REF = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const IMAGE_REFERENCE =
  /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?(?::[0-9]{1,5})?\/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[\w][\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;

function assertMatches(pattern: RegExp, value: string, what: string): void {
  if (!pattern.test(value)) {
    throw new InvalidDockerInputError(`Invalid ${what}: ${JSON.stringify(value)}.`);
  }
}

export const assertServiceName = (name: string): void => assertMatches(SERVICE_NAME, name, "service name");
export const assertNetworkName = (name: string): void => assertMatches(NETWORK_NAME, name, "network name");
export const assertVolumeName = (name: string): void => assertMatches(VOLUME_NAME, name, "volume name");
export const assertContainerRef = (ref: string): void => assertMatches(CONTAINER_REF, ref, "container");

export function assertImageReference(ref: string): void {
  assertMatches(IMAGE_REFERENCE, ref, "image reference");
  if (ref.length > 512) {
    throw new InvalidDockerInputError("Invalid image reference: too long.");
  }
}

export function assertServiceSpec(spec: SwarmServiceSpec): void {
  assertServiceName(spec.Name);
  assertImageReference(spec.TaskTemplate.ContainerSpec.Image);
}
