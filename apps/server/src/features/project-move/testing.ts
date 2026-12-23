import { Duplex } from "node:stream";
import type { ActionEntry } from "@opsifier/contract";
import type { ExecOptions, ExecSession } from "../../core/docker";
import { call, setupAdmin, type TestContext } from "../../testing/harness";
import { as, joinNode, type SimulatedSsh, startPanel, type TestEngine, until } from "../../testing/nodes";
import { framed } from "../backups/testing";
import { putSetting } from "../system/repo";
import { SERVER_IP_KEY } from "../system/service";

/** What each site answers on one server, by the name of its service in Docker. */
export type Answers = Record<string, number | null>;

/**
 * Answers in the place of the sites when a move asks for their main page, and leaves everything else run
 * in a container to whatever answered it before. Call it after `fakeEngine`.
 */
export function answerPages(context: TestContext, answers: Answers): void {
  const { docker } = context;
  const real = docker.execAttach.bind(docker);
  docker.execAttach = async (options: ExecOptions): Promise<ExecSession> => {
    if (!(options.command.at(-1) ?? "").includes("opsifier-probe")) {
      return real(options);
    }
    const service = options.env?.find((line) => line.startsWith("PROBE_SERVICE="))?.split("=")[1] ?? "";
    const status = service in answers ? answers[service] : 200;
    const said = status === null ? "" : `HTTP/1.1 ${status} Whatever`;
    let finish: (code: number) => void = () => {};
    const exited = new Promise<number | null>((resolve) => {
      finish = resolve;
    });
    const stream = new Duplex({
      read() {},
      write: (_chunk, _encoding, callback) => callback(),
      final(callback) {
        callback();
        this.push(framed(1, Buffer.from(`opsifier-answered ${said}\nopsifier-ok\n`)));
        this.push(null);
        finish(0);
      },
    });
    return { stream, resize: async () => {}, exited: () => exited, terminate: async () => {} };
  };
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

  static async start(nodes: Record<string, string>): Promise<Servers> {
    const panel = await startPanel();
    putSetting(panel.context.deps.db, SERVER_IP_KEY, "192.0.2.1", new Date());
    const servers = new Servers(panel.context, panel.ssh, await setupAdmin(panel.context.app));
    for (const [name, address] of Object.entries(nodes)) {
      servers.engines.set(name, await joinNode(panel, servers.admin, name, address));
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
