import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Duplex } from "node:stream";
import type { ActionEntry } from "@opsifier/contract";
import type { ExecOptions, ExecSession } from "../../core/docker";
import { call, setupAdmin, type TestContext, type TestContextOptions } from "../../testing/harness";
import { as, joinNode, type SimulatedSsh, startPanel, type TestEngine, until } from "../../testing/nodes";
import { framed } from "../backups/testing";
import { putSetting } from "../system/repo";
import { SERVER_IP_KEY } from "../system/service";

/**
 * Answers in the place of some of what is run in the containers of a server, and leaves everything else to
 * whatever answered it before. Call it after `fakeEngine`.
 */
function answerFor(
  { docker }: TestContext,
  answer: (options: ExecOptions) => Promise<{ output: string; exitCode: number } | null>,
): void {
  const real = docker.execAttach.bind(docker);
  docker.execAttach = async (options: ExecOptions): Promise<ExecSession> => {
    const said = await answer(options);
    if (said === null) {
      return real(options);
    }
    let finish: (code: number) => void = () => {};
    const exited = new Promise<number | null>((resolve) => {
      finish = resolve;
    });
    const stream = new Duplex({
      read() {},
      write: (_chunk, _encoding, callback) => callback(),
      final(callback) {
        callback();
        this.push(framed(1, Buffer.from(said.output)));
        this.push(null);
        finish(said.exitCode);
      },
    });
    return { stream, resize: async () => {}, exited: () => exited, terminate: async () => {} };
  };
}

/** What each site answers on one server, by the name of its service in Docker. */
export type Answers = Record<string, number | null>;

/** Answers in the place of the sites when a move asks for their main page. */
export function answerPages(context: TestContext, answers: Answers): void {
  answerFor(context, async ({ command, env }) => {
    if (!(command.at(-1) ?? "").includes("opsifier-probe")) {
      return null;
    }
    const service = env?.find((line) => line.startsWith("PROBE_SERVICE="))?.split("=")[1] ?? "";
    const status = service in answers ? answers[service] : 200;
    const said = status === null ? "" : `HTTP/1.1 ${status} Whatever`;
    return { output: `opsifier-answered ${said}\nopsifier-ok\n`, exitCode: 0 };
  });
}

/**
 * Stands in for what the private network carries. Two servers meet when each was told of the other. A
 * service answers from another server when a stand-in there leads to it, its own server lets that one in,
 * and it runs within reach of its project.
 */
export class Carrier {
  /** Pairs of servers with a wall between them, both ways round. */
  private readonly walls = new Set<string>();
  /** Servers whose kernel has no WireGuard. */
  readonly without = new Set<string>();
  /** How many more times nothing answers yet to whoever asks for a service of another server. */
  notYet = 0;
  /** How many times nothing did. */
  unanswered = 0;

  constructor(
    private readonly servers: Servers,
    private readonly names: readonly string[],
  ) {
    for (const name of names) {
      answerFor(servers.on(name), async ({ command, containerId = "", env = [] }) => {
        const program = command.at(-1) ?? "";
        if (program.includes("latest-handshakes")) {
          if (this.without.has(name)) {
            return { output: "no_wireguard\nUnknown device type.\n=1000\nopsifier-ok\n", exitCode: 0 };
          }
          return { output: `=1000\n${this.metBy(name).join("\n")}\nopsifier-ok\n`, exitCode: 0 };
        }
        if (program.includes("/dev/tcp/")) {
          const reached =
            env.some((line) => /^PORT=\d+$/.test(line)) && (await this.leads(name, containerId));
          this.unanswered += reached ? 0 : 1;
          return { output: reached ? "opsifier-ok\n" : "Connection refused\n", exitCode: reached ? 0 : 1 };
        }
        return null;
      });
    }
  }

  part(one: string, other: string): void {
    this.walls.add(`${one} ${other}`).add(`${other} ${one}`);
  }

  private file(server: string, name: string): string {
    const path = join(this.servers.on(server).dataDir, "private-network", "config", name);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  }

  /** The others by the address they were given, as the file of a server has them. */
  private peersOf(server: string): Array<{ key: string; address: string }> {
    const found = this.file(server, "wg.conf").matchAll(/PublicKey = (\S+)\nAllowedIPs = ([\d.]+)\/32/g);
    return [...found].map(([, key = "", address = ""]) => ({ key, address }));
  }

  private metBy(server: string): string[] {
    const own = this.file(server, "address").trim();
    return this.peersOf(server).map(({ key, address }) => {
      const other = this.names.find((name) => this.file(name, "address").trim() === address);
      const met =
        other !== undefined &&
        !this.walls.has(`${server} ${other}`) &&
        this.peersOf(other).some((peer) => peer.address === own);
      return `${key}\t${met ? 990 : 0}`;
    });
  }

  private async leads(server: string, standIn: string): Promise<boolean> {
    if (this.notYet > 0) {
      this.notYet--;
      return false;
    }
    const container = await this.servers.on(server).docker.inspectPlainContainer(standIn);
    const target = container?.env.find((line) => line.startsWith("TARGET="))?.slice("TARGET=".length);
    if (container?.state !== "running" || target === undefined) {
      return false;
    }
    const own = this.file(server, "address").trim();
    for (const name of this.names) {
      for (const line of this.file(name, "exports").split("\n")) {
        const [address, at = "", ...callers] = line.split(" ");
        if (address === target && callers.includes(own) && !this.walls.has(`${server} ${name}`)) {
          const { docker } = this.servers.on(name);
          const [service = ""] = at.split(".");
          const swarm = docker.isRunning(service) ? await docker.inspectService(service) : null;
          return (swarm?.spec.TaskTemplate.Networks ?? []).length > 0;
        }
      }
    }
    return false;
  }
}

export type FinishedAction = ActionEntry & { log: string };

/** A panel with nodes, and somebody signed in who asks it for things. */
export class Servers {
  readonly engines = new Map<string, TestEngine>();

  private constructor(
    readonly context: TestContext,
    readonly ssh: SimulatedSsh,
    readonly admin: string,
  ) {}

  static async start(nodes: Record<string, string>, options: TestContextOptions = {}): Promise<Servers> {
    const panel = await startPanel(options);
    putSetting(panel.context.deps.db, SERVER_IP_KEY, "192.0.2.1", new Date());
    const servers = new Servers(panel.context, panel.ssh, await setupAdmin(panel.context.app));
    for (const [name, address] of Object.entries(nodes)) {
      servers.engines.set(name, await joinNode(panel, servers.admin, name, address, options));
    }
    return servers;
  }

  /** The simulated server of that name, `main` being the panel's. */
  on(name: string): TestContext {
    const found = name === "main" ? this.context : this.engines.get(name)?.context;
    if (found === undefined) {
      throw new Error(`There is no server named ${name}.`);
    }
    return found;
  }

  send<T = unknown>(method: string, path: string, body?: unknown, app = this.context.app) {
    return call<T>(app, `/api/v1${path}`, {
      ...as(this.admin),
      method,
      ...(body === undefined ? {} : { body }),
    });
  }

  /** Sends what has to go well. */
  async ask<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const answer = await this.send<T>(method, path, body);
    if (answer.status >= 300) {
      throw new Error(`${method} ${path} answered ${answer.status}: ${JSON.stringify(answer.body)}`);
    }
    return answer.body;
  }

  finished(id: string, app = this.context.app): Promise<FinishedAction> {
    return until(
      async () => (await this.send<FinishedAction>("GET", `/actions/${id}`, undefined, app)).body,
      ({ status }) => status !== "queued" && status !== "running",
      15_000,
    );
  }

  async run(method: string, path: string, body?: unknown): Promise<FinishedAction> {
    return this.finished((await this.ask<ActionEntry>(method, path, body)).id);
  }

  async deploy(service: string): Promise<void> {
    const action = await this.run("POST", `/projects/shop/services/${service}/deploy`);
    if (action.status !== "succeeded") {
      throw new Error(`${service} could not be deployed: ${action.error}`);
    }
  }

  move(to: string, more: Record<string, unknown> = {}): Promise<FinishedAction> {
    return this.run("POST", "/projects/shop/move", { to, confirm: "shop", ...more });
  }

  async close(): Promise<void> {
    await this.context.close();
    for (const engine of this.engines.values()) {
      await engine.close();
    }
  }
}
