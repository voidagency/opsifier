import {
  dockerEventsTopic,
  parseNodeTopic,
  realtimeServerFrame,
  servicesMetricsTopic,
  systemLogsTopic,
} from "@opsifier/contract";
import { type RawData, WebSocket } from "ws";
import type { AppDeps } from "../../core/context";
import type { LinkActor } from "../../core/link";
import { REALTIME_PATH, type TopicListener, type TopicRelay } from "../../core/realtime";
import { findAction } from "../actions/repo";
import { parseServiceTopic } from "../service-runtime/topics";
import { findNodeService } from "./directory";
import { nodesOf } from "./manager";
import { findNodeByName } from "./repo";

/** What is about a whole server, and is listened to on a node as `node:<name>/…`. */
const SERVER_TOPICS: ReadonlySet<string> = new Set([
  dockerEventsTopic,
  servicesMetricsTopic,
  systemLogsTopic("panel"),
  systemLogsTopic("proxy"),
]);
const ACTION_PREFIX = "action:";
const SERVICE_PREFIXES = ["service-logs:", "service-metrics:"];

const MAX_RETRY_MS = 10_000;
/** Queued for a slow browser. Above the high mark nothing more is read from the node. */
const HIGH_WATER_BYTES = 1024 * 1024;
const LOW_WATER_BYTES = 256 * 1024;
const DRAIN_POLL_MS = 25;

interface Place {
  /** The id of the node. */
  node: string;
  /** What the topic is called there. */
  topic: string;
}

/** Null for a topic of this server. */
function placeOf({ db }: Pick<AppDeps, "db">, topic: string): Place | null {
  const ofServer = parseNodeTopic(topic);
  if (ofServer !== null) {
    const node = SERVER_TOPICS.has(ofServer.topic) ? findNodeByName(db, ofServer.node) : undefined;
    return node === undefined ? null : { node: node.id, topic: ofServer.topic };
  }
  if (topic.startsWith(ACTION_PREFIX)) {
    const name = findAction(db, topic.slice(ACTION_PREFIX.length))?.node ?? null;
    const node = name === null ? undefined : findNodeByName(db, name);
    return node === undefined ? null : { node: node.id, topic };
  }
  for (const prefix of SERVICE_PREFIXES) {
    const target = parseServiceTopic(topic, prefix);
    const row = target === null ? undefined : findNodeService(db, target.projectName, target.serviceName);
    if (row !== undefined && row.serviceId !== null) {
      return { node: row.nodeId, topic };
    }
  }
  return null;
}

function readFrame(data: RawData): { topic: string; payload: unknown } | null {
  try {
    const frame = realtimeServerFrame.parse(JSON.parse(data.toString()));
    return frame.t === "data" ? frame : null;
  } catch {
    return null;
  }
}

/**
 * What one connection listens to on one node, over a WebSocket of its own to that node. It is opened in
 * the name of whoever is behind the connection, so that the node holds each frame to their rights, as
 * this panel does. Whenever it goes while somebody still listens, it is opened again.
 */
class Line {
  private readonly listeners = new Map<string, TopicListener>();
  private socket: WebSocket | null = null;
  private retry: NodeJS.Timeout | undefined;
  private draining: NodeJS.Timeout | undefined;
  private failures = 0;
  private closed = false;

  constructor(
    private readonly deps: AppDeps,
    private readonly node: string,
    private readonly actor: LinkActor,
    private readonly ended: () => void,
  ) {
    void this.open();
  }

  add(topic: string, listener: TopicListener): void {
    this.listeners.set(topic, listener);
    this.say("sub", topic);
  }

  remove(topic: string): void {
    this.listeners.delete(topic);
    if (this.listeners.size > 0) {
      this.say("unsub", topic);
      return;
    }
    this.closed = true;
    clearTimeout(this.retry);
    this.stopDraining();
    this.socket?.terminate();
    this.ended();
  }

  private say(t: "sub" | "unsub", topic: string): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ t, topic }));
    }
  }

  private async open(): Promise<void> {
    const remote = nodesOf(this.deps).find(this.node);
    if (remote?.connectedNow !== true) {
      this.openLater();
      return;
    }
    try {
      // So that it knows who this is, and what they may see now.
      await remote.sync();
    } catch (error) {
      this.deps.logger.debug({ err: error, node: this.node }, "Could not tell a node who is listening");
      this.failures += 1;
      this.openLater();
      return;
    }
    if (this.closed) {
      return;
    }
    const socket = remote.client.connect(REALTIME_PATH, this.actor);
    this.socket = socket;
    socket.on("open", () => {
      for (const topic of this.listeners.keys()) {
        this.say("sub", topic);
      }
    });
    socket.on("message", (data) => this.receive(data));
    socket.on("error", (error) => {
      this.deps.logger.debug({ err: error, node: this.node }, "The live line to a node failed");
    });
    socket.on("close", () => {
      this.socket = null;
      this.stopDraining();
      this.failures += 1;
      this.openLater();
    });
  }

  private openLater(): void {
    if (this.closed) {
      return;
    }
    const { retryMinMs, retryMaxMs } = nodesOf(this.deps).timing;
    const delay = Math.min(retryMinMs * 2 ** Math.max(0, this.failures - 1), retryMaxMs, MAX_RETRY_MS);
    this.retry = setTimeout(() => void this.open(), delay);
    this.retry.unref();
  }

  private receive(data: RawData): void {
    const frame = readFrame(data);
    const listener = frame === null ? undefined : this.listeners.get(frame.topic);
    if (frame === null || listener === undefined) {
      return;
    }
    this.failures = 0;
    listener.send(frame.payload);
    if (listener.pressure() > HIGH_WATER_BYTES) {
      this.drain(listener);
    }
  }

  /** Whoever listens is behind: reads nothing more from the node until they have caught up. */
  private drain(listener: TopicListener): void {
    if (this.draining !== undefined) {
      return;
    }
    this.socket?.pause();
    this.draining = setInterval(() => {
      if (listener.pressure() <= LOW_WATER_BYTES) {
        this.stopDraining();
        this.socket?.resume();
      }
    }, DRAIN_POLL_MS);
    this.draining.unref();
  }

  private stopDraining(): void {
    clearInterval(this.draining);
    this.draining = undefined;
  }
}

/** Passes on what happens live on the nodes: logs and figures of their services, output of their Actions. */
export function createTopicRelay(deps: AppDeps): TopicRelay {
  const lines = new WeakMap<object, Map<string, Line>>();
  return {
    open(topic, listener) {
      const place = placeOf(deps, topic);
      if (place === null) {
        return null;
      }
      const own = lines.get(listener.connection) ?? new Map<string, Line>();
      lines.set(listener.connection, own);
      let line = own.get(place.node);
      if (line === undefined) {
        const actor = { kind: "session", user: listener.userId, session: listener.sessionId } as const;
        line = new Line(deps, place.node, actor, () => own.delete(place.node));
        own.set(place.node, line);
      }
      line.add(place.topic, listener);
      const opened = line;
      return () => opened.remove(place.topic);
    },
  };
}
