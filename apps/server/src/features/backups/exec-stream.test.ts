import { Duplex, PassThrough, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import type { DockerDriver } from "../../core/docker";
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
