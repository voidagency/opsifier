import { createReadStream } from "node:fs";
import { Duplex, PassThrough, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import type { DockerDriver } from "../../core/docker";
import { diskFull, uncaughtDuring } from "../../testing/failing-streams";
import { driveSession, runBinaryExec } from "./exec-stream";
import { framed } from "./testing";

/** A command that says these things on its error output, then fails. */
const saying = (chunks: readonly string[]): Pick<DockerDriver, "execAttach"> => ({
  execAttach: async () => {
    const stream = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() });
    for (const chunk of chunks) {
      stream.push(framed(2, Buffer.from(chunk)));
    }
    stream.push(null);
    return {
      stream,
      resize: async () => {},
      exited: () => new Promise((resolve) => stream.once("end", () => resolve(1))),
    };
  },
});

/** A command that writes until it is told to stop, or until it has written `pieces` times. */
function writing(pieces = Number.POSITIVE_INFINITY) {
  const told = { toStop: 0 };
  const docker: Pick<DockerDriver, "execAttach"> = {
    execAttach: async () => {
      // Docker takes a moment to start it, and whatever it is attached to may fail by then.
      await sleep(20);
      let left = pieces;
      let end: (code: number) => void = () => {};
      const exited = new Promise<number>((resolve) => (end = resolve));
      const stream = new Duplex({
        read() {
          setImmediate(() => {
            if (stream.destroyed) {
              return;
            }
            left -= 1;
            stream.push(left < 0 ? null : framed(1, Buffer.alloc(64 * 1024, "x")));
            if (left < 0) {
              end(0);
            }
          });
        },
        write: (_chunk, _encoding, callback) => callback(),
      });
      return {
        stream,
        resize: async () => {},
        exited: () => exited,
        terminate: async () => {
          told.toStop += 1;
          end(143);
        },
      };
    },
  };
  return { docker, told };
}

describe("a destination that fails", () => {
  const run = (docker: Pick<DockerDriver, "execAttach">, stdout: Writable) =>
    runBinaryExec({ docker, service: "shop_db", plan: { command: ["pg_dump"] }, stdout, timeoutMs: 5000 });

  it("ends the command with its own error when the disk fills up half-way, and nothing else", async () => {
    let taken = 0;
    // Each piece has to wait for the one before it, as on a disk slower than the database.
    const stdout = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        taken += 1;
        setTimeout(() => callback(taken < 3 ? null : diskFull()), 5);
      },
    });
    const { docker, told } = writing();
    const { uncaught, thrown } = await uncaughtDuring(() => run(docker, stdout));

    expect(uncaught).toEqual([]);
    expect(thrown).toMatchObject({ code: "ENOSPC" });
    expect(told.toStop).toBe(1);
  });

  it("does the same when it can't even be opened", async () => {
    for (const afterMs of [1, 60]) {
      const stdout = new Writable({
        construct: (callback) => void setTimeout(() => callback(diskFull()), afterMs),
        write: (_chunk, _encoding, callback) => callback(),
      });
      const { docker, told } = writing();
      const { uncaught, thrown } = await uncaughtDuring(() => run(docker, stdout));

      expect(uncaught).toEqual([]);
      expect(thrown).toMatchObject({ code: "ENOSPC" });
      expect(told.toStop).toBe(1);
    }
  });

  it("leaves the error of its closing to whoever closes it", async () => {
    const stdout = new Writable({
      write: (_chunk, _encoding, callback) => callback(),
      final: (callback) => callback(diskFull()),
    });
    const { docker, told } = writing(3);
    const { uncaught, thrown } = await uncaughtDuring(async () => {
      expect((await run(docker, stdout)).exitCode).toBe(0);
      stdout.end();
      await sleep(10);
      await finished(stdout);
    });

    expect(uncaught).toEqual([]);
    expect(thrown).toMatchObject({ code: "ENOSPC" });
    expect(told.toStop).toBe(0);
  });

  it("does not wait for one that went away without a word", async () => {
    const stdout = new Writable({ highWaterMark: 1, write: () => {} });
    setTimeout(() => stdout.destroy(), 50);
    const { docker, told } = writing();
    const { uncaught, thrown } = await uncaughtDuring(() => run(docker, stdout));

    expect(uncaught).toEqual([]);
    expect((thrown as Error).message).toMatch(/closed before/);
    expect(told.toStop).toBe(1);
  });

  it("is told of what goes wrong once the command has ended, while its last words are written", async () => {
    let fail: () => void = () => {};
    const stdout = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        fail = () => callback(diskFull());
      },
    });
    const { docker } = writing(1);
    setTimeout(() => fail(), 100);
    const { uncaught, thrown } = await uncaughtDuring(() => run(docker, stdout));

    expect(uncaught).toEqual([]);
    expect(thrown).toMatchObject({ code: "ENOSPC" });
  });
});

describe("a source that fails", () => {
  const load = (docker: Pick<DockerDriver, "execAttach">, file: string) =>
    runBinaryExec({
      docker,
      service: "shop_db",
      plan: { command: ["psql"] },
      stdin: createReadStream(file),
      timeoutMs: 5000,
    });

  it("is said to have failed when it could not be opened before the command started", async () => {
    let result: unknown;
    const { uncaught } = await uncaughtDuring(async () => {
      result = await load(writing(1).docker, "/nowhere/dump.sql");
    });

    expect(uncaught).toEqual([]);
    expect(result).toMatchObject({ stdinFailed: true });
  });

  it("brings nothing down when the command could not start either", async () => {
    const docker: Pick<DockerDriver, "execAttach"> = {
      execAttach: async () => {
        await sleep(20);
        throw new Error("no such container");
      },
    };
    const { uncaught, thrown } = await uncaughtDuring(() => load(docker, "/nowhere/dump.sql"));

    expect(uncaught).toEqual([]);
    expect((thrown as Error).message).toBe("no such container");
  });
});

describe("runBinaryExec", () => {
  it("keeps only the start of an endless line of errors, and all of the next one", async () => {
    const piece = "x".repeat(32 * 1024);
    const lines: string[] = [];
    const { exitCode } = await runBinaryExec({
      docker: saying(["ERROR 1064 near: ", ...Array.from({ length: 200 }, () => piece), "\nnext\n"]),
      service: "shop_db",
      plan: { command: ["mariadb"] },
      onStderr: (line) => lines.push(line),
      timeoutMs: 10_000,
    });

    expect(exitCode).toBe(1);
    expect(lines).toHaveLength(2);
    expect(lines[0]?.slice(0, 20)).toBe("ERROR 1064 near: xxx");
    expect(lines[0]?.length).toBeLessThanOrEqual(64 * 1024);
    expect(lines[1]).toBe("next");
  });
});

describe("driveSession", () => {
  it("hears what a process says while nobody takes its output", async () => {
    const messages = new PassThrough();
    const stream = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() });
    const lines: string[] = [];
    let ended: (code: number) => void = () => {};
    // The other end takes the output once every message has been heard, as one that waits for this process
    // to read, which a message nobody takes would keep from reading.
    let allHeard: () => void = () => {};
    const heard = new Promise<void>((resolve) => (allHeard = resolve));
    const taken: Buffer[] = [];
    const slow = new Writable({
      highWaterMark: 1,
      write(chunk: Buffer, _encoding, callback) {
        taken.push(chunk);
        void heard.then(() => callback());
      },
    });

    const run = driveSession(
      {
        stream,
        messages,
        resize: async () => {},
        exited: () => new Promise((resolve) => (ended = resolve)),
      },
      {
        stdout: slow,
        onStderr: (line) => {
          lines.push(line);
          if (lines.length === 500) {
            allHeard();
          }
        },
        timeoutMs: 5000,
      },
    );
    stream.push(framed(1, Buffer.from("first")));
    stream.push(framed(1, Buffer.from("second")));
    await sleep(10);
    for (let index = 0; index < 500; index += 1) {
      messages.write(framed(2, Buffer.from(`file ${index}\n`)));
    }
    await heard;
    stream.push(null);
    messages.end();
    ended(0);

    expect((await run).exitCode).toBe(0);
    expect(Buffer.concat(taken).toString()).toBe("firstsecond");
    expect(lines).toHaveLength(500);
  });
});
