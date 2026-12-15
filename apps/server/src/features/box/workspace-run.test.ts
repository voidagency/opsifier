import { Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import { type ExecOptions, type ExecSession, FakeDriver } from "../../core/docker";
import { readableLine, runInWorkspace } from "./workspace-run";

const target = { projectName: "shop", serviceName: "dev" };
const ESC = "\u001b";

/** A Docker that answers one command as its API does: each output in its own frames, whatever their cuts. */
function dockerAnswering(
  frames: ReadonlyArray<{ from: "stdout" | "stderr"; bytes: Buffer }>,
  exitCode: number | null = 0,
) {
  const asked: ExecOptions[] = [];
  const docker = Object.assign(new FakeDriver(), {
    execAttach: async (options: ExecOptions): Promise<ExecSession> => {
      asked.push(options);
      const stream = new Duplex({
        read() {},
        write(_chunk, _encoding, callback) {
          callback();
        },
      });
      for (const { from, bytes } of frames) {
        const header = Buffer.alloc(8);
        header[0] = from === "stdout" ? 1 : 2;
        header.writeUInt32BE(bytes.length, 4);
        stream.push(Buffer.concat([header, bytes]));
      }
      stream.push(null);
      return { stream, resize: async () => {}, exited: async () => exitCode };
    },
  });
  return { deps: { docker }, asked };
}

const out = (text: string) => ({ from: "stdout" as const, bytes: Buffer.from(text) });
const err = (text: string) => ({ from: "stderr" as const, bytes: Buffer.from(text) });

describe("a line of a program's output", () => {
  it.each([
    [`${ESC}[32mdone${ESC}[0m`, "done"],
    ["10%\r50%\r100%", "100%"],
    ["ends as Windows does\r", "ends as Windows does"],
    ["a\tb\u0007c", "a b c"],
    ["trailing   ", "trailing"],
  ])("%j is shown as %j", (line, shown) => {
    expect(readableLine(line)).toBe(shown);
  });

  it("is cut when nobody could read it", () => {
    expect(readableLine("x".repeat(50_000)).length).toBe(2001);
  });
});

describe("running a program in a box's workspace", () => {
  it("enters the folder before it becomes the program, whose arguments are never read by a shell", async () => {
    const { deps, asked } = dockerAnswering([out("ok")]);
    await runInWorkspace(
      deps,
      target,
      { command: ["composer", "update", "acme/kit; rm -rf /"], folder: "apps/site", env: ["NO_COLOR=1"] },
      { timeoutMs: 1000 },
    );
    expect(asked[0]).toMatchObject({
      service: "shop_dev",
      tty: false,
      env: ["NO_COLOR=1"],
      command: [
        "sh",
        "-c",
        'umask 022 && cd "$1" && shift && exec "$@"',
        "sh",
        "/workspace/apps/site",
        "composer",
        "update",
        "acme/kit; rm -rf /",
      ],
    });
  });

  it("keeps the two outputs apart when one of them is read", async () => {
    const { deps } = dockerAnswering([out('{"a":'), err("Warning: slow\r\n"), out("1}"), err("half")], 3);
    const run = await runInWorkspace(deps, target, { command: ["x"] }, { timeoutMs: 1000 });
    expect(run.stdout.toString()).toBe('{"a":1}');
    expect(run.tail).toEqual(["Warning: slow", "half"]);
    expect(run).toMatchObject({ exitCode: 3, truncated: false });
  });

  it("gives both as whole lines to whoever follows along, characters cut in two included", async () => {
    const text = Buffer.from("déjà vu\nsecond");
    const { deps } = dockerAnswering([
      { from: "stdout", bytes: text.subarray(0, 2) },
      { from: "stdout", bytes: text.subarray(2) },
      err("a warning\n\n"),
    ]);
    const lines: string[] = [];
    const run = await runInWorkspace(
      deps,
      target,
      { command: ["x"] },
      { timeoutMs: 1000, onLine: (line) => lines.push(line) },
    );
    expect(lines.sort()).toEqual(["a warning", "déjà vu", "second"]);
    expect([...run.tail].sort()).toEqual(lines);
    expect(run.stdout.length).toBe(0);
  });

  it("stops collecting past its limit, and says it did", async () => {
    const { deps } = dockerAnswering([out("12345"), out("67890")]);
    const run = await runInWorkspace(
      deps,
      target,
      { command: ["x"] },
      { timeoutMs: 1000, maxOutputBytes: 7 },
    );
    expect(run.stdout.toString()).toBe("1234567");
    expect(run.truncated).toBe(true);
  });

  it("waits for a program that was cancelled to be gone before it gives up on it", async () => {
    const answers = [true, true, false];
    const docker = Object.assign(new FakeDriver(), {
      execAttach: async (): Promise<ExecSession> => ({
        id: "exec",
        stream: new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() }),
        resize: async () => {},
        exited: () => new Promise<null>(() => {}),
        terminate: async () => {},
      }),
      inspectExec: async () => ({ running: answers.shift() ?? false, exitCode: null }),
    });
    const cancel = new AbortController();
    const run = runInWorkspace(
      { docker },
      target,
      { command: ["x"] },
      { timeoutMs: 1000, signal: cancel.signal },
    );
    cancel.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(answers).toEqual([]);
  });

  it("says the box is not running when Docker has no task to run it in", async () => {
    await expect(
      runInWorkspace({ docker: new FakeDriver() }, target, { command: ["x"] }, { timeoutMs: 1000 }),
    ).rejects.toMatchObject({ code: "box_not_running", status: 409 });
  });
});
