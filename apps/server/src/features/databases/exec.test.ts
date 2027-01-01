import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../core/context";
import type { ExecSession } from "../../core/docker";
import { DockerLogParser } from "../../core/docker/log-parser";
import { type RunExecOptions, runInDatabase } from "./exec";

afterEach(() => {
  vi.restoreAllMocks();
});

/** A command that prints this, and ends unless it is one that never does. */
function printing(chunks: readonly string[], { ends = true } = {}) {
  const stream = new Duplex({ read() {}, write: (_chunk, _encoding, done) => done() });
  const session: Partial<ExecSession> = {
    stream,
    exited: () =>
      new Promise((resolve) => {
        stream.once("end", () => resolve(0));
      }),
  };
  for (const chunk of ends ? [...chunks, null] : chunks) {
    stream.push(chunk);
  }
  const docker = { execAttach: async () => session as ExecSession };
  return (options: RunExecOptions = {}) =>
    runInDatabase({ docker } as unknown as AppDeps, "shop_db", { command: ["say"] }, options);
}

describe("a command run in a service's container", () => {
  it("answers with all it printed", async () => {
    expect(await printing(["one\n", "opsifier-ok\n"])({ maxOutputChars: 15 })).toEqual({
      ok: true,
      output: "one\nopsifier-ok",
      cut: false,
    });
  });

  it("answers with a line whole, however long it is, when that much is kept", async () => {
    const quarter = "0123456789".repeat(5_000);
    const line = quarter.repeat(4);
    const pieces = [quarter, quarter, quarter, quarter, "\nopsifier-ok\n"];
    expect(await printing(pieces)({ maxOutputChars: 300_000 })).toEqual({
      ok: true,
      output: `${line}\nopsifier-ok`,
      cut: false,
    });
    expect((await printing(pieces)({ maxOutputChars: 100 })).output).toBe(`${line.slice(0, 100)}...`);
  });

  it("holds no more of what it prints than is kept, however much there is", async () => {
    const parse = vi.spyOn(DockerLogParser.prototype, "push");
    const run = printing(Array.from({ length: 5_000 }, () => "0123456789\n"));
    expect(await run({ maxOutputChars: 25 })).toEqual({
      ok: false,
      output: "0123456789\n0123456789\n012...",
      cut: true,
    });
    expect(parse.mock.calls.length).toBeLessThan(5);
  });

  it("says that some of it is missing when it was stopped on the way", async () => {
    const tooLong = printing(["half of what it had\n"], { ends: false });
    expect(await tooLong({ timeoutMs: 20 })).toEqual({ ok: false, output: "half of what it had", cut: true });

    const cancelled = printing(["half of what it had\n"], { ends: false });
    expect(await cancelled({ signal: AbortSignal.timeout(20) })).toMatchObject({ ok: false, cut: true });
  });
});
