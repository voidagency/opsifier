import { type Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import type { AppDeps } from "../../core/context";
import {
  archiveEnv,
  NO_PASSPHRASE,
  UnsafeArchiveError,
  unreadableArchive,
} from "../service-tabs/source/build/archive";
import { type ArchiveContent, type ArchiveRules, ArchiveStream, tooLarge } from "./archive-stream";

const READ_TIMEOUT_MS = 6 * 60 * 60 * 1000;

/**
 * What may come in. bsdtar reads much more, and one of those must never get through: an `mtree` is a
 * list of files that bsdtar, when it converts one, goes and fetches from the disk of this server.
 */
const ACCEPTED_FORMATS = /^(?:tar\b|GNU tar|POSIX (?:ustar|pax)|ZIP\b|7-Zip|RAR)/;
/** The ones that may be protected by a password, or damaged in a way that their listing does not show. */
const SEALED_FORMATS = /^(?:ZIP\b|7-Zip|RAR)/;
/** The last line of a listing. A name cannot look like it: each entry's own line starts with its mode. */
const FORMAT_LINE = /^Archive Format: (.*), {2}Compression: /;
const OWN_LINE = "bsdtar: ";

const notAnArchive = () => new UnsafeArchiveError("This is not a zip, tar, 7z or rar archive.");

/** An archive that was read to its end, and what it holds. */
export interface CheckedArchive {
  file: string;
  rules: ArchiveRules;
  content: ArchiveContent;
}

type Deps = Pick<AppDeps, "tools">;

/** What bsdtar itself takes the file for. It is asked for nothing that could touch the disk. */
async function formatOf(deps: Deps, file: string, signal?: AbortSignal): Promise<string> {
  const formats: string[] = [];
  const { exitCode, tail } = await deps.tools.run({
    command: "bsdtar",
    args: [...NO_PASSPHRASE, "-tvvvf", file],
    env: archiveEnv(),
    signal,
    timeoutMs: READ_TIMEOUT_MS,
    onLine: (line) => {
      const format = FORMAT_LINE.exec(line)?.[1];
      if (format !== undefined) {
        formats.push(format);
      }
    },
  });
  const format = formats.at(-1);
  if (
    format === undefined ? tail.some((line) => line.includes("Unrecognized")) : !ACCEPTED_FORMATS.test(format)
  ) {
    throw notAnArchive();
  }
  // Names are in there too, and may hold the very words an error is told by.
  if (exitCode !== 0 || format === undefined) {
    throw unreadableArchive(tail.filter((line) => line.startsWith(OWN_LINE)));
  }
  return format;
}

/** Runs bsdtar with its output going to `into`, which stops it as soon as it refuses something. */
async function pour(
  deps: Deps,
  args: readonly string[],
  into: Writable,
  signal?: AbortSignal,
): Promise<void> {
  const refusal = new AbortController();
  into.once("error", (error) => refusal.abort(error));
  const { exitCode, tail } = await deps.tools.run({
    command: "bsdtar",
    args,
    env: archiveEnv(),
    stdout: into,
    signal: signal === undefined ? refusal.signal : AbortSignal.any([signal, refusal.signal]),
    timeoutMs: READ_TIMEOUT_MS,
  });
  if (exitCode !== 0) {
    throw unreadableArchive(tail);
  }
  await finished(into, { readable: false });
}

/** Counts what comes out of an archive, which may be far more than what went in. */
class UnpackedBytes extends Writable {
  private bytes = 0;

  constructor(private readonly maxBytes: number) {
    super();
  }

  override _write(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void): void {
    this.bytes += chunk.length;
    callback(this.bytes > this.maxBytes ? tooLarge(this.maxBytes) : null);
  }
}

const asTar = (file: string): string[] => ["-c", "-f", "-", "--format=gnutar", `@${file}`];

/** Reads a whole archive without writing anything, and refuses one that could not be unpacked in full. */
export async function checkArchive(
  deps: Deps,
  file: string,
  limits: Omit<ArchiveRules, "fromZip">,
  signal?: AbortSignal,
): Promise<CheckedArchive> {
  const format = await formatOf(deps, file, signal);
  if (SEALED_FORMATS.test(format)) {
    // Converting takes no password, and asks for one without end.
    await pour(deps, [...NO_PASSPHRASE, "-xOf", file], new UnpackedBytes(limits.maxBytes), signal);
  }
  const rules: ArchiveRules = { ...limits, fromZip: format.startsWith("ZIP") };
  const stream = new ArchiveStream(rules, null);
  await pour(deps, asTar(file), stream, signal);
  const { content } = stream;
  if (content.files + content.folders + content.links === 0) {
    throw new UnsafeArchiveError("This archive is empty.");
  }
  return { file, rules, content };
}

/** Hands a checked archive to `unpack` as the tar stream of what goes in the volume. */
export async function sendArchive(
  deps: Deps,
  { file, rules }: CheckedArchive,
  unpack: (stream: Readable, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
  onProgress: (bytes: number) => void = () => {},
): Promise<void> {
  const stream = new ArchiveStream(rules, onProgress);
  const failure = new AbortController();
  const either = AbortSignal.any([signal, failure.signal]);
  // Whichever side fails first is the reason, and takes the other one down with it.
  const sides = [pour(deps, asTar(file), stream, either), unpack(stream, either)].map((side) =>
    side.catch((error: unknown) => failure.abort(error)),
  );
  await Promise.all(sides);
  signal.throwIfAborted();
  failure.signal.throwIfAborted();
}
