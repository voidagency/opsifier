import type { FileHandle } from "node:fs/promises";
import { mkdir, open, rename } from "node:fs/promises";
import type { BlockList } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { PROXY_CONTAINER } from "../../bootstrap/proxy-container";
import { nearestClient } from "../../core/auth";
import type { AppDeps } from "../../core/context";
import { visitsFolder } from "./engine";
import { VISITS_FILE } from "./names";

/** What is kept twice at most: the file being written, and the one before. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;
/** Rules look at how an address begins. The rest of one that never ends is only a way to fill a disk. */
const MAX_PATH_CHARS = 2_048;
const MAX_LINE_CHARS = 8_192;
/**
 * How far back the proxy's log is read again after a time nobody followed it, such as a restart of the panel.
 * CrowdSec goes by when it reads a visit, so hours of them at once would make everybody look hurried.
 */
const MAX_CATCH_UP_MS = 2 * 60_000;
const MAX_CATCH_UP_LINES = 20_000;
const RETRY_AFTER_MS = 5_000;

/** `client - account [date] "GET /path HTTP/2.0" 200 …`, which is how the proxy writes a visit down. */
const VISIT = /^(.+?) - .*? (\[[^\]]+\] "\S+ )(\S+)( \S+" \d{3} .*)$/;
/** How each one ends: where the proxy sent it, and how long that took. */
const SENT_TO = /"[^"]*" (\d+ms)$/;

/**
 * One line of the proxy's log as CrowdSec gets it, or null when it isn't a visit. The proxy writes the whole
 * chain of addresses a request came through, and the first is whatever its sender says it is: only the
 * nearest one that is no proxy of ours is kept. So is nothing of who signed in.
 *
 * Nor of where it was sent inside: CrowdSec leaves out a visit whole when that isn't the name of a host to it,
 * and the name of a service never is, for the `_` in it.
 */
export function readVisit(line: string, trusted: BlockList): string | null {
  const [, chain, before, path, after] = VISIT.exec(line) ?? [];
  if (chain === undefined || path === undefined || after === undefined) {
    return null;
  }
  const client = nearestClient(chain, trusted);
  const visit = `${client} - - ${before}${path.slice(0, MAX_PATH_CHARS)}${after.replace(SENT_TO, '"-" $1')}`;
  return client === null || visit.length > MAX_LINE_CHARS ? null : visit;
}

/** Hands the visits the proxy writes down to CrowdSec, as they come, for as long as it is started. */
export class VisitLog {
  /** The last visit written, whoever it was from. */
  lastVisitAt: number | null = null;
  /** What keeps the proxy's log from being read, since that began. */
  failure: { since: number; message: string } | null = null;

  private stopped: AbortController | null = null;
  private running: Promise<void> = Promise.resolve();
  /** The time Docker gave the last line that was read, to go on from there. */
  private readUpTo: string | null = null;

  constructor(
    private readonly deps: Pick<AppDeps, "config" | "docker" | "now">,
    private readonly trusted: () => BlockList,
    private readonly maxFileBytes = MAX_FILE_BYTES,
  ) {}

  start(): void {
    if (this.stopped !== null) {
      return;
    }
    const stopped = new AbortController();
    this.stopped = stopped;
    this.running = this.running.then(() => this.follow(stopped.signal));
  }

  async stop(): Promise<void> {
    this.stopped?.abort();
    this.stopped = null;
    await this.running;
    this.failure = null;
    this.lastVisitAt = null;
    this.readUpTo = null;
  }

  private get file(): string {
    return join(visitsFolder(this.deps), VISITS_FILE);
  }

  private async follow(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.copy(signal);
      } catch (error) {
        if (!signal.aborted) {
          const message = error instanceof Error ? error.message : String(error);
          this.failure = { since: this.failure?.since ?? this.deps.now(), message };
        }
      }
      // The proxy's container is replaced now and then, and its log ends with it.
      await sleep(RETRY_AFTER_MS, undefined, { signal, ref: false }).catch(() => undefined);
    }
  }

  private async copy(signal: AbortSignal): Promise<void> {
    await mkdir(visitsFolder(this.deps), { recursive: true, mode: 0o700 });
    let handle = await open(this.file, "a", 0o600);
    try {
      const found = await handle.stat();
      let { size } = found;
      if (size > 0) {
        this.lastVisitAt ??= found.mtimeMs;
      }
      const before = this.readUpTo;
      const last = before === null ? this.lastVisitAt : Date.parse(before);
      const from = last === null ? null : Math.max(last, this.deps.now() - MAX_CATCH_UP_MS);
      const trusted = this.trusted();
      const lines = this.deps.docker.containerLogs(PROXY_CONTAINER, {
        follow: true,
        timestamps: true,
        signal,
        ...(from === null ? { tail: 0 } : { tail: MAX_CATCH_UP_LINES, since: Math.floor(from / 1000) }),
      });
      for await (const { line, timestamp } of lines) {
        this.failure = null;
        if (timestamp !== undefined) {
          // Docker counts from a whole second, so the last of what was read before comes again.
          if (before !== null && timestamp <= before) {
            continue;
          }
          this.readUpTo = timestamp;
        }
        const visit = readVisit(line, trusted);
        if (visit === null) {
          continue;
        }
        size += (await handle.write(`${visit}\n`)).bytesWritten;
        this.lastVisitAt = this.deps.now();
        if (size > this.maxFileBytes) {
          handle = await this.turn(handle);
          size = 0;
        }
      }
    } finally {
      await handle.close();
    }
  }

  /** Starts a new file. CrowdSec notices, and goes on with that one. */
  private async turn(full: FileHandle): Promise<FileHandle> {
    await full.close();
    await rename(this.file, `${this.file}.1`);
    return open(this.file, "a", 0o600);
  }
}
