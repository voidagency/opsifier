import { afterEach, describe, expect, it, vi } from "vitest";
import type { DockerDriver, TaskInfo } from "../../core/docker";
import {
  type Listener,
  listeningPortsOf,
  listeningTiming,
  onlyByLuck,
  parseListeners,
  whySilent,
} from "./listening";

const HEADER =
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const socket = (local: string, state = "0A") =>
  `   0: ${local} ${local.length > 13 ? "00000000000000000000000000000000" : "00000000"}:0000 ${state} 00000000:00000000 00:00000000 00000000  1001        0 41 1`;
const on = (address: string, port: number): Listener => ({ address, port });
const web = { serviceName: "web" };

describe("where a container listens", () => {
  it("is read from what the kernel says of its sockets", () => {
    const text = [
      HEADER,
      socket("00000000:1F90"),
      socket("0100007F:0BB8"),
      socket("1628000A:1F91"),
      // A connection, and Docker's own name server.
      socket("1628000A:8C22", "01"),
      socket("0B00007F:ADB7"),
      HEADER,
      socket("00000000000000000000000000000000:0050"),
      socket("00000000000000000000000001000000:0051"),
      socket("0000000000000000FFFF00001628000A:0052"),
      socket("000080FE00000000FF42001101000000:0053"),
      "",
    ].join("\n");

    expect(parseListeners(text)).toEqual([
      on("0.0.0.0", 8080),
      on("127.0.0.1", 3000),
      on("10.0.40.22", 8081),
      on("::", 80),
      on("::1", 81),
      on("10.0.40.22", 82),
      on("fe80::1100:42ff:0:1", 83),
    ]);
  });

  it("is unknown when nothing could read it", () => {
    expect(parseListeners('exec: "cat": executable file not found in $PATH')).toBeNull();
    expect(parseListeners("")).toBeNull();
    // Read, and with nothing in it: a worker.
    expect(parseListeners(`${HEADER}\n`)).toEqual([]);
  });
});

describe("a Docker that takes a command and never starts it", () => {
  const { readMs } = listeningTiming;
  afterEach(() => {
    listeningTiming.readMs = readMs;
  });

  it("is sent a few an hour at most, however long the page is open", async () => {
    listeningTiming.readMs = 5;
    const running = {
      containerId: "c",
      state: "running",
      desiredState: "running",
      createdAt: "2030-01-01T00:00:00.000Z",
      updatedAt: "2030-01-01T00:00:00.000Z",
    } as TaskInfo;
    let answer: (result: never) => void = () => undefined;
    const execAttach = vi.fn(() => new Promise<never>((resolve) => (answer = resolve)));
    const docker = { listTasks: async () => [running], execAttach } as unknown as DockerDriver;
    let now = 0;
    const read = async () => {
      now += 15_000;
      return listeningPortsOf({ docker, now: () => now }, { projectName: "shop", serviceName: "web" });
    };

    for (let time = 0; time < 5; time += 1) {
      expect(await read()).toEqual({ listening: null, justStarted: false });
    }
    expect(execAttach).toHaveBeenCalledTimes(1);
    // It may never answer that one, and answer the next.
    for (let time = 0; time < 40; time += 1) {
      await read();
    }
    expect(execAttach).toHaveBeenCalledTimes(2);

    answer(undefined as never);
    await vi.waitFor(async () => {
      await read();
      expect(execAttach.mock.calls.length).toBeGreaterThan(2);
    });
  });
});

describe("why nothing answers", () => {
  const why = (listeners: Listener[], ports: number[], hasDomain = true) =>
    whySilent(web, listeners, ports, { hasDomain });

  it("names the port something listens on instead", () => {
    const said = why([on("::", 3000), on("127.0.0.1", 9229)], [80]);
    expect(said).toContain("Something in web listens on port 3000 instead. ");
    expect(said).toContain("the port to give its domain");
    expect(said).not.toContain("9229");
  });

  it("has nobody give a port to the domain of a service that has none", () => {
    expect(why([on("::", 4000)], [3000], false)).toBe("Something in web listens on port 4000 instead.");
  });

  it("tells a program that only listens to itself, on that port or on another", () => {
    for (const port of [80, 3000]) {
      const said = why([on("127.0.0.1", 3000)], [port]);
      expect(said).toMatch(/^(web listens on|What listens in web does so on) /);
      expect(said).toContain("127.0.0.1 only, ");
      expect(said).toContain("3000");
      expect(said).toContain("Have it listen on 0.0.0.0");
      expect(said).not.toContain("HOSTNAME");
    }
  });

  it("tells one that picked an address the proxy doesn't come by, and what the usual one needs", () => {
    const said = why([on("10.0.40.22", 8080), on("127.0.0.1", 8080)], [8080]);
    expect(said).toContain("web listens on port 8080 of 10.0.40.22 only");
    expect(said).toContain("HOSTNAME set to 0.0.0.0");
  });

  it("tells one that listens nowhere", () => {
    expect(why([], [80])).toBe("Nothing in web listens on any port yet.");
  });

  it("says nothing it can't know, when it does listen there", () => {
    expect(why([on("::", 80)], [80])).toBeNull();
    expect(why([on("0.0.0.0", 8080), on("10.0.0.3", 80)], [80, 8080])).toBeNull();
    // On each address it has, one by one.
    expect(why([on("10.0.1.5", 80), on("10.0.40.22", 80)], [80])).toBeNull();
  });
});

describe("a service that answers by luck", () => {
  it("is one that listens on one address of its container", () => {
    expect(onlyByLuck(web, [on("10.0.41.27", 8080)], 8080)).toContain("web listens on 10.0.41.27 only");
  });

  it("is none that listens on several of them, or on all, or whose address nobody knows", () => {
    expect(onlyByLuck(web, [on("::", 8080), on("10.0.41.27", 7800)], 8080)).toBeNull();
    expect(onlyByLuck(web, [on("0.0.0.0", 8080), on("10.0.41.27", 8080)], 8080)).toBeNull();
    expect(onlyByLuck(web, [on("10.0.1.5", 8080), on("10.0.41.27", 8080)], 8080)).toBeNull();
    expect(onlyByLuck(web, [on("127.0.0.1", 8080)], 8080)).toBeNull();
    expect(onlyByLuck(web, [], 8080)).toBeNull();
  });
});
