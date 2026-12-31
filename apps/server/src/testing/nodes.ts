import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  JoinHelloAnswer,
  ManagedNode,
  ManagedNodeList,
  NodeCommand,
  SignedJoinMessage,
} from "@opsifier/contract";
import { keysFile } from "../core/link";
import { endPassages, listenOnLink, type ProxyPlace } from "../core/link/server";
import type { FakeTools, ToolRequest, ToolResult } from "../core/tools";
import { nodesOf } from "../features/nodes/manager";
import { openJoin, parseJoinAddress, signJoin } from "../features/nodes/signing";
import type { LinkTiming } from "../features/nodes/tunnel";
import { generateSshKeyPair } from "../features/service-tabs/source/build/ssh-key";
import {
  apiErrorOf,
  type CallResult,
  call,
  createTestContext,
  TEST_ORIGIN,
  type TestContext,
  type TestContextOptions,
} from "./harness";

/** Quick enough for a test, while still going through every state a link has. */
export const TEST_LINK_TIMING: LinkTiming = {
  pollMs: 5,
  slowPollMs: 20,
  graceMs: 150,
  silentMs: 30_000,
  retryMinMs: 10,
  retryMaxMs: 40,
  farewellMs: 500,
};

/** A server as the panel's `ssh` finds it: who it says it is, and what is behind its socket. */
export interface SimulatedServer {
  /** What its engine listens on. */
  socket: string;
  /** As `type base64`. */
  hostKey: string;
  refusesKey?: boolean;
}

/** Stands in for `ssh` and for the servers it reaches, down to the messages it gives up with. */
export class SimulatedSsh {
  readonly servers = new Map<string, SimulatedServer>();
  /** Every address a tunnel was tried at, in order. */
  readonly attempts: string[] = [];
  private readonly open = new Map<string, Set<(line: string) => void>>();

  constructor(tools: FakeTools) {
    tools.handler = (request) => (request.command === "ssh" ? this.run(request) : undefined);
  }

  /** The network goes: every `ssh` to this address notices after a while and ends. */
  cut(address: string): void {
    for (const end of [...(this.open.get(address) ?? [])]) {
      end(`Timeout, server ${address} not responding.`);
    }
  }

  private async run(request: ToolRequest): Promise<ToolResult> {
    const after = (flag: string) => request.args[request.args.indexOf(flag) + 1] ?? "";
    const address = request.args.at(-1) ?? "";
    this.attempts.push(`${address}:${after("-p")}`);
    const fail = (line: string): ToolResult => {
      request.onLine?.(line);
      return { exitCode: 255, tail: [line] };
    };
    const server = this.servers.get(address);
    if (server === undefined) {
      return fail(`ssh: connect to host ${address} port ${after("-p")}: Connection refused`);
    }
    const option = request.args.find((arg) => arg.startsWith("UserKnownHostsFile=")) ?? "";
    const known = readFileSync(option.slice("UserKnownHostsFile=".length).replaceAll('"', ""), "utf8");
    if (!known.split("\n").some((line) => line.endsWith(` ${server.hostKey}`))) {
      return fail("Host key verification failed.");
    }
    if (server.refusesKey === true || !readFileSync(after("-i"), "utf8").includes("OPENSSH PRIVATE KEY")) {
      return fail(`opsifier-link@${address}: Permission denied (publickey).`);
    }
    return this.forward(request, address, server, after("-L").split(":", 1)[0] ?? "");
  }

  private forward(
    request: ToolRequest,
    address: string,
    server: SimulatedServer,
    local: string,
  ): Promise<ToolResult> {
    const sockets = new Set<Socket>();
    const relay = createServer({ allowHalfOpen: true }, (incoming) => {
      const outgoing = createConnection({ path: server.socket, allowHalfOpen: true });
      for (const [socket, other] of [
        [incoming, outgoing],
        [outgoing, incoming],
      ] as const) {
        sockets.add(socket);
        socket.on("error", () => other.destroy());
        socket.on("close", () => {
          sockets.delete(socket);
          other.destroy();
        });
        socket.pipe(other);
      }
    });
    return new Promise((resolve, reject) => {
      const close = () => {
        this.open.get(address)?.delete(end);
        relay.close();
        for (const socket of sockets) {
          socket.destroy();
        }
      };
      const end = (line: string) => {
        close();
        request.onLine?.(line);
        resolve({ exitCode: 255, tail: [line] });
      };
      relay.on("error", (error) => end(`cannot listen: ${error.message}`));
      relay.listen(local, () => {
        this.open.set(address, (this.open.get(address) ?? new Set()).add(end));
        request.signal?.addEventListener(
          "abort",
          () => {
            close();
            reject(request.signal?.reason);
          },
          { once: true },
        );
      });
    });
  }
}

export interface EngineOptions extends TestContextOptions {
  /** The SSH identity of its server, when somebody has to know it before the engine runs. */
  hostKey?: string;
  /** What the server is like before anybody reaches its engine. */
  prepare?: (context: TestContext) => Promise<void>;
}

/** One engine as it runs on a node, on a socket of its own. */
export interface TestEngine {
  readonly context: TestContext;
  server: SimulatedServer;
  /** Where its proxy would be. Nothing answers there until a test listens on that port. */
  readonly proxy: ProxyPlace;
  /** Stops answering for a moment. */
  restart(): Promise<void>;
  /** Another process takes its place on the same server, as when its version changes. */
  become(options: EngineOptions): Promise<void>;
  stop(): Promise<void>;
  close(): Promise<void>;
}

export const newHostKey = (): string => generateSshKeyPair("host").publicKey.split(" ").slice(0, 2).join(" ");

/** The folder `install.sh` makes for the panel's account, empty. Its path is short enough for a socket. */
export function makeLinkFolder(): { socket: string; remove(): void } {
  const dir = mkdtempSync(join(tmpdir(), "link-"));
  const socket = join(dir, "api.sock");
  mkdirSync(dirname(keysFile(socket)), { recursive: true });
  return { socket, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function startEngine(
  nodeId: string,
  options: EngineOptions = {},
  folder = makeLinkFolder(),
): Promise<TestEngine> {
  const { socket } = folder;
  writeFileSync(keysFile(socket), "restrict ssh-ed25519 AAAA\n", { flag: "a" });
  const start = async ({ prepare, hostKey: _, ...rest }: EngineOptions): Promise<TestContext> => {
    const started = await createTestContext({
      ...rest,
      env: { ...rest.env, OPSIFIER_LINK_SOCKET: socket, OPSIFIER_NODE_ID: nodeId },
    });
    await prepare?.(started);
    return started;
  };
  const proxy: ProxyPlace = { host: "127.0.0.1", port: 1 };
  let context = await start(options);
  let listening = await listenOnLink(context.runtime, socket, proxy);
  const stop = () =>
    new Promise<void>((resolve) => {
      listening.close(() => resolve());
      listening.closeAllConnections();
      endPassages(listening);
    });
  return {
    get context() {
      return context;
    },
    server: { socket, hostKey: options.hostKey ?? newHostKey() },
    proxy,
    stop,
    async become(next) {
      await stop();
      await context.close();
      context = await start(next);
      listening = await listenOnLink(context.runtime, socket, proxy);
    },
    async restart() {
      await stop();
      listening = await listenOnLink(context.runtime, socket, proxy);
    },
    async close() {
      await stop();
      await context.close();
      folder.remove();
    },
  };
}

/** A panel whose `ssh` is simulated, ready to have nodes. */
export async function startPanel(options: TestContextOptions = {}): Promise<{
  context: TestContext;
  ssh: SimulatedSsh;
}> {
  const context = await createTestContext(options);
  nodesOf(context.deps).timing = TEST_LINK_TIMING;
  return { context, ssh: new SimulatedSsh(context.deps.tools as FakeTools) };
}

export const as = (cookie: string) => ({ cookie, origin: TEST_ORIGIN });

/** What the script on the other server does with the command it is given. */
export class Joining {
  private readonly code: NonNullable<ReturnType<typeof parseJoinAddress>>["code"];

  constructor(
    private readonly context: TestContext,
    command: string,
    private readonly peer?: string,
    /** The SSH identity of the server that runs the command. */
    readonly hostKey = newHostKey(),
  ) {
    const address = /--join '([^']+)'/.exec(command)?.[1] ?? "";
    const parsed = parseJoinAddress(address);
    if (parsed === null) {
      throw new Error(`No address to join in: ${command}`);
    }
    this.code = parsed.code;
  }

  get id(): string {
    return this.code.id;
  }

  hello(): Promise<JoinHelloAnswer> {
    return this.step("hello", { hostKeys: [this.hostKey] });
  }

  async ready(addresses: string[]): Promise<void> {
    await this.step("ready", { port: 22, hostKeys: [this.hostKey], addresses });
  }

  post(step: "hello" | "ready" | "status", message: unknown): Promise<CallResult<SignedJoinMessage>> {
    return call<SignedJoinMessage>(this.context.app, `/api/v1/node-join/${this.code.id}/${step}`, {
      method: "POST",
      body: message,
      ...(this.peer === undefined ? {} : { peer: this.peer }),
    });
  }

  async step<T>(step: "hello" | "ready" | "status", value: unknown): Promise<T> {
    const message = signJoin(this.code, step, "request", value);
    const result = await this.post(step, message);
    if (result.status !== 200) {
      throw new Error(`${step}: ${result.status} ${apiErrorOf(result).code}`);
    }
    const answer = openJoin(this.code, step, "answer", result.body);
    if (answer === undefined || result.body.nonce !== message.nonce) {
      throw new Error("The panel's answer is not signed with the code.");
    }
    return answer as T;
  }
}

/** Waits for something the panel does on its own, without waiting longer than it takes. */
export async function until<T>(
  read: () => T | Promise<T>,
  wanted: (value: T) => boolean,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (wanted(value)) {
      return value;
    }
    if (performance.now() > deadline) {
      throw new Error(`Still not there: ${JSON.stringify(value)?.slice(0, 600)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Until the nodes have heard of everything done so far, so that only what comes next can tell them more. */
export const allTold = () => new Promise<void>((resolve) => setTimeout(resolve, 400));

export async function nodeOf(context: TestContext, cookie: string, name: string): Promise<ManagedNode> {
  const { body } = await call<ManagedNodeList>(context.app, "/api/v1/nodes", as(cookie));
  const node = body.nodes.find((candidate) => candidate.name === name);
  if (node === undefined) {
    throw new Error(`There is no node named ${name}.`);
  }
  return node;
}

export const waitForNode = (
  context: TestContext,
  cookie: string,
  name: string,
  status: ManagedNode["status"],
): Promise<ManagedNode> =>
  until(
    () => nodeOf(context, cookie, name),
    (node) => node.status === status,
  );

/** Adds a server from the command to the open link, as a person and that server do between them. */
export async function joinNode(
  panel: { context: TestContext; ssh: SimulatedSsh },
  cookie: string,
  name: string,
  address = "203.0.113.7",
  options: EngineOptions = {},
): Promise<TestEngine> {
  const { context, ssh } = panel;
  const added = await call<NodeCommand>(context.app, "/api/v1/nodes", { ...as(cookie), body: { name } });
  if (added.status !== 201) {
    throw new Error(`Could not add ${name}: ${apiErrorOf(added).code}`);
  }
  const joining = new Joining(context, added.body.command, address);
  const { node } = await joining.hello();
  const engine = await startEngine(node.id, { ...options, hostKey: joining.hostKey });
  ssh.servers.set(address, engine.server);
  await joining.ready([address]);
  await waitForNode(context, cookie, name, "connected");
  return engine;
}

/** What somebody who has the server answers in the place of its engine, which answers the rest. */
export type Impostor = (path: string) => Response | undefined;

export function impersonate(engine: TestEngine, answer: Impostor): void {
  const { app } = engine.context;
  const real = app.fetch.bind(app);
  app.fetch = (request, ...rest) => answer(new URL(request.url).pathname) ?? real(request, ...rest);
}

/** Has whatever is asked of an engine on this path come to nothing, done or not, while the link to it stays up. */
export function loseAnswers(engine: TestEngine, path: string): void {
  const { app } = engine.context;
  const real = app.fetch.bind(app);
  app.fetch = (request, ...rest) => {
    if (new URL(request.url).pathname !== path) {
      return real(request, ...rest);
    }
    const [{ outgoing }] = rest as [{ outgoing: { destroy: () => void } }];
    outgoing.destroy();
    return new Response(null);
  };
}

/**
 * Speaks in the place of an engine about what happens on its server, once the link was opened anew. An
 * event is sent as it stands, and a string as a line of its own.
 */
export async function speakFor(
  { context, ssh }: { context: TestContext; ssh: SimulatedSsh },
  cookie: string,
  name: string,
  engine: TestEngine,
  answer: Impostor = () => undefined,
): Promise<(...said: unknown[]) => void> {
  const open: ReadableStreamDefaultController<Uint8Array>[] = [];
  impersonate(engine, (path) =>
    path.endsWith("/link/events")
      ? new Response(new ReadableStream<Uint8Array>({ start: (controller) => void open.push(controller) }))
      : answer(path),
  );
  for (const [address, server] of ssh.servers) {
    if (server === engine.server) {
      ssh.cut(address);
    }
  }
  await until(
    () => open.length,
    (count) => count > 0,
  );
  await waitForNode(context, cookie, name, "connected");
  return (...said) => {
    const lines = said.map((event) => (typeof event === "string" ? event : JSON.stringify(event)));
    open.at(-1)?.enqueue(new TextEncoder().encode(`${lines.join("\n")}\n`));
  };
}
