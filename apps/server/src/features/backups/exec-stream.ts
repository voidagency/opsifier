import { once } from "node:events";
import { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { DockerDriver, ExecSession } from "../../core/docker";

const HEADER_BYTES = 8;
/** Of a longer line only the start is kept: MariaDB's client repeats the statement that failed, whole. */
const MAX_STDERR_LINE_CHARS = 64 * 1024;

const heard = () => {};

/**
 * Has somebody listen to the errors of a stream from now on, for as long as it lasts. Node ends the whole
 * panel for one that nobody listens to, and a full disk is enough for that. Whoever reads the stream, writes
 * to it or waits for its end is told all the same.
 */
export function hear(stream: Readable | Writable | null | undefined): void {
  if (stream != null && !stream.listeners("error").includes(heard)) {
    stream.on("error", heard);
  }
}

/**
 * Splits Docker's exec stream into stdout, which may be gigabytes of a dump, and stderr, which is
 * reported line by line. Output is passed on as it arrives, and waits while its destination catches up,
 * so memory stays bounded however large the dump is. It fails as soon as its destination does, and with the
 * same error.
 */
class ExecDemuxer extends Writable {
  private header: Buffer = Buffer.alloc(0);
  private remaining = 0;
  private streamKind: "stdout" | "stderr" = "stdout";
  private framed: boolean | null = null;
  private stderrPartial = "";
  private readonly decoder = new TextDecoder();

  constructor(
    private readonly stdout: Writable | null,
    private readonly onStderr: (line: string) => void,
  ) {
    super({ highWaterMark: 1 << 20 });
    hear(this);
    if (stdout === null) {
      return;
    }
    const lost = () => {
      if (!this.writableFinished) {
        this.destroy(stdout.errored ?? new Error("What the command writes to was closed before its end."));
      }
    };
    if (stdout.destroyed || stdout.errored !== null) {
      lost();
      return;
    }
    stdout.once("error", lost).once("close", lost);
    this.once("close", () => stdout.off("error", lost).off("close", lost));
  }

  override _write(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void): void {
    this.process(chunk).then(
      () => callback(),
      (error: Error) => callback(error),
    );
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.flushStderr();
    callback();
  }

  private async process(chunk: Buffer): Promise<void> {
    if (this.framed === null) {
      const buffered = this.header.length === 0 ? chunk : Buffer.concat([this.header, chunk]);
      if (buffered.length < 4) {
        this.header = buffered;
        return;
      }
      this.header = Buffer.alloc(0);
      this.framed = isFramed(buffered);
      await this.deliver(buffered);
      return;
    }
    await this.deliver(chunk);
  }

  private async deliver(data: Buffer): Promise<void> {
    if (this.framed === false) {
      await this.toStdout(data);
      return;
    }
    let offset = 0;
    while (offset < data.length) {
      if (this.remaining === 0) {
        const taken = data.subarray(offset, offset + HEADER_BYTES - this.header.length);
        this.header = Buffer.concat([this.header, taken]);
        offset += taken.length;
        if (this.header.length === HEADER_BYTES) {
          this.streamKind = this.header[0] === 2 ? "stderr" : "stdout";
          this.remaining = this.header.readUInt32BE(4);
          this.header = Buffer.alloc(0);
        }
        continue;
      }
      const length = Math.min(this.remaining, data.length - offset);
      const payload = data.subarray(offset, offset + length);
      offset += length;
      this.remaining -= length;
      if (this.streamKind === "stderr") {
        this.feedStderr(payload);
      } else {
        await this.toStdout(payload);
      }
    }
  }

  private async toStdout(data: Buffer): Promise<void> {
    if (this.stdout === null || data.length === 0 || this.stdout.destroyed) {
      return;
    }
    if (!this.stdout.write(data)) {
      await once(this.stdout, "drain");
    }
  }

  private feedStderr(data: Buffer): void {
    const lines = (this.stderrPartial + this.decoder.decode(data, { stream: true })).split(/\r?\n/);
    this.stderrPartial = (lines.pop() ?? "").slice(0, MAX_STDERR_LINE_CHARS);
    for (const line of lines) {
      if (line !== "") {
        this.onStderr(line);
      }
    }
  }

  private flushStderr(): void {
    const rest = this.stderrPartial + this.decoder.decode();
    this.stderrPartial = "";
    if (rest !== "") {
      this.onStderr(rest);
    }
  }
}

/** The header of Docker's framing. Real exec streams always have it; test doubles often don't. */
function isFramed(data: Buffer): boolean {
  const [kind, a, b, c] = data;
  return kind !== undefined && kind <= 2 && a === 0 && b === 0 && c === 0;
}

export interface SessionOptions {
  /** Sent to the process's stdin. Null closes stdin straight away. */
  stdin?: Readable | null;
  /**
   * Receives stdout. Never ended here: the caller decides when its pipeline is done. One that fails ends the
   * process, and this with its own error. What closing it brings is for the caller to wait for.
   */
  stdout?: Writable | null;
  onStderr?: (line: string) => void;
  signal?: AbortSignal;
  timeoutMs: number;
}

export interface BinaryExecOptions extends SessionOptions {
  docker: Pick<DockerDriver, "execAttach">;
  service: string;
  /** `user` is a `uid:gid`. Without one, the process runs as the container's own user. */
  plan: { command: string[]; env?: string[]; user?: string };
}

/** What Docker said the process exited with. Non-zero is for the caller to report. */
export interface BinaryExecResult {
  exitCode: number | null;
  /** Set when the process ended before reading all of its input. */
  stdinFailed: boolean;
}

/** Runs one process in a service's container with its stdin and stdout attached to streams. */
export async function runBinaryExec(options: BinaryExecOptions): Promise<BinaryExecResult> {
  const { docker, service, plan, ...streams } = options;
  hear(streams.stdin);
  hear(streams.stdout);
  let session: ExecSession;
  try {
    streams.signal?.throwIfAborted();
    session = await docker.execAttach({
      service,
      command: plan.command,
      env: plan.env,
      tty: false,
      ...(plan.user === undefined ? {} : { user: plan.user }),
    });
  } catch (error) {
    streams.stdin?.destroy();
    throw error;
  }
  return driveSession(session, streams);
}

/**
 * Attaches a process that has just started to streams, until it ends. Docker keeps one running after its
 * client goes away, so cancelling or timing out ends it explicitly.
 */
export async function driveSession(session: ExecSession, options: SessionOptions): Promise<BinaryExecResult> {
  const { stdin = null, stdout = null, onStderr = () => {}, signal, timeoutMs } = options;
  for (const stream of [session.stream, session.messages, stdin, stdout]) {
    hear(stream);
  }

  const outputs = [session.stream.pipe(new ExecDemuxer(stdout, onStderr))];
  if (session.messages !== undefined) {
    // Heard however long the output has to wait for its destination.
    outputs.push(session.messages.pipe(new ExecDemuxer(null, onStderr)));
  }

  const broken = Promise.race(
    outputs.map(
      (output) =>
        new Promise<{ error: Error }>((resolve) => {
          output.once("error", (error) => resolve({ error }));
        }),
    ),
  );

  let stdinFailed = false;
  if (stdin === null) {
    session.stream.end();
  } else if (stdin.destroyed) {
    stdinFailed = true;
    session.stream.end();
  } else {
    // Not `pipeline`, which would tear the socket down on a read error and lose the process's stderr.
    stdin.on("error", () => {
      stdinFailed = true;
      session.stream.end();
    });
    session.stream.on("close", () => {
      if (stdin instanceof Readable && !stdin.destroyed) {
        stdinFailed = !stdin.readableEnded;
        stdin.destroy();
      }
    });
    stdin.pipe(session.stream);
  }

  const timer = new AbortController();
  let exitCode: number | null;
  try {
    const outcome = await Promise.race([
      broken,
      session.exited().catch(() => null),
      sleep(timeoutMs, "timeout" as const, { signal: anySignal([signal, timer.signal]), ref: false }).catch(
        () => "aborted" as const,
      ),
    ]);
    if (typeof outcome === "object" && outcome !== null) {
      await stopExec(session);
      throw outcome.error;
    }
    if (outcome === "timeout" || outcome === "aborted") {
      await stopExec(session);
      if (outcome === "timeout") {
        throw new Error(`The command was stopped after running for ${Math.round(timeoutMs / 1000)} seconds.`);
      }
      throw signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }
    exitCode = outcome;
  } finally {
    timer.abort();
  }

  // With a real daemon the streams have already ended by now. Test doubles only end them on request.
  await new Promise((resolve) => setImmediate(resolve));
  try {
    for (const output of outputs) {
      if (!output.writableEnded) {
        output.end();
      }
      await finished(output);
    }
  } finally {
    session.stream.destroy();
    session.messages?.destroy();
  }
  return { exitCode, stdinFailed };
}

function anySignal(signals: Array<AbortSignal | undefined>): AbortSignal {
  return AbortSignal.any(signals.filter((signal): signal is AbortSignal => signal !== undefined));
}

async function stopExec(session: ExecSession): Promise<void> {
  try {
    await session.terminate?.();
  } catch {
    // The container may already be gone, which ended the process as well.
  }
  session.stream.destroy();
  session.messages?.destroy();
}
