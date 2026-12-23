import { existsSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import type { NodeProblem, NodeProblemCode, NodeStatus } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { LINK_PREFIX, type LinkEvent, type LinkInfo, linkEvent, linkInfo } from "../../core/link/protocol";
import { LinkClient, LinkRefusal } from "./client";
import { LineCutter, Pace } from "./intake";
import { explainSsh, localSocket, prepareTunnel } from "./ssh";

export interface LinkTiming {
  /** Between two looks for an engine that has not answered yet. */
  pollMs: number;
  /** The same once it has been silent for longer than a restart takes. */
  slowPollMs: number;
  /** How long an engine may take to answer, once signed in, before it is said to be silent. */
  graceMs: number;
  /** Nothing at all for this long, when it speaks every ten seconds, means that the link is dead. */
  silentMs: number;
  /** Between two attempts at a server that can't be reached: doubled each time, up to the last. */
  retryMinMs: number;
  retryMaxMs: number;
  /** How long a server that is let go may take to say that it heard. */
  farewellMs: number;
}

export const defaultLinkTiming: LinkTiming = {
  pollMs: 250,
  slowPollMs: 2000,
  graceMs: 20_000,
  silentMs: 30_000,
  retryMinMs: 1000,
  retryMaxMs: 60_000,
  farewellMs: 10_000,
};

export interface Endpoint {
  address: string;
  port: number;
}

export interface LinkTarget {
  id: string;
  /** Tried in turn until one of them is the server. Its own place alone, once that is known. */
  endpoints: readonly Endpoint[];
  settled: boolean;
  hostKeys: readonly string[];
  /** What a person has to look at first. The link then waits for {@link NodeLink.retry}. */
  blocked: NodeProblem | null;
}

export interface LinkState {
  status: Exclude<NodeStatus, "waiting">;
  problem: NodeProblem | null;
  since: number;
}

export interface LinkHandlers {
  /** The right engine answered, at this address. Awaited before anything else is read from it. */
  connected(info: LinkInfo, at: Endpoint): Promise<void>;
  event(event: LinkEvent): void;
  /** The newest Action already copied from the engine, and those that had not ended by then. */
  cursor(): { after: number; open: readonly string[] };
  /** Called for each new state, `blocked` included, which is to outlive this process. */
  changed(state: LinkState): void;
}

/** What only a person can put right: trying again by itself would at best annoy the server. */
const NEEDS_SOMEBODY: ReadonlySet<NodeProblemCode> = new Set(["key_refused", "wrong_engine"]);

const INFO_TIMEOUT_MS = 10_000;
/** Many times what an engine says of itself, or of one Action. */
const MAX_INFO_BYTES = 64 * 1024;
const MAX_EVENT_CHARS = 256 * 1024;
/** More at once than a node has to say when it comes back, then more than it does while it works. */
const EVENTS_AT_ONCE = 2000;
const EVENTS_PER_SECOND = 50;
const KEPT_LINES = 20;

interface Ended {
  problem: NodeProblem;
  /** Whether the engine had answered. What follows is then a reconnection, not a first attempt. */
  reached: boolean;
}

/**
 * Keeps one node within reach: an `ssh` that carries a socket, started again whenever it goes, and the
 * engine's activity read from it for as long as it lasts.
 */
export class NodeLink {
  readonly client: LinkClient;
  private current: LinkState;
  private readonly stopping = new AbortController();
  private wake = () => {};
  private running: Promise<void> = Promise.resolve();
  /** Where the server is to be looked for, narrowed to the one place once it answered there. */
  private endpoints: readonly Endpoint[];
  private settled: boolean;
  /** For as long as the node is known: starting over does not give it more to say at once. */
  private readonly pace = new Pace(EVENTS_AT_ONCE, EVENTS_PER_SECOND);

  constructor(
    private readonly deps: Pick<AppDeps, "db" | "secrets" | "config" | "tools" | "logger" | "now">,
    private readonly target: LinkTarget,
    private readonly timing: LinkTiming,
    private readonly handlers: LinkHandlers,
  ) {
    this.client = new LinkClient(localSocket(deps, target.id));
    this.endpoints = target.endpoints;
    this.settled = target.settled;
    this.current = {
      status: target.blocked === null ? "connecting" : "blocked",
      problem: target.blocked,
      since: deps.now(),
    };
  }

  get state(): LinkState {
    return this.current;
  }

  start(): void {
    this.running = this.run().catch((error: unknown) => {
      this.deps.logger.error({ err: error, node: this.target.id }, "The link to a node stopped");
      this.set("unreachable", { code: "ssh_failed", detail: null });
    });
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    this.client.close();
    await this.running;
  }

  /** Tries again at once, whatever it was waiting for. */
  retry(): void {
    this.wake();
  }

  private get stopped(): boolean {
    return this.stopping.signal.aborted;
  }

  private set(status: LinkState["status"], problem: NodeProblem | null): void {
    const { status: before, problem: earlier, since } = this.current;
    if (this.stopped || (status === before && problem?.code === earlier?.code)) {
      return;
    }
    this.current = { status, problem, since: status === before ? since : this.deps.now() };
    this.handlers.changed(this.current);
  }

  private async run(): Promise<void> {
    let delay = this.timing.retryMinMs;
    let waiting = this.current.status === "blocked";
    while (!this.stopped) {
      if (waiting) {
        await this.pause(null);
        waiting = false;
        this.set("connecting", null);
        continue;
      }
      const { problem, reached } = await this.tryEndpoints();
      if (reached) {
        delay = this.timing.retryMinMs;
      }
      // A first contact goes through addresses that may well belong to other machines. Once the node
      // has one of its own, another identity there is not something to try again and again.
      waiting = NEEDS_SOMEBODY.has(problem.code) || (problem.code === "identity_changed" && this.settled);
      this.set(waiting ? "blocked" : "unreachable", problem);
      if (!waiting) {
        await this.pause(delay);
        delay = Math.min(delay * 2, this.timing.retryMaxMs);
      }
    }
  }

  /** Waits this long, or for {@link retry} when null. */
  private async pause(ms: number | null): Promise<void> {
    const waiting = new AbortController();
    const signal = AbortSignal.any([this.stopping.signal, waiting.signal]);
    this.wake = () => waiting.abort();
    if (ms === null) {
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
        }
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    } else {
      await sleep(ms, undefined, { signal }).catch(() => {});
    }
    this.wake = () => {};
  }

  private async tryEndpoints(): Promise<Ended> {
    let first: Ended | undefined;
    for (const endpoint of this.endpoints) {
      const ended = await this.attempt(endpoint);
      if (ended.reached || this.stopped) {
        return ended;
      }
      first ??= ended;
    }
    return first ?? { problem: { code: "no_answer", detail: null }, reached: false };
  }

  /** One `ssh`, from its start to its end, and why it ended. */
  private async attempt(endpoint: Endpoint): Promise<Ended> {
    const tunnel = prepareTunnel(this.deps, this.target, endpoint.address, endpoint.port);
    const leaving = new AbortController();
    const signal = AbortSignal.any([this.stopping.signal, leaving.signal]);
    const said: string[] = [];
    let failure: NodeProblem | null = null;
    const ssh = this.deps.tools
      .run({
        command: "ssh",
        args: tunnel.args,
        env: tunnel.env,
        signal,
        onLine: (line) => {
          said.push(line);
          if (said.length > KEPT_LINES) {
            said.shift();
          }
        },
      })
      .then(() => {
        failure = explainSsh(said);
      })
      .catch((error: unknown) => {
        // Stopped from here, or never started, as when there is no ssh on this server.
        if (!signal.aborted) {
          failure = {
            code: "ssh_failed",
            detail: error instanceof Error ? error.message.slice(0, 300) : null,
          };
        }
      })
      .finally(() => {
        tunnel.forget();
        leaving.abort();
      });
    try {
      const { problem, reached } = await this.use(endpoint, signal, tunnel.forget);
      leaving.abort();
      await ssh;
      return { problem: problem ?? failure ?? { code: "no_answer", detail: null }, reached };
    } finally {
      leaving.abort();
    }
  }

  /** Follows the engine for as long as this `ssh` lasts. A null problem leaves it to ssh to explain. */
  private async use(
    endpoint: Endpoint,
    signal: AbortSignal,
    signedIn: () => void,
  ): Promise<{ problem: NodeProblem | null; reached: boolean }> {
    let reached = false;
    let quietSince = performance.now();
    let pause = this.timing.pollMs;
    while (!signal.aborted) {
      const info = await this.askInfo(signal);
      if (info === null || info instanceof Error) {
        // ssh makes the socket once it is signed in: before that, only ssh can say what is wrong.
        const quiet = existsSync(this.client.socket) && performance.now() - quietSince > this.timing.graceMs;
        if (quiet) {
          this.set("unreachable", { code: "engine_silent", detail: info?.message ?? null });
        }
        await sleep(quiet ? this.timing.slowPollMs : this.timing.pollMs, undefined, { signal }).catch(
          () => {},
        );
        continue;
      }
      signedIn();
      if (info.node !== this.target.id) {
        return { problem: { code: "wrong_engine", detail: null }, reached };
      }
      reached = true;
      this.endpoints = [endpoint];
      this.settled = true;
      await this.handlers.connected(info, endpoint);
      this.set("connected", null);
      const followedFrom = performance.now();
      const silent = await this.follow(signal);
      if (silent) {
        return { problem: { code: "no_answer", detail: null }, reached };
      }
      if (!signal.aborted) {
        // The engine hung up while ssh goes on: it is most likely restarting. One that does so again and
        // again is asked less and less often, since each time everything is read from it anew.
        this.set("connecting", null);
        quietSince = performance.now();
        const lasted = quietSince - followedFrom > this.timing.silentMs;
        pause = lasted ? this.timing.pollMs : Math.min(pause * 2, this.timing.slowPollMs);
        await sleep(pause, undefined, { signal }).catch(() => {});
      }
    }
    return { problem: null, reached };
  }

  /** What the engine says of itself, null while nothing answers, or why its answer is no use. */
  private async askInfo(signal: AbortSignal): Promise<LinkInfo | LinkRefusal | null> {
    try {
      return await this.client.json(linkInfo, {
        path: `${LINK_PREFIX}/info`,
        signal,
        timeoutMs: INFO_TIMEOUT_MS,
        maxBytes: MAX_INFO_BYTES,
      });
    } catch (error) {
      return error instanceof LinkRefusal ? error : null;
    }
  }

  /**
   * Reads the engine's activity until it hangs up. True when it fell silent instead, which it isn't while
   * this panel has yet to go through what it said.
   */
  private async follow(signal: AbortSignal): Promise<boolean> {
    const { after, open } = this.handlers.cursor();
    let silent = false;
    let puzzled = false;
    let response: IncomingMessage | undefined;
    const giveUp = () => {
      silent = true;
      response?.destroy();
    };
    let timer = setTimeout(giveUp, this.timing.silentMs);
    try {
      response = await this.client.send({
        path: `${LINK_PREFIX}/events?after=${after}&open=${open.join(",")}`,
        signal,
        timeoutMs: this.timing.silentMs,
      });
      if (response.statusCode !== 200) {
        response.resume();
        return false;
      }
      const decoder = new StringDecoder("utf8");
      const cutter = new LineCutter(MAX_EVENT_CHARS);
      for await (const chunk of response) {
        clearTimeout(timer);
        for (const line of cutter.cut(decoder.write(chunk as Buffer))) {
          await this.pace.next(signal);
          const problem = this.read(line);
          if (problem !== null && !puzzled) {
            puzzled = true;
            this.deps.logger.warn(
              { err: problem, node: this.target.id },
              "Could not take in some of what a node did",
            );
          }
        }
        timer = setTimeout(giveUp, this.timing.silentMs);
      }
    } catch (error) {
      if (!signal.aborted && !silent) {
        this.deps.logger.debug({ err: error, node: this.target.id }, "A node's activity stopped coming");
      }
    } finally {
      clearTimeout(timer);
      response?.destroy();
    }
    return silent;
  }

  /** Why this could not be taken in, or null. */
  private read(line: string): unknown {
    try {
      // An engine a version ahead may say things this panel has no use for.
      const event = linkEvent.safeParse(JSON.parse(line));
      if (event.success) {
        this.handlers.event(event.data);
      }
      return null;
    } catch (error) {
      return error;
    }
  }
}
