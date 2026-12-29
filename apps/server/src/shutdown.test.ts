import { Agent, createServer, request, type Server, type ServerResponse } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { OpenConnections, stopParts } from "./shutdown";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** More than a system takes in for one connection before anybody reads it. */
const LARGE_BYTES = 24 * 1024 * 1024;

describe("closing a server", () => {
  let server: Server;
  let open: OpenConnections;
  let port: number;
  let agent: Agent;
  /** The answers under way, by the address that was asked. */
  let answers: Map<string, ServerResponse>;
  let sockets: Socket[];

  beforeEach(async () => {
    answers = new Map();
    sockets = [];
    agent = new Agent({ keepAlive: true });
    server = createServer((asked, answer) => {
      if (asked.url === "/now") {
        answer.end("done");
        return;
      }
      answers.set(asked.url ?? "", answer);
      if (asked.url !== "/large") {
        answer.write("on its way");
      }
    });
    server.on("upgrade", (_asked, socket) => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n");
    });
    open = new OpenConnections(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(() => {
    agent.destroy();
    for (const socket of sockets) {
      socket.destroy();
    }
    server.closeAllConnections();
    server.close();
  });

  /** Resolves once the answer has begun, with what gives all of it, or what cut it short. */
  const ask = (path: string) =>
    new Promise<{ whole: Promise<string> }>((resolve, reject) => {
      request({ port, host: "127.0.0.1", path, agent }, (answer) => {
        let said = "";
        const whole = new Promise<string>((done, cut) => {
          answer.on("data", (chunk) => {
            said += chunk;
          });
          answer.once("end", () => done(said));
          answer.once("error", cut);
        });
        whole.catch(() => {});
        resolve({ whole });
      })
        .once("error", reject)
        .end();
    });

  const plain = async (say = "") => {
    const socket = connect(port, "127.0.0.1");
    sockets.push(socket);
    socket.on("error", () => {});
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    socket.write(say);
    // Long enough for the server to have taken it in.
    await wait(50);
    return socket;
  };

  /** Asks for the large answer, and only begins to read it when told. */
  const slowReader = async () => {
    const socket = await plain("GET /large HTTP/1.1\r\nHost: panel\r\n\r\n");
    let bytes = 0;
    const received = new Promise<number>((resolve) => socket.once("close", () => resolve(bytes)));
    return {
      received,
      read: () =>
        socket.on("data", (chunk) => {
          bytes += chunk.length;
        }),
    };
  };

  const timed = async (limitMs: number) => {
    const startedAt = performance.now();
    const cut = await open.close(limitMs);
    return { cut, ms: performance.now() - startedAt };
  };

  it("takes no time when nothing is under way, a connection kept for later included", async () => {
    await (await ask("/now")).whole;
    const { cut, ms } = await timed(5_000);
    expect(cut).toEqual({ silent: 0, late: 0 });
    expect(ms).toBeLessThan(1_000);
  });

  it("does not wait for a connection nothing was ever asked on", async () => {
    await plain();
    const { cut, ms } = await timed(5_000);
    expect(cut).toEqual({ silent: 1, late: 0 });
    expect(ms).toBeLessThan(1_000);
  });

  it("still answers what was asked just as it began to close", async () => {
    const socket = await plain();
    const said = new Promise<string>((resolve) => {
      let all = "";
      socket.on("data", (chunk) => {
        all += chunk;
      });
      socket.once("close", () => resolve(all));
    });
    const closing = timed(5_000);
    socket.write("GET /now HTTP/1.1\r\nHost: panel\r\n\r\n");
    expect(await said).toMatch(/^HTTP\/1\.1 200 OK[\s\S]*done/);
    expect((await closing).cut).toEqual({ silent: 0, late: 0 });
  });

  it("still answers what had come in when the process was too busy to read it", async () => {
    const socket = await plain();
    const answer = new Promise<string>((resolve) => socket.once("data", (said) => resolve(String(said))));
    // From here, what is due by the clock comes before what is there to be read.
    await new Promise((resolve) => setImmediate(resolve));
    const closing = open.close(5_000);
    socket.write("GET /now HTTP/1.1\r\nHost: panel\r\n\r\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
    expect(await answer).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(await closing).toEqual({ silent: 0, late: 0 });
  });

  it("keeps nothing of a connection that is gone, with answers still waiting for their turn", async () => {
    const ask = (path: string) => `GET ${path} HTTP/1.1\r\nHost: panel\r\n\r\n`;
    const socket = await plain(ask("/slow") + ask("/now").repeat(3));
    const kept = () =>
      Object.values(open).flatMap((value) =>
        value instanceof Map || value instanceof Set ? [...value.keys()] : [],
      );
    expect(kept()).not.toEqual([]);
    socket.destroy();
    await vi.waitFor(() => expect(kept()).toEqual([]));
  });

  it("lets an answer end, and leaves right after it", async () => {
    const { whole } = await ask("/slow");
    const closing = timed(5_000);
    await wait(300);
    answers.get("/slow")?.end(", and there");
    expect(await whole).toBe("on its way, and there");
    const { cut, ms } = await closing;
    expect(cut).toEqual({ silent: 0, late: 0 });
    // Node alone keeps the connection another five seconds, for a next request.
    expect(ms).toBeLessThan(1_000);
  });

  it.each(["before", "while"])("sends an answer whole that was given just %s it closes", async (when) => {
    const { received, read } = await slowReader();
    const give = () => answers.get("/large")?.end(Buffer.alloc(LARGE_BYTES));
    if (when === "before") {
      give();
    }
    const closing = timed(10_000);
    if (when === "while") {
      await wait(100);
      give();
    }
    // Long enough for more than one look at what is still open.
    await wait(400);
    read();
    expect(await received).toBeGreaterThan(LARGE_BYTES);
    expect((await closing).cut).toEqual({ silent: 0, late: 0 });
  });

  it("counts one that never takes its answer, not one that was only kept for later", async () => {
    await (await ask("/now")).whole;
    await slowReader();
    answers.get("/large")?.end(Buffer.alloc(LARGE_BYTES));
    const { cut, ms } = await timed(400);
    expect(cut).toEqual({ silent: 0, late: 1 });
    expect(ms).toBeLessThan(1_000);
  });

  it("gives a connection that said nothing yet a quarter of a second to ask", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    onTestFinished(() => void vi.useRealTimers());
    const [asking] = [await plain(), await plain()];
    const answer = new Promise<string>((resolve) => asking.once("data", (said) => resolve(String(said))));
    const closing = open.close(5_000);
    vi.advanceTimersByTime(200);
    asking.write("GET /now HTTP/1.1\r\nHost: panel\r\n\r\n");
    expect(await answer).toMatch(/^HTTP\/1\.1 200 OK/);
    vi.advanceTimersByTime(50);
    expect(await closing).toEqual({ silent: 1, late: 0 });
  });

  it("cuts what goes on past the limit, and says how many that was", async () => {
    const { whole } = await ask("/endless");
    await plain("GET / HTTP/1.1\r\nHost: panel\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n");
    await plain("GET /never-finished HT");
    const { cut, ms } = await timed(400);
    expect(cut).toEqual({ silent: 0, late: 3 });
    expect(ms).toBeGreaterThanOrEqual(400);
    expect(ms).toBeLessThan(1_000);
    await expect(whole).rejects.toThrow();
  });
});

describe("stopping the parts of the panel", () => {
  const limits = { eachMs: 40, allMs: 100 };

  it("stops one after the other, in their order", async () => {
    const steps: string[] = [];
    const part = (name: string, ms: number) => ({
      name,
      stop: async () => {
        steps.push(`${name} begins`);
        await wait(ms);
        steps.push(`${name} ends`);
      },
    });
    const quick = { name: "quick", stop: () => void steps.push("quick") };
    await stopParts([part("a", 5), quick, part("b", 1)], limits, (name) => steps.push(`${name} is late`));
    expect(steps).toEqual(["a begins", "a ends", "quick", "b begins", "b ends"]);
  });

  it("names one that takes too long, and goes on with the next", async () => {
    const stopped: string[] = [];
    const late: string[] = [];
    await stopParts(
      [
        { name: "stuck", stop: () => new Promise(() => {}) },
        { name: "next", stop: async () => void stopped.push("next") },
      ],
      limits,
      (name) => late.push(name),
    );
    expect(late).toEqual(["stuck"]);
    expect(stopped).toEqual(["next"]);
  });

  it("tells every part, even with no time left to wait for it", async () => {
    const told: number[] = [];
    const late: string[] = [];
    const startedAt = performance.now();
    await stopParts(
      Array.from({ length: 50 }, (_, index) => ({
        name: `part ${index}`,
        stop: () => {
          told.push(index);
          return new Promise<void>(() => {});
        },
      })),
      limits,
      (name) => late.push(name),
    );
    expect(told).toHaveLength(50);
    expect(late).toHaveLength(50);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it("does not hide what goes wrong in time, and is not troubled by what does later", async () => {
    const broken = { name: "broken", stop: () => Promise.reject(new Error("no")) };
    await expect(stopParts([broken], limits, () => {})).rejects.toThrow("no");
    const later = {
      name: "later",
      stop: () => wait(60).then(() => Promise.reject(new Error("too late to matter"))),
    };
    await stopParts([later], limits, () => {});
    await wait(60);
  });
});
