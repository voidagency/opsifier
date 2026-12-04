import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RealtimeClient,
  realtimeUrl,
  SESSION_ENDED_CODE,
  type SocketLike,
  sessionProtocols,
} from "./realtime";

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: unknown[] = [];
  closed = false;
  onopen: SocketLike["onopen"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  onmessage: SocketLike["onmessage"] = null;

  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {}

  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

function client() {
  const sockets: FakeSocket[] = [];
  const realtime = new RealtimeClient({
    url: "wss://panel.example.com/api/v1/ws",
    token: "tok_123",
    createSocket: (url, protocols) => {
      const socket = new FakeSocket(url, protocols);
      sockets.push(socket);
      return socket;
    },
    random: () => 0,
  });
  return { realtime, sockets };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the panel's live events on a phone", () => {
  it("connects to the panel's own origin, over TLS when the panel is", () => {
    expect(realtimeUrl("https://panel.example.com")).toBe("wss://panel.example.com/api/v1/ws");
    expect(realtimeUrl("http://localhost:3000")).toBe("ws://localhost:3000/api/v1/ws");
  });

  it("holds the session in a subprotocol, after the panel's own", () => {
    expect(sessionProtocols("tok_123")).toEqual(["opsifier", "opsifier-session.tok_123"]);
    const { realtime, sockets } = client();
    realtime.subscribe("actions", () => {});
    expect(sockets[0]?.protocols).toEqual(["opsifier", "opsifier-session.tok_123"]);
  });

  it("subscribes once the socket opens, and hands each topic its own payloads", () => {
    const { realtime, sockets } = client();
    const actions = vi.fn();
    const logs = vi.fn();
    realtime.subscribe("actions", actions);
    realtime.subscribe("service-logs:shop/web", logs);
    const socket = sockets[0] as FakeSocket;
    socket.open();
    expect(socket.sent).toEqual([
      { t: "sub", topic: "actions" },
      { t: "sub", topic: "service-logs:shop/web" },
    ]);
    socket.receive({ t: "data", topic: "actions", payload: { id: "a1" } });
    socket.receive({ t: "error", code: "nope", message: "ignored" });
    expect(actions).toHaveBeenCalledWith({ id: "a1" });
    expect(logs).not.toHaveBeenCalled();
  });

  it("closes the socket when the last screen stops listening", () => {
    const { realtime, sockets } = client();
    const stopFirst = realtime.subscribe("actions", () => {});
    const stopSecond = realtime.subscribe("actions", () => {});
    const socket = sockets[0] as FakeSocket;
    socket.open();
    stopFirst();
    expect(socket.closed).toBe(false);
    stopSecond();
    expect(socket.sent).toContainEqual({ t: "unsub", topic: "actions" });
    expect(socket.closed).toBe(true);
    expect(realtime.status).toBe("idle");
  });

  it("reconnects after a lost connection and subscribes again", () => {
    const { realtime, sockets } = client();
    realtime.subscribe("actions", () => {});
    (sockets[0] as FakeSocket).open();
    (sockets[0] as FakeSocket).drop();
    expect(realtime.status).toBe("reconnecting");
    vi.advanceTimersByTime(1000);
    const second = sockets[1] as FakeSocket;
    second.open();
    expect(second.sent).toEqual([{ t: "sub", topic: "actions" }]);
    expect(realtime.status).toBe("open");
  });

  it("stops, and says so, when the panel ends the session", () => {
    const { realtime, sockets } = client();
    const ended = vi.fn();
    realtime.onSessionEnded(ended);
    realtime.subscribe("actions", () => {});
    (sockets[0] as FakeSocket).open();
    (sockets[0] as FakeSocket).drop(SESSION_ENDED_CODE);
    vi.advanceTimersByTime(60_000);
    expect(ended).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(1);
    expect(realtime.status).toBe("idle");
  });
});
