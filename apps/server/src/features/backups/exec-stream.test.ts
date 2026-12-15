import { Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import type { DockerDriver } from "../../core/docker";
import { runBinaryExec } from "./exec-stream";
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
