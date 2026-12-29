import type { FileHandle } from "node:fs/promises";
import { mkdir, open, rename } from "node:fs/promises";
import type { BlockList } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { PROXY_CONTAINER } from "../../bootstrap/proxy-container";
import { nearestClient } from "../../core/auth";
import type { AppDeps } from "../../core/context";
import { inOnePiece, readVisitLine, visitAsText, writesVisitsAsJson } from "../../core/proxy/access-log";
import { isRegistryRoute } from "../services/compile/registry";
import { visitsFolder } from "./engine";
import { VISITS_FILE } from "./names";

/** What is kept twice at most: the file being written, and the one before. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;
/** Rules look at how an address begins. The rest of one that never ends is only a way to fill a disk. */
const MAX_PATH_CHARS = 2_048;
/** The same for what else a visitor writes. */
const MAX_WORD_CHARS = 1_024;
const MAX_LINE_CHARS = 8_192;
/**
 * How long a line of the proxy's log may be and still be read whole. It takes a megabyte from a visitor, and
 * JSON can write one character of that as six: any less, and sending more would be a way out of sight.
 */
const MAX_WRITTEN_CHARS = 8 * 1024 * 1024;
/**
 * How far back the proxy's log is read again after a time nobody followed it, such as a restart of the panel.
 * CrowdSec goes by when it reads a visit, so hours of them at once would make everybody look hurried.
 */
const MAX_CATCH_UP_MS = 2 * 60_000;
const MAX_CATCH_UP_LINES = 20_000;
const RETRY_AFTER_MS = 5_000;

/** `[date] "GET /path HTTP/2.0" 200 …`: a visit in a proxy's text, after `client - account `. */
const ASKED = /^(\[[^\]]+\] "\S+ )(\S+)( \S+" \d{3} .*)$/;
/** How each one ends: the route that took it, where the proxy sent it, and how long that took. */
const ENDING = /"([^"]*)" "[^"]*" (\d+ms)$/;

/**
 * Reads one line of the proxy's log as CrowdSec gets it. Null when it isn't a visit, or when it is one to an
 * image registry: Docker asks for each layer before it sends it, and a new image, whose layers are not there
 * yet, looks like somebody who tries one page after the other.
 */
type VisitReader = (line: string, trusted: BlockList) => string | null;

/** How a value begins, once written down. */
function beginning(value: string, maxChars: number): string {
  const kept = inOnePiece(value.slice(0, maxChars));
  // Nor does it end in the middle of a code: `%E` is none.
  return kept.length <= maxChars ? kept : kept.slice(0, maxChars).replace(/%[0-9A-F]?$/, "");
}

/**
 * The proxy writes the whole chain of addresses a request came through, and the first is whatever its sender
 * says it is: only the nearest one that is no proxy of ours is kept. So is nothing of who signed in.
 *
 * Nor of where it was sent inside: CrowdSec leaves out a visit whole when that isn't the name of a host to it,
 * and the name of a service never is, for the `_` in it.
 */
export const readVisit: VisitReader = (line, trusted) => {
  const visit = readVisitLine(line);
  const client = visit === null ? null : nearestClient(visit.chain, trusted);
  if (visit === null || client === null || isRegistryRoute(visit.router ?? "")) {
    return null;
  }
  return visitAsText({
    ...visit,
    chain: client,
    account: null,
    method: beginning(visit.method, MAX_WORD_CHARS),
    path: beginning(visit.path, MAX_PATH_CHARS),
    referrer: visit.referrer?.slice(0, MAX_WORD_CHARS) ?? null,
    browser: visit.browser?.slice(0, MAX_WORD_CHARS) ?? null,
    sentTo: null,
  });
};

/**
 * The same from a proxy that writes text: one not started again since an earlier version, or whose owner
 * wants it so. What a visitor sent can pass for a line of its own there, so never use it on one that writes
 * JSON, whose log also holds the proxy's other messages as text.
 *
 * It is looked for from the end of the line, where what the proxy says stands. From its start, a name made of
 * the right characters has it looked for in so many ways that the whole panel waits, for hours if need be.
 */
export const readTextVisit: VisitReader = (line, trusted) => {
  const date = line.lastIndexOf(" [", line.lastIndexOf('] "'));
  const [, before, path, after] = ASKED.exec(line.slice(date + 1)) ?? [];
  if (path === undefined || after === undefined) {
    return null;
  }
  const client = nearestClient(line.slice(0, Math.max(0, line.indexOf(" - "))), trusted);
  const visit = `${client} - - ${before}${path.slice(0, MAX_PATH_CHARS)}${after.replace(ENDING, '"$1" "-" $2')}`;
  const isOfRegistry = isRegistryRoute(ENDING.exec(after)?.[1] ?? "");
  return client === null || isOfRegistry || visit.length > MAX_LINE_CHARS ? null : visit;
};

/** Hands the visits the proxy writes down to CrowdSec, as they come, for as long as it is started. */
export class VisitLog {
  /** The last visit written, whoever it was from. */
  lastVisitAt: number | null = null;
  /** What keeps the proxy's log from being read, since that began. */
  failure: { since: number; message: string } | null = null;
  /** Whether the proxy writes text, where a visitor can have any address written down. */
  canBeForged = false;

  private stopped: AbortController | null = null;
  private running: Promise<void> = Promise.resolve();
  /** The time Docker gave the last line that was read, to go on from there. */
  private readUpTo: string | null = null;

  constructor(
    private readonly deps: Pick<AppDeps, "config" | "docker" | "now">,
    private readonly trusted: () => BlockList,
    private readonly maxFileBytes = MAX_FILE_BYTES,
    private readonly retryAfterMs = RETRY_AFTER_MS,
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
    this.canBeForged = false;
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
      await sleep(this.retryAfterMs, undefined, { signal, ref: false }).catch(() => undefined);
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
      const proxy = await this.deps.docker.inspectPlainContainer(PROXY_CONTAINER);
      this.canBeForged = proxy !== null && !writesVisitsAsJson(proxy.env);
      const read = this.canBeForged ? readTextVisit : readVisit;
      // By its id: the one that takes its place may write otherwise.
      const lines = this.deps.docker.containerLogs(proxy?.id ?? PROXY_CONTAINER, {
        follow: true,
        timestamps: true,
        maxLineChars: MAX_WRITTEN_CHARS,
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
        const visit = read(line, trusted);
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
