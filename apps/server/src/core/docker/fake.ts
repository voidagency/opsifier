import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { ArchiveTooLargeError } from "./archive-filter";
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
  type HelperOptions,
  type HelperResult,
  type ImageContents,
  type ImageDetail,
  type ImageInfo,
  type LogLine,
  type LogOptions,
  type NetworkEndpoint,
  type NetworkInfo,
  type NodeInfo,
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
  type TaskAccess,
  type TaskInfo,
  type TaskState,
  type TaskStats,
  type VolumeInfo,
} from "./driver";

/** The order a healthy task moves through, one step per tick. */
const STARTUP: readonly TaskState[] = [
  "new",
  "pending",
  "assigned",
  "accepted",
  "preparing",
  "starting",
  "running",
];
const MAX_LOG_LINES = 1000;
/** `df -kP` on the simulated host: 200 GiB, half of it free. */
const SIMULATED_DISK_FREE =
  "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/fake 209715200 104857600 104857600 50% /host\n";
/** What rsync says of two folders where a few files differ. It names what is only here when it is asked to. */
const simulatedFiles = ({ command }: PipedHelperOptions): string => {
  const deleting = command.includes("--delete-after");
  return [
    ">f+++++++++ 184320 2026-12/brochure.pdf",
    ">f+++++++++ 96256 2026-12/team.jpg",
    ">f.st...... 40960 logo.png",
    ...(deleting ? ["*deleting   0 old/banner.jpg"] : []),
    "",
    "Number of files: 1284 (reg: 1210, dir: 74)",
    "Number of created files: 2 (reg: 2)",
    `Number of deleted files: ${deleting ? "1 (reg: 1)" : "0"}`,
    "Number of regular files transferred: 3",
    "Total file size: 734003200 bytes",
    "Total transferred file size: 321536 bytes",
    "",
  ].join("\n");
};
const FAKE_CPU_CORES = 4;
/** How a program made for a processor begins, which is all anybody reads of it. */
const fakeProgram = (processor: string): Buffer => {
  const head = Buffer.alloc(64);
  head.write("7f454c46020101", 0, "hex");
  head.writeUInt16LE({ amd64: 62, arm64: 183 }[processor] ?? 22, 18);
  return head;
};
const DEFAULT_TAIL = 100;
const CTRL_C = "\u0003";
const CTRL_D = "\u0004";

function swarmNetwork(name: string): NetworkInfo {
  return {
    id: randomUUID(),
    name,
    driver: "overlay",
    scope: "swarm",
    attachable: name === "opsifier",
    labels: {},
    subnets: [name === "opsifier" ? "10.0.1.0/24" : "10.0.0.0/24"],
  };
}

/** An id a real daemon could have given: the same content always gets the same one. */
const fakeImageId = (seed: string): string => `sha256:${createHash("sha256").update(seed).digest("hex")}`;

/** The repository of a reference: everything but its tag and digest. */
function imageRepository(ref: string): string {
  const name = ref.split("@", 1)[0] as string;
  const colon = name.lastIndexOf(":");
  return colon > name.lastIndexOf("/") ? name.slice(0, colon) : name;
}

/** What a simulated registry answers when it is asked for an image. */
export type RegistryReply = { digest: string } | { refusal: string };

/** What a container wrote at a path. A folder has no content. */
interface FakeWrite {
  content?: string;
  at: Date;
  inImage: boolean;
}

interface FakeTask extends TaskInfo {
  mounts: NonNullable<SwarmServiceSpec["TaskTemplate"]["ContainerSpec"]["Mounts"]>;
  /** Set while the task is being replaced or removed. */
  stopping: boolean;
  memoryLimitBytes: number | null;
  /** Whether it ended for lack of memory. */
  starved: boolean;
  /** When its container started, which Swarm says nothing of. */
  startedAt: string | null;
  /** What its container was given, from the service's spec when the task was made. */
  access: TaskAccess;
}

/** One exec session, so tests can see what was run and whether it was closed. */
export interface FakeExec {
  /** Docker's id for the process. */
  id: string;
  options: ExecOptions;
  stream: Duplex;
  resizes: Array<{ columns: number; rows: number }>;
  terminated: boolean;
  /** Every byte the program was sent, so tests can see what reached it. */
  input: number[];
  state: ExecState;
  /** Ends a script run as if its shell had exited with this code. */
  exit(code: number): void;
}

interface LogSource {
  logs: LogLine[];
  /** Called with each new line, and with nothing when the source goes away. */
  listeners: Set<(line?: LogLine) => void>;
}

interface FakeService extends ServiceInfo, LogSource {
  tasks: FakeTask[];
}

/** A container the panel runs itself, outside Swarm. Its logs live with the containers' own. */
interface FakePlainContainer {
  id: string;
  name: string;
  spec: PlainContainerSpec;
  state: "created" | "running" | "exited";
  exitCode: number | null;
  startedAt: string | null;
  restartCount: number;
  /** The networks it is on, by their names, and what it is there. */
  networks: Map<string, NetworkEndpoint>;
}

export interface FakeDriverOptions {
  /** How often tasks advance a state. */
  tickMs?: number;
  /** Whether the node already belongs to a swarm. Defaults to true, as after the installer. */
  swarmActive?: boolean;
  /** The swarm this node is in cannot be managed from here. Defaults to a manager. */
  swarmWorker?: boolean;
  nodeAddr?: string;
}

type Operation = Exclude<keyof DockerDriver, "kind">;

/** What a simulated command prints, and what it exits with. */
export interface FakeExecReply {
  output: string;
  /** What it says on its other output. */
  errors?: string;
  exitCode: number;
}

/**
 * A reply worked out from what the command was given on its standard input, once that is closed. A
 * promise holds the command running until it settles.
 */
export type FakeExecResponder = (input: string) => FakeExecReply | Promise<FakeExecReply>;

/** What a {@link FakeExecConversation} can do each time it hears something. */
export interface FakeSpeaker {
  say(output: string): void;
  /** Ends by itself, as when the other side hangs up or was never there. */
  end(exitCode: number, errors?: string): void;
}

/**
 * A process that answers while its input is still open, as one that carries a protocol does. It hears its
 * input as it comes, says what it has to, and ends once its input does.
 */
export interface FakeExecConversation {
  heard(piece: Buffer, speaker: FakeSpeaker): void;
}

/** Says which of the two outputs it is, as everything Docker sends does. */
function framed(output: 1 | 2, text: string): Buffer {
  const part = Buffer.from(text);
  const header = Buffer.alloc(8);
  header.writeUInt8(output, 0);
  header.writeUInt32BE(part.length, 4);
  return Buffer.concat([header, part]);
}

const printed = ({ output, errors }: FakeExecReply): string | Buffer =>
  errors === undefined ? output : Buffer.concat([framed(1, output), framed(2, errors)]);

/** A process that says what it is told to, once its input has ended. Its errors go to `messages` if it has them. */
function scripted(reply: FakeExecReply | FakeExecResponder, messages?: PassThrough) {
  const state: ExecState = { running: true, exitCode: null };
  let finish: (code: number) => void = () => {};
  const exited = new Promise<number | null>((resolve) => {
    finish = (code) => {
      state.running = false;
      state.exitCode = code;
      resolve(code);
    };
    if (typeof reply !== "function") {
      queueMicrotask(() => finish(reply.exitCode));
    }
  });
  const input: Buffer[] = [];
  const say = (to: Duplex, answer: FakeExecReply) => {
    to.push(messages === undefined ? printed(answer) : framed(1, answer.output));
    to.push(null);
    messages?.end(framed(2, answer.errors ?? ""));
  };
  const stream = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      input.push(Buffer.from(chunk));
      callback();
    },
    final(callback) {
      if (typeof reply !== "function") {
        say(this, reply);
        callback();
        return;
      }
      // A responder answers what it was given, so it only ends once its input has.
      void Promise.resolve(reply(Buffer.concat(input).toString("utf8"))).then((answer) => {
        say(this, answer);
        callback();
        finish(answer.exitCode);
      });
    },
  });
  return { stream, state, exited };
}

/** The process of a {@link FakeExecConversation}. */
function conversing(conversation: FakeExecConversation) {
  const state: ExecState = { running: true, exitCode: null };
  let finish: (code: number | null) => void = () => {};
  const exited = new Promise<number | null>((resolve) => {
    finish = (code) => {
      if (state.running) {
        state.running = false;
        state.exitCode = code;
        resolve(code);
      }
    };
  });
  const end = (exitCode: number, errors?: string): void => {
    if (!stream.readableEnded && state.running) {
      if (errors !== undefined) {
        stream.push(framed(2, errors));
      }
      stream.push(null);
      // After what was said last has been taken, as with a real process.
      setImmediate(() => finish(exitCode));
    }
  };
  const stream = new Duplex({
    read() {},
    write(piece: Buffer, _encoding, callback) {
      conversation.heard(Buffer.from(piece), { say: (output) => this.push(framed(1, output)), end });
      callback();
    },
    final(callback) {
      end(0);
      callback();
    },
    destroy(error, callback) {
      finish(null);
      callback(error);
    },
  });
  return { stream, state, exited };
}

/**
 * An in-memory Docker: services get tasks that move through Swarm's states, produce logs and
 * can be exec'd into. `OPSIFIER_DRIVER=fake` uses it in development and tests.
 */
/** What every database script prints as its last act, so that scripts run against the fake succeed. */
const FAKE_SCRIPT_OK = "opsifier-ok";
/** Enough of a script's end to hold its last line, when the script is a database's whole content. */
const SCRIPT_END_BYTES = 256;

/**
 * What a script fed to a client on its input comes back with: the databases the container was made
 * with when it asks for them, then the word its last line has the client print.
 */
function fakeClientAnswer(input: readonly number[], env: readonly string[]): string {
  const end = Buffer.from(input.slice(-SCRIPT_END_BYTES)).toString("utf8");
  const said = /(?:\\echo |SELECT '|print\(["'])([\w-]+)[^\n]*\s*$/.exec(end)?.[1] ?? FAKE_SCRIPT_OK;
  const asksForDatabases = /FROM pg_database WHERE|FROM information_schema\.schemata/.test(end);
  const databases = asksForDatabases
    ? env.flatMap((line) => /^(?:POSTGRES_DB|MYSQL_DATABASE|MARIADB_DATABASE)=(.+)$/.exec(line)?.[1] ?? [])
    : [];
  return [...databases, said].join("\n");
}

export class FakeDriver implements DockerDriver {
  readonly kind = "fake";

  private readonly tickMs: number;
  private readonly nodeAddr: string;
  private readonly nodeId = randomUUID();
  private swarmState: SwarmInfo["state"];
  private isManager = true;
  private readonly networks = new Map<string, NetworkInfo>();
  private readonly services = new Map<string, FakeService>();
  private readonly volumes = new Map<string, VolumeInfo>();
  private readonly pulledImages = new Set<string>();
  /** What every name on this daemon points at. A name can move. An id can't. */
  private readonly imageNames = new Map<string, string>();
  /** The registry digest of an image that came from one, by image id. */
  private readonly imageDigests = new Map<string, readonly string[]>();
  private readonly imageLabels = new Map<string, Record<string, string>>();
  /** How many times a tag has been moved in the registry: the next pull gets something else. */
  private readonly registryMoves = new Map<string, number>();
  /** The labels a pull of an image brings, for the images the simulated registry describes. */
  private readonly registryLabels = new Map<string, Record<string, string>>();
  private builds = 0;
  private readonly failures = new Map<Operation, Error>();
  private readonly containerLogSources = new Map<string, LogSource>();
  /** By id. */
  private readonly plainContainers = new Map<string, FakePlainContainer>();
  /** How to end each helper with a terminal still attached. */
  private readonly openHelpers = new Set<() => void>();
  private timer: NodeJS.Timeout | undefined;

  /** Every exec session started so far, oldest first. */
  readonly execs: FakeExec[] = [];
  /** The markers `terminateExec` was asked to end, in order. */
  readonly endedMarkers: string[] = [];
  /** Runs first. Answering for a command replaces the simulation of a shell. */
  execHandler: ((options: ExecOptions) => FakeExecReply | FakeExecResponder | undefined) | undefined;
  /**
   * Asked before anything else, for a command that is talked with instead of only listened to. It says by
   * itself what happens when what it stands for does not run.
   */
  execConversation: ((options: ExecOptions) => FakeExecConversation | undefined) | undefined;

  constructor(options: FakeDriverOptions = {}) {
    this.tickMs = options.tickMs ?? 250;
    this.nodeAddr = options.nodeAddr ?? "203.0.113.10";
    this.swarmState = options.swarmActive === false ? "inactive" : "active";
    this.isManager = options.swarmWorker !== true;
    if (this.swarmState === "active") {
      this.addSwarmNetworks();
    }
  }

  /** When this names a reason for a service's spec, its tasks fail with it, as Swarm would report. */
  taskFailure: ((spec: SwarmServiceSpec) => string | null) | null = null;
  /** Whether a task that fails does for lack of memory. */
  starves: (spec: SwarmServiceSpec) => boolean = () => false;

  /** Makes the next call to `operation` reject, to exercise failure paths. */
  failNext(operation: Operation, error: Error = new DockerDriverError(`${operation} failed`, 500)): void {
    this.failures.set(operation, error);
  }

  /** Adds a line to a service's logs, as if one of its tasks had printed it. */
  writeLog(name: string, line: string, stream: LogLine["stream"] = "stdout"): void {
    this.appendLog(this.requireService(name), stream, line);
  }

  /** Whether a service has a task running: a stopped one has nothing to print. */
  isRunning(name: string): boolean {
    return this.services.get(name)?.tasks.some((task) => task.state === "running") ?? false;
  }

  /** Adds a line to one container's logs, as if a Compose child had printed it. */
  writeContainerLog(id: string, line: string, stream: LogLine["stream"] = "stdout"): void {
    this.appendLog(this.containerLogSource(id), stream, line);
  }

  /** Whether somebody waits for what this container prints next. */
  isFollowed(idOrName: string): boolean {
    return this.containerLogSource(idOrName).listeners.size > 0;
  }

  /** Ends what a service runs as its program would by itself, without an error. Swarm then goes by its rule. */
  endTasks(name: string): void {
    const service = this.requireService(name);
    const condition = service.spec.TaskTemplate.RestartPolicy?.Condition ?? "any";
    for (const task of service.tasks.filter(({ state, stopping }) => state === "running" && !stopping)) {
      this.setState(task, "complete", "finished");
      task.desiredState = "shutdown";
      if (condition === "any") {
        this.restartTask(service, task);
      }
    }
  }

  /** Advances every task one state without waiting for the timer. */
  advance(steps = 1): void {
    for (let step = 0; step < steps; step += 1) {
      this.tick();
    }
  }

  async ping(): Promise<void> {
    this.check("ping");
  }

  async swarmInfo(): Promise<SwarmInfo> {
    this.check("swarmInfo");
    const active = this.swarmState === "active";
    return {
      state: this.swarmState,
      nodeId: active ? this.nodeId : null,
      nodeAddr: active ? this.nodeAddr : null,
      isManager: active && this.isManager,
    };
  }

  async swarmInit(_options: SwarmInitOptions): Promise<{ nodeId: string }> {
    this.check("swarmInit");
    if (this.swarmState === "active") {
      throw new DockerDriverError("This node is already part of a swarm.", 503);
    }
    this.swarmState = "active";
    // A new Swarm has only Docker's own network: the panel's comes from `setup`.
    this.networks.set("ingress", swarmNetwork("ingress"));
    return { nodeId: this.nodeId };
  }

  async swarmLeave(options: { force?: boolean } = {}): Promise<void> {
    this.check("swarmLeave");
    if (this.swarmState !== "active" && this.swarmState !== "error" && this.swarmState !== "locked") {
      throw new DockerDriverError("This node is not part of a swarm.", 503);
    }
    if (this.isManager && options.force !== true) {
      throw new DockerDriverError("You are attempting to leave the swarm on a node that is a manager.", 503);
    }
    this.swarmState = "inactive";
    this.isManager = true;
    this.services.clear();
    this.networks.clear();
  }

  /** Nodes other than this one, as a test adds them to the swarm. */
  otherNodes: NodeInfo[] = [];

  async listNodes(): Promise<NodeInfo[]> {
    this.check("listNodes");
    if (this.swarmState !== "active") {
      throw new DockerDriverError("This node is not a swarm manager.", 503);
    }
    const self: NodeInfo = {
      id: this.nodeId,
      hostname: "fake-node",
      role: this.isManager ? "manager" : "worker",
      leader: this.isManager,
      state: "ready",
      availability: "active",
      address: this.nodeAddr,
      engineVersion: "29.1.0",
      os: "linux",
      architecture: "x86_64",
      cpus: 4,
      memoryBytes: 8 * 1024 ** 3,
    };
    return [self, ...this.otherNodes].map((node) => ({ ...node }));
  }

  /** What `swarmContents` answers. Tests change it to simulate a Swarm others have joined or filled. */
  swarmExtras: SwarmContents = { nodes: 1, secrets: 0, configs: 0 };

  async swarmContents(): Promise<SwarmContents> {
    this.check("swarmContents");
    return this.swarmExtras;
  }

  async listNetworks(): Promise<NetworkInfo[]> {
    this.check("listNetworks");
    return [...this.networks.values()].map((network) => ({ ...network }));
  }

  async inspectNetwork(name: string): Promise<NetworkInfo | null> {
    this.check("inspectNetwork");
    assertNetworkName(name);
    const network = this.networks.get(name);
    return network === undefined ? null : { ...network };
  }

  async createNetwork(options: CreateNetworkOptions): Promise<NetworkInfo> {
    this.check("createNetwork");
    assertNetworkName(options.name);
    this.requireSwarm();
    if (this.networks.has(options.name)) {
      throw new DockerDriverError(`network with name ${options.name} already exists`, 409);
    }
    const network: NetworkInfo = {
      id: randomUUID(),
      name: options.name,
      driver: options.driver ?? "overlay",
      scope: "swarm",
      attachable: options.attachable ?? false,
      labels: options.labels ?? {},
      internal: options.internal ?? false,
      subnets: [options.addresses?.subnet ?? `10.0.${this.networks.size}.0/24`],
    };
    this.networks.set(options.name, network);
    return { ...network };
  }

  async removeNetwork(name: string): Promise<void> {
    this.check("removeNetwork");
    assertNetworkName(name);
    const network = this.findNetwork(name);
    if (network === undefined) {
      return;
    }
    const user = [...this.plainContainers.values()].find((container) => container.networks.has(network.name));
    if (user !== undefined) {
      throw new DockerDriverError(
        `rpc error: code = FailedPrecondition desc = network ${network.id} is in use by task of container ${user.name}`,
        403,
      );
    }
    this.networks.delete(network.name);
  }

  async listServices(): Promise<ServiceInfo[]> {
    this.check("listServices");
    return [...this.services.values()].map(toServiceInfo);
  }

  async inspectService(name: string): Promise<ServiceInfo | null> {
    this.check("inspectService");
    assertServiceName(name);
    this.requireSwarm();
    const service = this.services.get(name);
    return service === undefined ? null : toServiceInfo(service);
  }

  async createService(spec: SwarmServiceSpec, _options?: RegistryOptions): Promise<ServiceInfo> {
    this.check("createService");
    assertServiceSpec(spec);
    this.requireSwarm();
    if (this.services.has(spec.Name)) {
      throw new DockerDriverError(`service ${spec.Name} already exists`, 409);
    }
    const now = new Date().toISOString();
    const service: FakeService = {
      id: randomUUID(),
      name: spec.Name,
      version: 1,
      spec,
      createdAt: now,
      updatedAt: now,
      tasks: [],
      logs: [],
      listeners: new Set(),
    };
    this.services.set(spec.Name, service);
    this.startTasks(service);
    this.startTimer();
    return toServiceInfo(service);
  }

  async updateService(
    name: string,
    spec: SwarmServiceSpec,
    _options?: RegistryOptions,
  ): Promise<ServiceInfo> {
    this.check("updateService");
    assertServiceName(name);
    assertServiceSpec(spec);
    const service = this.requireService(name);
    if (spec.Name !== name) {
      throw new DockerDriverError("A service cannot be renamed.", 400);
    }
    const { TaskTemplate, Mode, EndpointSpec } = service.spec;
    const isSame = isDeepStrictEqual(
      [TaskTemplate, Mode, EndpointSpec],
      [spec.TaskTemplate, spec.Mode, spec.EndpointSpec],
    );
    service.spec = spec;
    service.version += 1;
    service.updatedAt = new Date().toISOString();
    if (isSame) {
      // How tasks are to be replaced is no reason to replace them.
      return toServiceInfo(service);
    }
    for (const task of service.tasks) {
      if (!task.stopping) {
        task.stopping = true;
        task.desiredState = "shutdown";
      }
    }
    this.startTasks(service);
    this.startTimer();
    return toServiceInfo(service);
  }

  async removeService(name: string): Promise<void> {
    this.check("removeService");
    assertServiceName(name);
    const service = this.services.get(name);
    if (service === undefined) {
      return;
    }
    this.services.delete(name);
    for (const listener of service.listeners) {
      listener();
    }
  }

  async taskAccess(taskId: string): Promise<TaskAccess | null> {
    this.check("taskAccess");
    for (const service of this.services.values()) {
      const task = service.tasks.find((candidate) => candidate.id === taskId);
      if (task !== undefined) {
        return { binds: [...task.access.binds], capabilityAdd: [...task.access.capabilityAdd] };
      }
    }
    return null;
  }

  async listTasks(filter: { service?: string } = {}): Promise<TaskInfo[]> {
    this.check("listTasks");
    if (filter.service !== undefined) {
      assertServiceName(filter.service);
    }
    const services =
      filter.service === undefined
        ? [...this.services.values()]
        : [this.services.get(filter.service)].filter((service) => service !== undefined);
    return services.flatMap((service) => service.tasks.map(toTaskInfo));
  }

  async *serviceLogs(name: string, options: LogOptions = {}): AsyncGenerator<LogLine> {
    this.check("serviceLogs");
    assertServiceName(name);
    const service = this.requireService(name);
    yield* this.readLogs(service, options, () => this.services.get(name) === service);
  }

  async *containerLogs(id: string, options: LogOptions = {}): AsyncGenerator<LogLine> {
    this.check("containerLogs");
    const source = this.containerLogSource(id);
    yield* this.readLogs(
      source,
      options,
      () =>
        this.composeContainers.some((container) => container.id === id && container.state === "running") ||
        this.findPlainContainer(id)?.state === "running",
    );
  }

  private async *readLogs(
    source: LogSource,
    options: LogOptions,
    alive: () => boolean,
  ): AsyncGenerator<LogLine> {
    const tail = options.tail ?? DEFAULT_TAIL;
    for (const line of tail > 0 ? source.logs.slice(-tail) : []) {
      yield this.renderLine(line, options);
    }
    if (options.follow !== true) {
      return;
    }

    const incoming: LogLine[] = [];
    let wake: (() => void) | undefined;
    const onLine = (line?: LogLine) => {
      if (line !== undefined) {
        incoming.push(line);
      }
      wake?.();
    };
    const onAbort = () => wake?.();
    source.listeners.add(onLine);
    options.signal?.addEventListener("abort", onAbort);
    try {
      while (options.signal?.aborted !== true && alive()) {
        const line = incoming.shift();
        if (line === undefined) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
        } else {
          yield this.renderLine(line, options);
        }
      }
    } finally {
      source.listeners.delete(onLine);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  /** Whether a service has a task that runs, as whoever connects to it would find out. */
  isServiceRunning(name: string): boolean {
    return this.services.get(name)?.tasks.some((task) => task.state === "running") ?? false;
  }

  async execAttach(options: ExecOptions): Promise<ExecSession> {
    this.check("execAttach");
    assertServiceName(options.service);
    const conversation = this.execConversation?.(options);
    if (conversation !== undefined) {
      return this.recordedExec(options, conversing(conversation));
    }
    if (options.containerId === undefined) {
      const service = this.requireService(options.service);
      const running = service.tasks.filter(
        (task) => task.state === "running" && (options.taskId === undefined || task.id === options.taskId),
      );
      if (running.length === 0) {
        throw new DockerDriverError(`No running task for service ${options.service}.`, 409);
      }
    } else if (
      !this.composeContainers.some((container) => container.id === options.containerId) &&
      !this.services
        .get(options.service)
        ?.tasks.some((task) => task.state === "running" && task.containerId === options.containerId) &&
      this.findPlainContainer(options.containerId)?.state !== "running"
    ) {
      throw new DockerDriverError(`No such container: ${options.containerId}.`, 404);
    }

    const reply = this.execHandler?.(options);
    if (reply !== undefined) {
      return this.recordedExec(options, scripted(reply));
    }

    let resolveExit: (code: number | null) => void = () => {};
    const exited = new Promise<number | null>((resolve) => {
      resolveExit = resolve;
    });
    // A saved script runs under watch: no terminal to type into, and it ends on its own.
    const isScript = options.tty === false && options.marker !== undefined;
    const env = this.services.get(options.service)?.spec.TaskTemplate.ContainerSpec.Env ?? [];
    const state: ExecState = { running: true, exitCode: null };
    const finish = (code: number | null) => {
      if (state.running) {
        state.running = false;
        state.exitCode = code;
      }
      resolveExit(code);
    };
    let buffered = "";
    const input: number[] = [];
    const stream = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, callback) {
        for (const byte of chunk) {
          input.push(byte);
        }
        const text = chunk.toString("utf8");
        // Only a terminal prints back what it is given.
        if (options.tty === false) {
          callback();
          return;
        }
        // What a real terminal's line discipline does with these two keys.
        if (text === CTRL_C) {
          buffered = "";
          this.push(`^C\r\n$ `);
          callback();
          return;
        }
        if (text === CTRL_D && buffered === "") {
          this.push(null);
          setImmediate(() => finish(0));
          callback();
          return;
        }
        this.push(text);
        buffered += text;
        const lines = buffered.split(/\r?\n/);
        buffered = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim() === "exit") {
            this.push(null);
            // After the data events already scheduled, as with a real process.
            setImmediate(() => finish(0));
            break;
          }
          this.push(`fake: ${line}\r\n$ `);
        }
        callback();
      },
      final(callback) {
        // A saved script plays out by itself. Any other script without a terminal gets the answer
        // its last line asks for.
        if (!isScript) {
          if (options.tty === false) {
            this.push(`${fakeClientAnswer(input, env)}\n`);
          }
          finish(0);
        }
        callback();
      },
      destroy(error, callback) {
        finish(null);
        callback(error);
      },
    });
    if (options.tty !== false) {
      stream.push(`Connected to ${options.service} (fake)\r\n$ `);
    }

    const exec: FakeExec = {
      id: randomUUID().replaceAll("-", ""),
      options,
      stream,
      resizes: [],
      terminated: false,
      input,
      state,
      exit: (code) => {
        if (state.running) {
          finish(code);
          stream.push(null);
        }
      },
    };
    this.execs.push(exec);
    if (isScript) {
      void this.playScript(exec);
    }
    return {
      id: exec.id,
      stream,
      resize: async (columns, rows) => {
        exec.resizes.push({ columns, rows });
      },
      exited: () => exited,
      terminate: async () => {
        exec.terminated = true;
        // Like a real kill: the process is gone, and what it was doing with it.
        if (state.running) {
          state.running = false;
          state.exitCode = 137;
        }
        stream.destroy();
      },
    };
  }

  /** A process whose whole output is known: it prints it and exits as soon as its input ends. */
  private recordedExec(
    options: ExecOptions,
    { stream, state, exited }: ReturnType<typeof scripted | typeof conversing>,
  ): ExecSession {
    const exec: FakeExec = {
      id: randomUUID().replaceAll("-", ""),
      options,
      stream,
      resizes: [],
      terminated: false,
      input: [],
      state,
      exit: () => {},
    };
    this.execs.push(exec);
    return { id: exec.id, stream, resize: async () => {}, exited: () => exited };
  }

  /** Just enough of a shell for a saved script to be seen running: `echo`, `sleep` and `exit`. */
  private async playScript(exec: FakeExec): Promise<void> {
    const body = exec.options.command.at(-1) ?? "";
    for (const raw of body.split("\n")) {
      if (!exec.state.running) {
        return;
      }
      const line = raw.trim();
      const sleeping = /^sleep\s+(\d+(?:\.\d+)?)$/.exec(line);
      const exiting = /^exit(?:\s+(\d+))?$/.exec(line);
      if (sleeping !== null) {
        await new Promise((resolve) => setTimeout(resolve, Number(sleeping[1]) * 1000).unref());
      } else if (exiting !== null) {
        exec.exit(Number(exiting[1] ?? 0));
        return;
      } else if (line.startsWith("echo ")) {
        exec.stream.push(`${line.slice("echo ".length)}\n`);
      } else if (line !== "") {
        exec.stream.push(`fake: ${line}\n`);
      }
    }
    exec.exit(0);
  }

  async inspectExec(id: string): Promise<ExecState | null> {
    this.check("inspectExec");
    const exec = this.execs.find((candidate) => candidate.id === id);
    return exec === undefined ? null : { ...exec.state };
  }

  async terminateExec(options: ExecTarget & { marker: string }): Promise<void> {
    this.check("terminateExec");
    assertServiceName(options.service);
    this.endedMarkers.push(options.marker);
    for (const exec of this.execs.filter((candidate) => candidate.options.marker === options.marker)) {
      exec.terminated = true;
      if (exec.state.running) {
        exec.state.running = false;
        exec.state.exitCode = 137;
      }
      exec.stream.destroy();
    }
  }

  async listVolumes(): Promise<VolumeInfo[]> {
    this.check("listVolumes");
    return [...this.volumes.values()].map((volume) => ({ ...volume }));
  }

  async inspectVolume(name: string): Promise<VolumeInfo | null> {
    this.check("inspectVolume");
    assertVolumeName(name);
    const volume = this.volumes.get(name);
    return volume === undefined ? null : { ...volume };
  }

  async createVolume(options: CreateVolumeOptions): Promise<VolumeInfo> {
    this.check("createVolume");
    assertVolumeName(options.name);
    const existing = this.volumes.get(options.name);
    if (existing !== undefined) {
      return { ...existing };
    }
    const volume = emptyVolume(options);
    this.volumes.set(options.name, volume);
    return { ...volume };
  }

  async removeVolume(name: string, _options?: { force?: boolean }): Promise<void> {
    this.check("removeVolume");
    assertVolumeName(name);
    if (this.volumes.delete(name)) {
      const freed = this.volumeBytesFreed.get(name) ?? 0;
      this.disk = { ...this.disk, volumesBytes: Math.max(0, this.disk.volumesBytes - freed) };
    }
  }

  /** The simulated server's processor, by the name images give it. */
  private get processor(): string {
    return this.engine.architecture === "aarch64" ? "arm64" : "amd64";
  }

  /** The builds the simulated registry has of an image, where there isn't one for every server. */
  private readonly platforms = new Map<string, readonly string[]>();
  /** The processor an image was fetched for, by id. */
  private readonly fetchedFor = new Map<string, string>();
  /** What the program of an image is made for, by the image's name, where it isn't what the image says. */
  readonly programs = new Map<string, string>();

  /** Puts builds of an image in the simulated registry, such as `linux/arm64`, and no others. */
  publishFor(ref: string, platforms: readonly string[]): void {
    this.platforms.set(ref, platforms);
  }

  /** The builds there are of an image, asked by its name or by its digest. */
  private platformsOf(ref: string): readonly string[] {
    const named = ref.includes("@")
      ? [...this.platforms.keys()].find((name) => imageRepository(name) === imageRepository(ref))
      : undefined;
    return this.platforms.get(ref) ?? this.platforms.get(named ?? "") ?? ["linux/amd64", "linux/arm64"];
  }

  /**
   * What a registry that is simulated too says to whoever asks it for an image: the digest of what it has
   * under that name, or why it gives nothing. Undefined for any other registry, where every image is found.
   */
  askRegistry: (ref: string, as: RegistryAuth | undefined) => RegistryReply | undefined = () => undefined;

  /** The digest a simulated registry gives an image, and null for one of any other registry. */
  private digestIn(ref: string, as: RegistryAuth | undefined): string | null {
    const reply = this.askRegistry(ref, as);
    if (reply !== undefined && "refusal" in reply) {
      throw new DockerDriverError(reply.refusal, 500);
    }
    return reply?.digest ?? null;
  }

  async publishedPlatforms(
    ref: string,
    { registryAuth }: { registryAuth?: RegistryAuth } = {},
  ): Promise<string[]> {
    this.check("publishedPlatforms");
    assertImageReference(ref);
    this.digestIn(ref, registryAuth);
    return [...this.platformsOf(ref)];
  }

  async pullImage(ref: string, options: PullOptions = {}): Promise<void> {
    this.check("pullImage");
    assertImageReference(ref);
    const held = this.digestIn(ref, options.registryAuth);
    const platform = options.platform ?? `linux/${this.processor}`;
    if (!this.platformsOf(ref).includes(platform)) {
      throw new OtherProcessorError(
        `The image ${ref} is not made for this server's processor (${platform}). Use one that is, or run it on a server with another processor.`,
        404,
      );
    }
    const steps = ["Pulling fs layer", "Downloading", "Verifying Checksum", "Extracting", "Pull complete"];
    for (const [index, status] of steps.entries()) {
      options.signal?.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, Math.min(this.tickMs, 20)));
      options.signal?.throwIfAborted();
      options.onProgress?.({ status, id: "fake-layer", current: index + 1, total: steps.length });
    }
    options.onProgress?.({ status: `Status: Downloaded newer image for ${ref}` });
    this.pulledImages.add(ref);
    const id = held ?? fakeImageId(`${ref}#${this.registryMoves.get(ref) ?? 0}`);
    this.imageNames.set(ref, id);
    // One image has a digest under every name it was pulled by.
    const digest = `${imageRepository(ref)}@${id}`;
    this.imageDigests.set(id, [...new Set([...(this.imageDigests.get(id) ?? []), digest])]);
    this.fetchedFor.set(id, platform.split("/")[1] ?? this.processor);
    const labels = this.registryLabels.get(ref);
    if (labels !== undefined) {
      this.imageLabels.set(id, { ...labels });
    }
  }

  /** Describes an image of the simulated registry: a pull of it brings these labels. */
  publishImage(ref: string, labels: Record<string, string>): void {
    this.registryLabels.set(ref, { ...labels });
  }

  /** Moves a tag in the registry, so that the next pull of it brings a different image. */
  moveRegistryTag(ref: string): void {
    this.registryMoves.set(ref, (this.registryMoves.get(ref) ?? 0) + 1);
  }

  /** Moves a tag on this daemon to the image another name stands for, as `docker tag` would. */
  moveLocalTag(ref: string, to: string): void {
    const id = this.imageIdOf(to);
    if (id === undefined) {
      throw new Error(`No such image: ${to}`);
    }
    this.imageNames.set(ref, id);
  }

  /** What a build leaves on this daemon: every build makes an image of its own. */
  addBuiltImage(ref: string, labels: Record<string, string> = {}): void {
    this.builds += 1;
    const inherited = this.imageLabels.get(this.imageNames.get(ref) ?? "") ?? {};
    const id = fakeImageId(`${ref}#build-${this.builds}`);
    this.imageNames.set(ref, id);
    this.imageLabels.set(id, { ...inherited, ...labels });
  }

  /** The image a tag, an id or a digest reference stands for, if this daemon holds it. */
  private imageIdOf(ref: string): string | undefined {
    const named = this.imageNames.get(ref);
    if (named !== undefined) {
      return named;
    }
    const id = ref.includes("@") ? ref.slice(ref.indexOf("@") + 1) : ref;
    return [...this.imageNames.values()].includes(id) ? id : undefined;
  }

  /** The same user whichever name the image is looked up by. */
  private imageUser(ref: string, id: string): string {
    const name = [...this.imageNames].find(([name, named]) => named === id && this.imageUsers.has(name))?.[0];
    return this.imageUsers.get(ref) ?? this.imageUsers.get(name ?? "") ?? "";
  }

  async inspectImage(ref: string): Promise<ImageDetail | null> {
    this.check("inspectImage");
    assertImageReference(ref);
    const listed = this.images.find((image) => image.tags.includes(ref) || image.id === ref);
    if (listed !== undefined) {
      return {
        id: listed.id,
        digests: [],
        sizeBytes: listed.sizeBytes,
        labels: listed.labels,
        user: this.imageUsers.get(ref) ?? "",
        architecture: this.processor,
        dataFolders: this.told(this.imageDataFolders, ref) ?? [],
      };
    }
    const id = this.imageIdOf(ref);
    if (id === undefined) {
      return null;
    }
    return {
      id,
      digests: [...(this.imageDigests.get(id) ?? [])],
      sizeBytes: 1024,
      labels: this.imageLabels.get(id) ?? {},
      user: this.imageUser(ref, id),
      architecture: this.fetchedFor.get(id) ?? this.processor,
      dataFolders: this.told(this.imageDataFolders, ref) ?? [],
    };
  }

  /** The names an image goes by, itself included. */
  private namesOf(ref: string): string[] {
    const id = this.imageIdOf(ref);
    return [ref, ...[...this.imageNames].filter(([, named]) => named === id).map(([name]) => name)];
  }

  async readImage<T>(ref: string, read: (image: ImageContents) => Promise<T>): Promise<T> {
    this.check("readImage");
    const image = await this.inspectImage(ref);
    if (image === null) {
      throw new DockerDriverError(`No such image: ${ref}`, 404);
    }
    const told = this.namesOf(ref).find((name) => this.programs.has(name));
    const program = this.programs.get(told ?? "") ?? image.architecture ?? this.processor;
    return read({
      argv: ["/usr/local/bin/start"],
      env: ["PATH=/usr/local/bin:/usr/bin"],
      directory: "/",
      head: async (path, bytes) =>
        path === "/usr/local/bin/start" ? fakeProgram(program).subarray(0, bytes) : null,
    });
  }

  /** Where images were fetched from, by id, for tests. */
  readonly origins = new Map<string, string[]>();

  async imageOrigins(id: string): Promise<string[]> {
    this.check("imageOrigins");
    return this.origins.get(id) ?? [];
  }

  async tagImage(ref: string, target: string): Promise<void> {
    this.check("tagImage");
    assertImageReference(ref);
    assertImageReference(target);
    const image = await this.inspectImage(ref);
    if (image === null) {
      throw new DockerDriverError(`No such image: ${ref}`, 404);
    }
    this.imageNames.set(target, image.id);
  }

  /** Puts an image on this daemon, as a build would. */
  addLocalImage(ref: string): void {
    this.imageNames.set(ref, fakeImageId(ref));
  }

  async imageExposedPorts(ref: string): Promise<number[]> {
    this.check("imageExposedPorts");
    assertImageReference(ref);
    return this.pulledImages.has(ref) ? [80] : [];
  }

  async listComposeContainers(project?: string): Promise<ComposeContainerInfo[]> {
    this.check("listComposeContainers");
    return this.composeContainers.filter(
      (container) => project === undefined || container.project === project,
    );
  }

  /** The containers of a simulated stack, as a test or the fake `docker compose` left them. */
  readonly composeContainers: ComposeContainerInfo[] = [];
  /** When each of those last started, by its id. */
  readonly composeStarts = new Map<string, string>();

  async containerStats(id: string, _options?: { signal?: AbortSignal }): Promise<TaskStats | null> {
    this.check("containerStats");
    const plain = this.findPlainContainer(id);
    if (plain !== undefined) {
      return plain.state !== "running"
        ? null
        : {
            taskId: plain.id,
            slot: 1,
            containerId: plain.id,
            cpuPercent: 1.5,
            cpuCapacityPercent: FAKE_CPU_CORES * 100,
            memoryUsedBytes: 48 * 1024 * 1024,
            memoryLimitBytes: null,
            networkRxBytes: 4096,
            networkTxBytes: 8192,
            readAt: new Date().toISOString(),
          };
    }
    const container = this.composeContainers.find((candidate) => candidate.id === id);
    if (container === undefined || container.state !== "running") {
      return null;
    }
    return {
      taskId: id,
      slot: container.number,
      containerId: id,
      cpuPercent: 2.5,
      cpuCapacityPercent: FAKE_CPU_CORES * 100,
      memoryUsedBytes: 32 * 1024 * 1024,
      memoryLimitBytes: 512 * 1024 * 1024,
      networkRxBytes: 1024,
      networkTxBytes: 2048,
      readAt: new Date().toISOString(),
    };
  }

  async serviceStats(name: string, _options?: { signal?: AbortSignal }): Promise<TaskStats[]> {
    this.check("serviceStats");
    assertServiceName(name);
    return this.requireService(name)
      .tasks.filter((task) => task.state === "running")
      .map((task, index) => ({
        taskId: task.id,
        slot: task.slot,
        containerId: task.containerId ?? task.id,
        cpuPercent: 1.5 + index,
        cpuCapacityPercent: (task.cpuLimitCores ?? FAKE_CPU_CORES) * 100,
        memoryUsedBytes: 64 * 1024 * 1024,
        memoryLimitBytes: 512 * 1024 * 1024,
        networkRxBytes: 1024 * (index + 1),
        networkTxBytes: 2048 * (index + 1),
        readAt: new Date().toISOString(),
      }));
  }

  /** What `engineInfo` answers. Tests change it to simulate another daemon. */
  engine: EngineInfo = {
    version: "29.1.0",
    apiVersion: "1.52",
    operatingSystem: "Fake Linux",
    kernelVersion: "6.1.0",
    architecture: "x86_64",
    cores: 4,
    memoryBytes: 8 * 1024 ** 3,
    rootDir: "/var/lib/docker",
    swarm: "active",
    swarmAvailable: true,
    swarmManager: true,
    networkDrivers: ["bridge", "host", "ipvlan", "macvlan", "null", "overlay"],
    volumeDrivers: ["local"],
    containerdImages: true,
    liveRestore: false,
    selinux: false,
  };
  readonly images: ImageInfo[] = [];
  /** The USER line of an image. Images not listed here run as root. */
  readonly imageUsers = new Map<string, string>();
  readonly containers: ContainerInfo[] = [];
  /** The ids of plain containers whose log has no limit, as those made by earlier versions. */
  readonly unboundedLogs = new Set<string>();
  /** A layer of the build cache to the one it is built on, which Docker keeps until the first is gone. */
  readonly builtOn = new Map<string, string>();
  /** Public so that a test can say how much of an image others have too, by its ID. */
  readonly sharedLayers = new Map<string, number>();

  disk: EngineDiskUsage = {
    imagesBytes: 0,
    containersBytes: 0,
    volumesBytes: 0,
    buildCacheBytes: 0,
    buildCache: [],
  };
  readonly helpers: HelperOptions[] = [];
  private readonly eventListeners = new Set<(event: EngineEvent) => void>();
  helperResult: (options: HelperOptions) => HelperResult = (options) => ({
    exitCode: 0,
    stdout: options.command[0] === "df" ? SIMULATED_DISK_FREE : "",
    stderr: "",
  });

  /** Every helper started with its input and its output connected, in order. */
  readonly pipedHelpers: PipedHelperOptions[] = [];
  /** What such a helper answers. Left alone, two folders of files that are nearly the same. */
  pipedHelper: (options: PipedHelperOptions) => FakeExecResponder = (options) => () => ({
    output: "",
    errors: simulatedFiles(options),
    exitCode: 0,
  });

  /** Delivers an event to everyone following `events`. */
  emitEvent(event: Partial<EngineEvent> & Pick<EngineEvent, "type" | "action">): void {
    const complete: EngineEvent = {
      actorId: "fake",
      attributes: {},
      scope: "local",
      at: Date.now(),
      ...event,
    };
    for (const listener of this.eventListeners) {
      listener(complete);
    }
  }

  async engineInfo(): Promise<EngineInfo> {
    this.check("engineInfo");
    return this.engine;
  }

  async *events(options: EngineEventOptions = {}): AsyncGenerator<EngineEvent> {
    this.check("events");
    const queue: EngineEvent[] = [];
    let wake: (() => void) | undefined;
    const listener = (event: EngineEvent) => {
      queue.push(event);
      wake?.();
    };
    this.eventListeners.add(listener);
    const abort = () => wake?.();
    options.signal?.addEventListener("abort", abort, { once: true });
    try {
      while (options.signal?.aborted !== true) {
        const next = queue.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      this.eventListeners.delete(listener);
      options.signal?.removeEventListener("abort", abort);
    }
  }

  async diskUsage(_options?: { signal?: AbortSignal }): Promise<EngineDiskUsage> {
    this.check("diskUsage");
    return this.disk;
  }

  async listBuildCache(_options?: { signal?: AbortSignal }): Promise<BuildCacheRecord[]> {
    this.check("listBuildCache");
    return [...this.disk.buildCache];
  }

  async imageSizes(_options?: { signal?: AbortSignal }): Promise<Map<string, number>> {
    this.check("imageSizes");
    return new Map(
      this.images.map(({ id, sizeBytes }) => [id, sizeBytes - (this.sharedLayers.get(id) ?? 0)]),
    );
  }

  async listImages(): Promise<ImageInfo[]> {
    this.check("listImages");
    return [...this.images];
  }

  async listContainers(_options?: { size?: boolean }): Promise<ContainerInfo[]> {
    this.check("listContainers");
    const plain = [...this.plainContainers.values()].map(
      (container): ContainerInfo => ({
        id: container.id,
        name: container.name,
        image: container.spec.image,
        imageId: this.imageNames.get(container.spec.image) ?? container.spec.image,
        state: container.state,
        labels: { ...container.spec.labels },
        sizeBytes: null,
        networks: [...container.networks.keys()],
        ...(container.state === "running"
          ? { ports: container.spec.ports.map((port) => ({ protocol: "tcp" as const, port })) }
          : {}),
      }),
    );
    return [...this.containers, ...plain];
  }

  /** What a container wrote beside its image and its mounts, by its id then by path. */
  private readonly written = new Map<string, Map<string, FakeWrite>>();
  /** The folders every image here has. What a container writes in another one makes it. */
  readonly imageFolders = new Set(["/", "/app", "/data", "/var"]);
  /** The files an image has, by path: what an empty volume starts with. */
  readonly imageFiles = new Map<string, Record<string, string>>();
  /** The folders an image keeps apart, by the image's name. */
  readonly imageDataFolders = new Map<string, string[]>();
  /** The containers held still now, and all those that ever were. */
  readonly held = new Set<string>();
  readonly everHeld: string[] = [];
  /** Runs while a volume is being filled. */
  whileFilling: (() => void | Promise<void>) | undefined;

  /** What a test said of an image, whichever of its names it used. */
  private told<T>(facts: ReadonlyMap<string, T>, ref: string): T | undefined {
    return facts.get(this.namesOf(ref).find((name) => facts.has(name)) ?? "");
  }

  /** The container of each task of a service that runs, the first one first. */
  containersOf(name: string): string[] {
    return this.requireService(name).tasks.flatMap(({ state, stopping, containerId }) =>
      state === "running" && !stopping && containerId !== null ? [containerId] : [],
    );
  }

  /** Has the container write a file of its own, now unless told when. */
  writeInContainer(
    container: string,
    path: string,
    content: string,
    { at = new Date(), inImage = false }: { at?: Date; inImage?: boolean } = {},
  ): void {
    const files = this.written.get(container) ?? new Map<string, FakeWrite>();
    for (let folder = dirname(path); folder !== "/"; folder = dirname(folder)) {
      files.set(folder, files.get(folder) ?? { at, inImage: this.imageFolders.has(folder) });
    }
    this.written.set(container, files.set(path, { content, at, inImage }));
  }

  private taskOf(container: string): FakeTask | undefined {
    return [...this.services.values()]
      .flatMap(({ tasks }) => tasks)
      .find(({ containerId }) => containerId === container);
  }

  async containerWrites(
    id: string,
    { signal, wants = () => true }: ContainerWritesOptions = {},
  ): Promise<ContainerWrites | null> {
    this.check("containerWrites");
    signal?.throwIfAborted();
    const task = this.taskOf(id);
    if (task === undefined) {
      return null;
    }
    const mounted = task.mounts.map(({ Target }) => Target);
    const dataFolders = this.told(this.imageDataFolders, task.image) ?? [];
    const nameless = dataFolders.filter((folder) => !mounted.includes(folder));
    // What a volume holds is not in the container's own files.
    const held = [...mounted, ...nameless].map((folder) => `${this.followed(folder)}/`);
    return {
      startedAt: task.createdAt,
      paths: [...(this.written.get(id) ?? [])]
        .filter(([path]) => !held.some((folder) => path.startsWith(folder)) && wants(path))
        .map(([path, { inImage }]) => ({ path, inImage })),
      mounted,
      nameless,
    };
  }

  /** Links the images have, and where each leads. What is written through one has to be given the path it leads to. */
  readonly imageLinks = new Map<string, string>();

  private followed(path: string): string {
    const folder = dirname(path);
    const place = folder === path ? path : join(this.followed(folder), basename(path));
    return this.imageLinks.get(place) ?? place;
  }

  async statInContainer(id: string, path: string): Promise<PathInfo | null> {
    this.check("statInContainer");
    const { content, at } = this.written.get(id)?.get(path) ?? {};
    const leadsTo = this.imageLinks.get(path) ?? null;
    return at === undefined && leadsTo === null
      ? null
      : {
          isFolder: leadsTo === null && content === undefined,
          bytes: Buffer.byteLength(content ?? ""),
          modifiedAt: (at ?? new Date(0)).toISOString(),
          leadsTo,
        };
  }

  async pauseContainer(id: string): Promise<void> {
    this.check("pauseContainer");
    if (this.taskOf(id)?.state !== "running") {
      throw new DockerDriverError(`Container ${id} is not running`, 409);
    }
    this.held.add(id);
    this.everHeld.push(id);
  }

  async resumeContainer(id: string): Promise<boolean> {
    this.check("resumeContainer");
    this.held.delete(id);
    return this.taskOf(id)?.state === "running";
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
    const folder = this.volumes.get(volume)?.options?.device;
    if (folder === undefined) {
      throw new DockerDriverError(`no such volume: ${volume}`, 404);
    }
    const write = async (name: string, content: string) => {
      const place = join(folder, name);
      await mkdir(dirname(place), { recursive: true });
      await writeFile(place, content);
    };
    if ((await readdir(folder)).length === 0) {
      for (const [file, content] of Object.entries(this.told(this.imageFiles, image) ?? {})) {
        if (file.startsWith(`${path}/`)) {
          await write(relative(path, file), content);
        }
      }
    }
    await this.whileFilling?.();
    this.check("copyIntoVolume");
    const copied = { files: 0, bytes: 0 };
    for (const [file, { content, at }] of this.written.get(container) ?? []) {
      signal?.throwIfAborted();
      const isFolder = content === undefined;
      const isUnder = file.startsWith(`${from}/`);
      if (!isUnder || !wants({ path: file, isFolder, modifiedAt: at.getTime() }) || isFolder) {
        continue;
      }
      copied.files += 1;
      copied.bytes += Buffer.byteLength(content);
      if (copied.bytes > maxBytes) {
        throw new ArchiveTooLargeError("There is not enough room for it.");
      }
      await write(relative(from, file), content);
    }
    return copied;
  }

  /** What `removeImage` was asked to remove, in order, for tests. */
  readonly removedImageReferences: string[] = [];

  /** What removing a volume gives back by Docker's count. */
  readonly volumeBytesFreed = new Map<string, number>();
  /** What removing an image gives back, when it shares layers. Otherwise its listed size. */
  readonly imageBytesFreed = new Map<string, number>();

  async removeImage(id: string): Promise<void> {
    this.removedImageReferences.push(id);
    this.check("removeImage");
    this.pulledImages.delete(id);
    this.imageNames.delete(id);
    for (const [name, named] of this.imageNames) {
      if (named === id) {
        this.imageNames.delete(name);
      }
    }
    const index = this.images.findIndex((image) => image.id === id || image.tags.includes(id));
    if (index !== -1) {
      const image = this.images[index] as ImageInfo;
      this.images.splice(index, 1);
      const freed = this.imageBytesFreed.get(image.id) ?? image.sizeBytes;
      this.disk = { ...this.disk, imagesBytes: Math.max(0, this.disk.imagesBytes - freed) };
    }
  }

  async removeContainer(id: string): Promise<void> {
    const plain = this.findPlainContainer(id);
    if (plain !== undefined) {
      if (plain.state === "running") {
        throw new DockerDriverError(
          `You cannot remove a running container ${plain.id}. Stop the container before attempting removal.`,
          409,
        );
      }
      this.plainContainers.delete(plain.id);
      return;
    }
    const index = this.containers.findIndex((container) => container.id === id);
    if (index !== -1) {
      const freed = this.containers[index]?.sizeBytes ?? 0;
      this.containers.splice(index, 1);
      this.disk = { ...this.disk, containersBytes: Math.max(0, this.disk.containersBytes - freed) };
    }
  }

  async createPlainContainer(spec: PlainContainerSpec): Promise<string> {
    this.check("createPlainContainer");
    assertContainerRef(spec.name);
    assertImageReference(spec.image);
    if (this.findPlainContainer(spec.name) !== undefined) {
      throw new DockerDriverError(`Conflict. The container name "/${spec.name}" is already in use.`, 409);
    }
    const joined = spec.networks.map((name) => {
      const network = this.findNetwork(name);
      if (network === undefined) {
        throw new DockerDriverError(`network ${name} not found`, 404);
      }
      return network.name;
    });
    const id = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
    this.plainContainers.set(id, {
      id,
      name: spec.name,
      spec: {
        ...spec,
        env: [...spec.env],
        labels: { ...spec.labels },
        binds: [...spec.binds],
        ports: [...spec.ports],
      },
      state: "created",
      exitCode: null,
      startedAt: null,
      restartCount: 0,
      networks: new Map(joined.map((name) => [name, {}])),
    });
    return id;
  }

  async containerStartedAt(id: string): Promise<string | null> {
    this.check("containerStartedAt");
    return (
      this.findPlainContainer(id)?.startedAt ??
      this.taskOf(id)?.startedAt ??
      this.composeStarts.get(id) ??
      null
    );
  }

  async containerEnd(id: string): Promise<ContainerEnd | null> {
    this.check("containerEnd");
    const task = this.taskOf(id);
    return task === undefined || task.state !== "failed"
      ? null
      : {
          endedAt: task.updatedAt,
          exitCode: Number(/\((\d+)\)/.exec(task.error ?? "")?.[1] ?? 0),
          unhealthy: (task.error ?? "").includes("unhealthy container"),
          outOfMemory: task.starved,
          memoryLimitBytes: task.memoryLimitBytes,
        };
  }

  async inspectPlainContainer(nameOrId: string): Promise<PlainContainerInfo | null> {
    this.check("inspectPlainContainer");
    assertContainerRef(nameOrId);
    const container = this.findPlainContainer(nameOrId);
    if (container === undefined) {
      return null;
    }
    return {
      id: container.id,
      name: container.name,
      image: container.spec.image,
      state: container.state,
      exitCode: container.exitCode,
      startedAt: container.startedAt,
      restartCount: container.restartCount,
      logsBounded: !this.unboundedLogs.has(container.id),
      env: [...container.spec.env],
      labels: { ...container.spec.labels },
      binds: container.spec.binds.map((bind) => ({ ...bind })),
      ports: [...container.spec.ports],
      udpPorts: [...(container.spec.udpPorts ?? [])],
      networks: [...container.networks].map(([name, { address }], index) => ({
        name,
        id: this.networks.get(name)?.id ?? "",
        address: container.state === "running" ? (address ?? `10.0.${index}.2`) : null,
      })),
    };
  }

  async startContainer(nameOrId: string): Promise<void> {
    this.check("startContainer");
    const container = this.requirePlainContainer(nameOrId);
    if (container.state === "running") {
      return;
    }
    for (const name of container.networks.keys()) {
      if (!this.networks.has(name)) {
        throw new DockerDriverError(`network ${name} not found`, 404);
      }
    }
    const taken = container.spec.ports.find((port) => this.hostPortHolder(port) !== undefined);
    if (taken !== undefined) {
      throw new DockerDriverError(
        `driver failed programming external connectivity on endpoint ${container.name}: Bind for 0.0.0.0:${taken} failed: port is already allocated`,
        500,
      );
    }
    container.state = "running";
    container.exitCode = null;
    container.startedAt = new Date().toISOString();
    this.appendLog(this.containerLogSource(container.id), "stdout", `[fake] ${container.name} started`);
  }

  async stopContainer(nameOrId: string, _options: { timeoutSeconds?: number } = {}): Promise<void> {
    this.check("stopContainer");
    assertContainerRef(nameOrId);
    const container = this.findPlainContainer(nameOrId);
    if (container === undefined || container.state !== "running") {
      return;
    }
    container.state = "exited";
    container.exitCode = 0;
    this.appendLog(this.containerLogSource(container.id), "stdout", `[fake] ${container.name} stopped`);
  }

  async killContainer(nameOrId: string): Promise<void> {
    this.check("killContainer");
    assertContainerRef(nameOrId);
    for (const service of this.services.values()) {
      const task = service.tasks.find(({ containerId }) => containerId === nameOrId);
      if (task?.state === "running") {
        this.setState(task, "failed", "started");
        task.error = "task: non-zero exit (137)";
        task.desiredState = "shutdown";
        if (service.spec.TaskTemplate.RestartPolicy?.Condition !== "none") {
          this.restartTask(service, task);
        }
      }
    }
    const container = this.findPlainContainer(nameOrId);
    if (container?.state === "running") {
      container.state = "exited";
      container.exitCode = 137;
    }
  }

  async renameContainer(nameOrId: string, name: string): Promise<void> {
    this.check("renameContainer");
    assertContainerRef(name);
    const container = this.requirePlainContainer(nameOrId);
    const other = this.findPlainContainer(name);
    if (other !== undefined && other !== container) {
      throw new DockerDriverError(`Conflict. The container name "/${name}" is already in use.`, 409);
    }
    container.name = name;
  }

  async connectNetwork(network: string, container: string, endpoint: NetworkEndpoint = {}): Promise<void> {
    this.check("connectNetwork");
    assertNetworkName(network);
    const target = this.requirePlainContainer(container);
    const found = this.findNetwork(network);
    if (found === undefined) {
      throw new DockerDriverError(`network ${network} not found`, 404);
    }
    if (!found.attachable) {
      throw new DockerDriverError(
        `Could not attach to network ${network}: network is not manually attachable`,
        403,
      );
    }
    if (!target.networks.has(found.name)) {
      target.networks.set(found.name, { ...endpoint });
    }
  }

  async disconnectNetwork(network: string, container: string): Promise<void> {
    this.check("disconnectNetwork");
    assertNetworkName(network);
    assertContainerRef(container);
    const target = this.findPlainContainer(container);
    const found = this.findNetwork(network);
    if (target !== undefined && found !== undefined) {
      target.networks.delete(found.name);
    }
  }

  /** For tests: what a container answers to on a network, besides its own name. */
  aliasesOf(nameOrId: string, network: string): readonly string[] {
    return this.requirePlainContainer(nameOrId).networks.get(network)?.aliases ?? [];
  }

  /** For tests: the proxy's process ends on its own, as a crash would end it. */
  crashPlainContainer(nameOrId: string): void {
    const container = this.requirePlainContainer(nameOrId);
    container.state = "exited";
    container.exitCode = 1;
  }

  /** For tests: as if another version had made it, which wrote something else on it. */
  relabelPlainContainer(nameOrId: string, labels: Record<string, string>): void {
    const container = this.requirePlainContainer(nameOrId);
    container.spec = { ...container.spec, labels: { ...container.spec.labels, ...labels } };
  }

  /** For tests: what a container was asked to be. */
  plainSpecOf(nameOrId: string): PlainContainerSpec {
    return this.requirePlainContainer(nameOrId).spec;
  }

  private findPlainContainer(nameOrId: string): FakePlainContainer | undefined {
    return (
      this.plainContainers.get(nameOrId) ??
      [...this.plainContainers.values()].find(
        (container) =>
          container.name === nameOrId || (nameOrId.length >= 12 && container.id.startsWith(nameOrId)),
      )
    );
  }

  private requirePlainContainer(nameOrId: string): FakePlainContainer {
    assertContainerRef(nameOrId);
    const container = this.findPlainContainer(nameOrId);
    if (container === undefined) {
      throw new DockerDriverError(`No such container: ${nameOrId}`, 404);
    }
    return container;
  }

  private findNetwork(nameOrId: string): NetworkInfo | undefined {
    return (
      this.networks.get(nameOrId) ?? [...this.networks.values()].find((network) => network.id === nameOrId)
    );
  }

  /** Who publishes this host port right now: a running plain container, or a service's live task. */
  private hostPortHolder(port: number): string | undefined {
    for (const container of this.plainContainers.values()) {
      if (container.state === "running" && container.spec.ports.includes(port)) {
        return container.name;
      }
    }
    for (const service of this.services.values()) {
      const published = (service.spec.EndpointSpec?.Ports ?? []).some(
        (entry) => entry.PublishMode === "host" && entry.PublishedPort === port,
      );
      const live = service.tasks.some(
        (task) =>
          task.desiredState === "running" &&
          !["shutdown", "failed", "rejected", "remove"].includes(task.state),
      );
      if (published && live) {
        return service.name;
      }
    }
    return undefined;
  }

  async removeBuildCache(ids: readonly string[]): Promise<string[]> {
    const removed: string[] = [];
    for (const id of ids) {
      const { buildCache, buildCacheBytes } = this.disk;
      const record = buildCache.find((entry) => entry.id === id);
      if (record !== undefined && !buildCache.some((entry) => this.builtOn.get(entry.id) === id)) {
        this.disk = {
          ...this.disk,
          buildCache: buildCache.filter((entry) => entry !== record),
          buildCacheBytes: buildCacheBytes - record.sizeBytes,
        };
        removed.push(id);
      }
    }
    return removed;
  }

  async runHelper(options: HelperOptions): Promise<HelperResult> {
    this.helpers.push(options);
    return this.helperResult(options);
  }

  async openHelper(
    options: HelperOptions & { consoleSize?: { columns: number; rows: number } },
  ): Promise<ExecSession> {
    this.helpers.push(options);
    const stream = new Duplex({
      read() {},
      write(_chunk, _encoding, done) {
        done();
      },
    });
    let finish: (code: number | null) => void = () => {};
    const exited = new Promise<number | null>((resolve) => {
      finish = resolve;
    });
    const end = () => {
      stream.destroy();
      finish(null);
      this.openHelpers.delete(end);
    };
    this.openHelpers.add(end);
    return { stream, resize: async () => {}, exited: () => exited, terminate: async () => end() };
  }

  async pipeHelper(options: PipedHelperOptions): Promise<ExecSession> {
    this.check("pipeHelper");
    this.pipedHelpers.push(options);
    const messages = new PassThrough();
    const { stream, exited } = scripted(this.pipedHelper(options), messages);
    const terminate = async () => {
      stream.destroy();
      messages.destroy();
    };
    return { stream, messages, resize: async () => {}, exited: () => exited, terminate };
  }

  async removeLeftoverHelpers(): Promise<number> {
    this.check("removeLeftoverHelpers");
    const open = [...this.openHelpers];
    for (const end of open) {
      end();
    }
    return open.length;
  }

  async dispose(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private check(operation: Operation): void {
    const failure = this.failures.get(operation);
    if (failure !== undefined) {
      this.failures.delete(operation);
      throw failure;
    }
  }

  private requireSwarm(): void {
    if (this.swarmState !== "active") {
      throw new DockerDriverError("This node is not a swarm manager.", 503);
    }
  }

  private requireService(name: string): FakeService {
    const service = this.services.get(name);
    if (service === undefined) {
      throw new DockerDriverError(`no such service: ${name}`, 404);
    }
    return service;
  }

  private addSwarmNetworks(): void {
    for (const name of ["ingress", "opsifier"]) {
      this.networks.set(name, swarmNetwork(name));
    }
  }

  private startTasks(service: FakeService): void {
    const replicas = service.spec.Mode?.Replicated?.Replicas ?? 1;
    const now = new Date().toISOString();
    const nanoCpus = service.spec.TaskTemplate.Resources?.Limits?.NanoCPUs ?? 0;
    for (let slot = 1; slot <= replicas; slot += 1) {
      service.tasks.push({
        id: randomUUID(),
        serviceId: service.id,
        serviceName: service.name,
        slot,
        nodeId: this.nodeId,
        containerId: null,
        image: service.spec.TaskTemplate.ContainerSpec.Image,
        desiredState: "running",
        state: "new",
        message: "created",
        error: null,
        createdAt: now,
        updatedAt: now,
        stopping: false,
        memoryLimitBytes: service.spec.TaskTemplate.Resources?.Limits?.MemoryBytes || null,
        starved: false,
        startedAt: null,
        mounts: service.spec.TaskTemplate.ContainerSpec.Mounts ?? [],
        access: taskAccessOf(service.spec),
        ...(nanoCpus > 0 ? { cpuLimitCores: nanoCpus / 1e9 } : {}),
      });
    }
  }

  /** Swarm's restart policy: a task that failed is replaced, for as long as the service wants one. */
  private restartTask(service: FakeService, failed: FakeTask): void {
    const now = new Date().toISOString();
    service.tasks.push({
      ...failed,
      id: randomUUID(),
      containerId: null,
      desiredState: "running",
      state: "new",
      message: "created",
      error: null,
      starved: false,
      startedAt: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  private startTimer(): void {
    if (this.timer === undefined) {
      this.timer = setInterval(() => this.tick(), this.tickMs);
      this.timer.unref();
    }
  }

  private tick(): void {
    for (const service of this.services.values()) {
      for (const task of service.tasks) {
        this.advanceTask(service, task);
      }
      service.tasks = service.tasks.filter((task) => task.state !== "remove");
    }
  }

  private advanceTask(service: FakeService, task: FakeTask): void {
    if (task.stopping) {
      if (task.state !== "shutdown") {
        this.setState(task, "shutdown", "shutdown");
        // Docker lets one that is held still go on, to end.
        this.held.delete(task.containerId ?? "");
        this.appendLog(service, "stdout", `[fake] task ${task.slot} stopped`);
      } else {
        task.state = "remove";
      }
      return;
    }
    const position = STARTUP.indexOf(task.state);
    const next = STARTUP[position + 1];
    if (position === -1 || next === undefined) {
      return;
    }
    const failure = next === "starting" ? this.taskFailure?.(service.spec) : null;
    if (failure !== null && failure !== undefined) {
      this.setState(task, "failed", failure);
      task.error = failure;
      task.starved = this.starves(service.spec);
      if (failure.includes("exit")) {
        // Something ran to end like that.
        task.containerId = randomUUID().replaceAll("-", "");
      }
      task.desiredState = "shutdown";
      this.restartTask(service, task);
      return;
    }
    this.setState(task, next, next);
    if (next === "starting") {
      task.containerId = randomUUID().replaceAll("-", "");
      task.startedAt = task.updatedAt;
      this.makeVolumesOf(service.spec);
      this.appendLog(service, "stdout", `[fake] task ${task.slot} pulling ${task.image}`);
    }
    if (next === "running") {
      this.appendLog(service, "stdout", `[fake] task ${task.slot} is running`);
    }
  }

  /** Docker makes the volumes that a container names and that are not there yet, along with it. */
  private makeVolumesOf(spec: SwarmServiceSpec): void {
    for (const { Type, Source, VolumeOptions } of spec.TaskTemplate.ContainerSpec.Mounts ?? []) {
      if (Type === "volume" && Source !== undefined && !this.volumes.has(Source)) {
        this.volumes.set(Source, emptyVolume({ name: Source, labels: VolumeOptions?.Labels }));
      }
    }
  }

  private setState(task: FakeTask, state: TaskState, message: string): void {
    task.state = state;
    task.message = message;
    task.updatedAt = new Date().toISOString();
  }

  private containerLogSource(idOrName: string): LogSource {
    // A plain container's logs are kept under its id, whichever way it is named.
    const id = this.plainContainers.has(idOrName)
      ? idOrName
      : ([...this.plainContainers.values()].find((container) => container.name === idOrName)?.id ?? idOrName);
    let source = this.containerLogSources.get(id);
    if (source === undefined) {
      source = { logs: [], listeners: new Set() };
      this.containerLogSources.set(id, source);
    }
    return source;
  }

  private appendLog(service: LogSource, stream: LogLine["stream"], line: string): void {
    const entry: LogLine = { stream, line, timestamp: new Date().toISOString() };
    service.logs.push(entry);
    if (service.logs.length > MAX_LOG_LINES) {
      service.logs.splice(0, service.logs.length - MAX_LOG_LINES);
    }
    for (const listener of service.listeners) {
      listener(entry);
    }
  }

  private renderLine(line: LogLine, options: LogOptions): LogLine {
    return options.timestamps === true ? { ...line } : { stream: line.stream, line: line.line };
  }
}

function toServiceInfo(service: FakeService): ServiceInfo {
  return {
    id: service.id,
    name: service.name,
    version: service.version,
    spec: service.spec,
    createdAt: service.createdAt,
    updatedAt: service.updatedAt,
  };
}

function toTaskInfo(task: FakeTask): TaskInfo {
  const { stopping: _stopping, access: _access, ...info } = task;
  return info;
}

const emptyVolume = ({ name, driver, labels, driverOptions }: CreateVolumeOptions): VolumeInfo => ({
  name,
  driver: driver ?? "local",
  mountpoint: `/var/lib/docker/volumes/${name}/_data`,
  labels: labels ?? {},
  createdAt: new Date().toISOString(),
  options: { ...(driverOptions ?? {}) },
});

function taskAccessOf(spec: SwarmServiceSpec): TaskAccess {
  const container = spec.TaskTemplate.ContainerSpec as {
    Mounts?: Array<{ Type?: string; Source?: string }>;
    CapabilityAdd?: string[];
  };
  return {
    binds: (container.Mounts ?? []).flatMap((mount) =>
      mount.Type === "bind" && mount.Source !== undefined ? [mount.Source] : [],
    ),
    capabilityAdd: [...(container.CapabilityAdd ?? [])],
  };
}
