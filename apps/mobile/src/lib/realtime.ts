import type { RealtimeClientFrame, RealtimeServerFrame } from "@opsifier/contract";

/** The subset of a WebSocket this client relies on. */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export type ConnectionStatus = "idle" | "connecting" | "open" | "reconnecting";

type Handler = (payload: unknown) => void;

export interface RealtimeOptions {
  /** `wss://panel.example.com/api/v1/ws` */
  url: string;
  /** The session the app holds, sent as a subprotocol: a phone has no cookie to send. */
  token: string;
  createSocket?: (url: string, protocols: string[]) => SocketLike;
  minDelayMs?: number;
  maxDelayMs?: number;
  stableAfterMs?: number;
  random?: () => number;
}

const OPEN = 1;
/** The close code the panel uses when the session behind a connection has ended. */
export const SESSION_ENDED_CODE = 4401;

/** Where a panel streams its events: its own origin, over TLS when the panel is. */
export function realtimeUrl(origin: string): string {
  const url = new URL("/api/v1/ws", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

/** `opsifier` first, then the session: the panel answers with the first, and never echoes the second. */
export function sessionProtocols(token: string): string[] {
  return ["opsifier", `opsifier-session.${token}`];
}

/**
 * One WebSocket carrying JSON frames for many topics, as the web panel has, holding the session in a
 * subprotocol instead of a cookie. Handlers are counted per topic, so the panel sees one `sub` however
 * many screens listen; lost connections are retried with backoff and every topic subscribed again.
 */
export class RealtimeClient {
  private readonly topics = new Map<string, Set<Handler>>();
  private readonly statusListeners = new Set<(status: ConnectionStatus) => void>();
  private readonly createSocket: (url: string, protocols: string[]) => SocketLike;
  private readonly minDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly stableAfterMs: number;
  private readonly random: () => number;
  private socket: SocketLike | undefined;
  private wanted = false;
  private attempts = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private stableTimer: ReturnType<typeof setTimeout> | undefined;
  private currentStatus: ConnectionStatus = "idle";
  private sessionEnded: (() => void) | undefined;

  constructor(private readonly options: RealtimeOptions) {
    this.createSocket =
      options.createSocket ?? ((url, protocols) => new WebSocket(url, protocols) as unknown as SocketLike);
    this.minDelayMs = options.minDelayMs ?? 500;
    this.maxDelayMs = options.maxDelayMs ?? 15_000;
    this.stableAfterMs = options.stableAfterMs ?? 5_000;
    this.random = options.random ?? Math.random;
  }

  get status(): ConnectionStatus {
    return this.currentStatus;
  }

  /** Runs when the panel closes the connection because the session ended. No reconnect follows. */
  onSessionEnded(handler: (() => void) | undefined): void {
    this.sessionEnded = handler;
  }

  onStatusChange(listener: (status: ConnectionStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  /** Listens to a topic, connecting on the first listener. Returns the function that stops listening. */
  subscribe<T = unknown>(topic: string, handler: (payload: T) => void): () => void {
    const entry = handler as Handler;
    let handlers = this.topics.get(topic);
    if (handlers === undefined) {
      handlers = new Set();
      this.topics.set(topic, handlers);
      this.send({ t: "sub", topic });
    }
    handlers.add(entry);
    this.connect();

    return () => {
      const current = this.topics.get(topic);
      if (current === undefined || !current.delete(entry) || current.size > 0) {
        return;
      }
      this.topics.delete(topic);
      this.send({ t: "unsub", topic });
      if (this.topics.size === 0) {
        // Nothing left to listen to: a phone's radio and battery are better off with the socket closed.
        this.disconnect();
      }
    };
  }

  /** Opens the connection and keeps it open until `disconnect`. Safe to call repeatedly. */
  connect(): void {
    if (this.wanted) {
      return;
    }
    this.wanted = true;
    this.attempts = 0;
    this.open();
  }

  /** Closes the connection and stops reconnecting. Subscriptions are kept for the next `connect`. */
  disconnect(): void {
    this.wanted = false;
    this.clearTimers();
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    this.setStatus("idle");
  }

  private open(): void {
    this.setStatus(this.attempts === 0 ? "connecting" : "reconnecting");
    const socket = this.createSocket(this.options.url, sessionProtocols(this.options.token));
    this.socket = socket;

    socket.onopen = () => {
      if (socket !== this.socket) {
        return;
      }
      for (const topic of this.topics.keys()) {
        this.send({ t: "sub", topic });
      }
      this.setStatus("open");
      this.stableTimer = setTimeout(() => {
        this.attempts = 0;
      }, this.stableAfterMs);
    };
    socket.onmessage = (event) => {
      if (socket === this.socket) {
        this.dispatch(event.data);
      }
    };
    socket.onclose = (event) => {
      if (socket !== this.socket) {
        return;
      }
      this.socket = undefined;
      if (event.code === SESSION_ENDED_CODE) {
        this.disconnect();
        this.sessionEnded?.();
        return;
      }
      this.scheduleReconnect();
    };
    socket.onerror = () => {
      // A close always follows, and the close decides what happens next.
    };
  }

  private scheduleReconnect(): void {
    this.clearTimers();
    if (!this.wanted) {
      return;
    }
    const ceiling = Math.min(this.maxDelayMs, this.minDelayMs * 2 ** this.attempts);
    const delay = ceiling / 2 + this.random() * (ceiling / 2);
    this.attempts += 1;
    this.setStatus("reconnecting");
    this.retryTimer = setTimeout(() => this.open(), delay);
  }

  private dispatch(raw: unknown): void {
    if (typeof raw !== "string") {
      return;
    }
    let frame: unknown;
    try {
      frame = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isDataFrame(frame)) {
      return;
    }
    for (const handler of [...(this.topics.get(frame.topic) ?? [])]) {
      handler(frame.payload);
    }
  }

  private send(frame: RealtimeClientFrame): void {
    if (this.socket?.readyState === OPEN) {
      this.socket.send(JSON.stringify(frame));
    }
  }

  private clearTimers(): void {
    clearTimeout(this.retryTimer);
    clearTimeout(this.stableTimer);
    this.retryTimer = undefined;
    this.stableTimer = undefined;
  }

  private setStatus(status: ConnectionStatus): void {
    if (status === this.currentStatus) {
      return;
    }
    this.currentStatus = status;
    for (const listener of this.statusListeners) {
      listener(status);
    }
  }
}

function isDataFrame(frame: unknown): frame is Extract<RealtimeServerFrame, { t: "data" }> {
  if (typeof frame !== "object" || frame === null) {
    return false;
  }
  const candidate = frame as { t?: unknown; topic?: unknown };
  return candidate.t === "data" && typeof candidate.topic === "string";
}
