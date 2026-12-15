import { open } from "node:fs/promises";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { constants, gunzipSync } from "node:zlib";
import type { DatabaseEngine } from "@opsifier/contract";
import { dumpStream } from "../backups/restore";

/** A file the panel will not hand to a database. The message is safe to show and says what to do. */
export class SqlFileRefused extends Error {
  override readonly name = "SqlFileRefused";

  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** A file that reads to its end and looks like SQL. */
export interface SqlFile {
  path: string;
  gzipped: boolean;
  /** How much the client will read: the size once unpacked. */
  bytes: number;
}

const REFUSALS = {
  upload_empty: "This file is empty.",
  sql_file_binary: "This is not a text file, so it cannot be run as SQL.",
  sql_file_damaged: "This file is damaged or incomplete: it cannot be unpacked to its end.",
  sql_file_archive: "This is an archive. Import the SQL file it holds, as it is or compressed with gzip.",
  sql_file_compression:
    "This file is compressed in a way the panel does not read. Import it as plain SQL, or compressed with gzip.",
  sql_file_custom_dump:
    "This file was made by pg_dump in its own format, not as SQL. Make it again with --format=plain, or turn it into SQL with pg_restore --file.",
  sql_file_whole_server:
    "This file holds a whole Postgres server, accounts included. Make it again with pg_dump, for the one database to import.",
  sql_file_utf16:
    "This file is in UTF-16, which PowerShell writes when a command's output is sent to a file with >. Make it again with the tool's own option: --file for pg_dump, --result-file for mysqldump.",
  sql_file_from_mysql:
    "This file comes from MySQL or MariaDB, and Postgres can't run it. Import it into a database of the kind it comes from. If it was converted for Postgres, remove the line at its start that says where it comes from.",
  sql_file_from_postgres:
    "This file comes from Postgres, and neither MySQL nor MariaDB can run it. Import it into a Postgres database. If it was converted, remove the line at its start that says where it comes from.",
} as const;

const refused = (code: keyof typeof REFUSALS): SqlFileRefused => new SqlFileRefused(code, REFUSALS[code]);

/** What a file that is not SQL starts with. */
const SIGNATURES: ReadonlyArray<{ bytes: Buffer; at?: number; code: keyof typeof REFUSALS }> = [
  { bytes: Buffer.from("PGDMP"), code: "sql_file_custom_dump" },
  // The first entry of the tar that `pg_dump --format=tar` makes, so ahead of any other tar.
  { bytes: Buffer.from("toc.dat\0"), code: "sql_file_custom_dump" },
  { bytes: Buffer.from("ustar"), at: 257, code: "sql_file_archive" },
  { bytes: Buffer.from("PK\x03\x04"), code: "sql_file_archive" },
  { bytes: Buffer.from("Rar!"), code: "sql_file_archive" },
  { bytes: Buffer.from([0x37, 0x7a, 0xbc, 0xaf]), code: "sql_file_archive" },
  // bzip2, xz, Zstandard and LZ4.
  { bytes: Buffer.from("BZh"), code: "sql_file_compression" },
  { bytes: Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a]), code: "sql_file_compression" },
  { bytes: Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), code: "sql_file_compression" },
  { bytes: Buffer.from([0x04, 0x22, 0x4d, 0x18]), code: "sql_file_compression" },
  { bytes: Buffer.from([0xff, 0xfe]), code: "sql_file_utf16" },
  { bytes: Buffer.from([0xfe, 0xff]), code: "sql_file_utf16" },
];

/** What the usual tools write at both ends of a file, which is how one cut short shows. */
const DUMPS = [
  {
    starts: /^-- PostgreSQL database dump$/m,
    ends: "-- PostgreSQL database dump complete",
    runsOn: (engine: DatabaseEngine) => engine === "postgres",
    elsewhere: "sql_file_from_postgres",
  },
  {
    starts: /^-- (?:MySQL|MariaDB) dump /m,
    ends: "-- Dump completed",
    runsOn: (engine: DatabaseEngine) => engine !== "postgres",
    elsewhere: "sql_file_from_mysql",
  },
] as const;

const dumpStarting = (text: string) => DUMPS.find(({ starts }) => starts.test(text));

const HEAD_BYTES = 4096;

async function readHead(path: string): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Reads the start of a file and refuses, at once, what this engine's client could not run. Returns
 * that start as text, unpacked.
 */
export async function inspectSqlHead(
  path: string,
  engine: DatabaseEngine,
): Promise<{ gzipped: boolean; text: string }> {
  const packed = await readHead(path);
  const gzipped = packed[0] === 0x1f && packed[1] === 0x8b;
  let head = packed;
  if (gzipped) {
    try {
      head = gunzipSync(packed, { finishFlush: constants.Z_SYNC_FLUSH }).subarray(0, HEAD_BYTES);
    } catch {
      throw refused("sql_file_damaged");
    }
  }
  if (head.length === 0) {
    throw refused("upload_empty");
  }
  const known = SIGNATURES.find(({ bytes, at = 0 }) => head.subarray(at, at + bytes.length).equals(bytes));
  if (known !== undefined) {
    throw refused(known.code);
  }
  if (head.includes(0)) {
    throw refused("sql_file_binary");
  }
  const text = head.toString("utf8");
  // The whole file is there when it is this short. Run over a database emptied first, it would be a loss.
  if (head.length < HEAD_BYTES && text.trim() === "") {
    throw refused("upload_empty");
  }
  if (/^-- PostgreSQL database cluster dump$/m.test(text)) {
    throw refused("sql_file_whole_server");
  }
  const dump = dumpStarting(text);
  if (dump !== undefined && !dump.runsOn(engine)) {
    throw refused(dump.elsewhere);
  }
  return { gzipped, text };
}

const LINE_FEED = 0x0a;
/** More than a comment or a statement that names a database takes. */
const LINE_START_BYTES = 512;

/** Counts what goes through, and reports the start of each line that begins with one of `firsts`. */
class LineStarts extends Writable {
  bytes = 0;
  private line = 1;
  private start: Buffer[] = [];
  /** How much of this line is in `start`, or null once the rest of it does not matter. */
  private kept: number | null = 0;

  constructor(
    private readonly firsts: ReadonlySet<number | undefined>,
    private readonly visit: (start: string, line: number) => void,
  ) {
    super({ highWaterMark: 1 << 20 });
  }

  override _write(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void): void {
    this.bytes += chunk.length;
    this.report(() => this.scan(chunk), callback);
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.report(() => this.endLine(), callback);
  }

  private report(work: () => void, callback: (error?: Error | null) => void): void {
    try {
      work();
    } catch (error) {
      callback(error as Error);
      return;
    }
    callback();
  }

  private scan(chunk: Buffer): void {
    let at = 0;
    while (at < chunk.length) {
      const next = chunk.indexOf(LINE_FEED, at);
      const end = next === -1 ? chunk.length : next;
      if (this.kept === 0 && end > at && !this.firsts.has(chunk[at])) {
        this.kept = null;
      }
      if (this.kept !== null && this.kept < LINE_START_BYTES) {
        const part = chunk.subarray(at, Math.min(end, at + LINE_START_BYTES - this.kept));
        this.start.push(part);
        this.kept += part.length;
      }
      if (next === -1) {
        return;
      }
      this.endLine();
      this.line += 1;
      at = end + 1;
    }
  }

  private endLine(): void {
    if (this.start.length > 0) {
      this.visit(Buffer.concat(this.start).toString("utf8"), this.line);
      this.start = [];
    }
    this.kept = 0;
  }
}

const firstsOf = (characters: string) => new Set<number | undefined>(Buffer.from(characters));

const MYSQL_NAME = "(?:`((?:[^`]|``)+)`|([^\\s;`]+))";
const USE_STATEMENT = new RegExp(`^\\s*USE\\s+${MYSQL_NAME}\\s*;`, "i");
/** As `mysqldump --databases` writes it, with its condition in a comment, or as a person would. */
const CREATE_DATABASE = new RegExp(
  `^\\s*CREATE\\s+(?:DATABASE|SCHEMA)\\s+(?:/\\*!\\d+ IF NOT EXISTS\\*/\\s*|IF\\s+NOT\\s+EXISTS\\s+)?${MYSQL_NAME}`,
  "i",
);
const MYSQL_OWN_DATABASES = ["mysql", "information_schema", "performance_schema", "sys"];

const nameIn = (match: RegExpExecArray | null): string | null =>
  match === null ? null : (match[1]?.replaceAll("``", "`") ?? match[2] ?? null);

/**
 * Finds where a file leaves the database it is meant for: the MySQL clients follow a `USE` wherever
 * it leads, and the safety copy is of one database only. Only a database that is there, or that the
 * file creates, counts: a line of text may well read `use strict;`.
 */
function departureFinder(databaseName: string, databases: readonly string[]) {
  const reachable = new Set([...databases, ...MYSQL_OWN_DATABASES]);
  return (start: string): string | null => {
    const created = nameIn(CREATE_DATABASE.exec(start));
    if (created !== null) {
      reachable.add(created);
    }
    const used = nameIn(USE_STATEMENT.exec(start));
    return used !== null && used !== databaseName && reachable.has(used) ? used : null;
  };
}

/**
 * Reads the whole file once before anything is touched: that it is whole, how much it unpacks to, and
 * that it stays in the database it is meant for. On Postgres that last part is not needed, since the
 * import's transaction holds the file in place. `databases` are the ones this server has.
 */
export async function checkSqlFile(
  path: string,
  engine: DatabaseEngine,
  databaseName: string,
  databases: readonly string[],
  signal: AbortSignal | undefined,
): Promise<SqlFile> {
  const { gzipped, text } = await inspectSqlHead(path, engine);
  const dump = dumpStarting(text);
  let complete = dump === undefined;
  const departure = engine === "postgres" ? null : departureFinder(databaseName, databases);

  const lines = new LineStarts(firstsOf(departure === null ? "-" : "-CcUu \t"), (start, line) => {
    if (dump !== undefined && start.startsWith(dump.ends)) {
      complete = true;
      return;
    }
    const other = departure?.(start) ?? null;
    if (other !== null) {
      throw new SqlFileRefused(
        "sql_file_other_database",
        `Line ${line} of this file switches to the database ${other}, so what follows would not go into ${databaseName}. Make the file again for one database, without --databases or --all-databases, or remove its CREATE DATABASE and USE lines.`,
      );
    }
  });

  try {
    await pipeline(dumpStream(path, gzipped), lines, { signal });
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    throw code?.startsWith("Z_") === true ? refused("sql_file_damaged") : error;
  }
  if (!complete) {
    throw new SqlFileRefused(
      "sql_file_incomplete",
      `This file was cut short: it starts as a dump, but the line that ends one is missing. Make it or download it again. If you took its end off yourself, add this line at the end: ${dump?.ends}`,
    );
  }
  return { path, gzipped, bytes: lines.bytes };
}

const BYTE_ORDER_MARK = Buffer.from([0xef, 0xbb, 0xbf]);

/** The file as its client reads it: unpacked, and without the mark some Windows editors put first. */
export async function* sqlText(file: Pick<SqlFile, "path" | "gzipped">): AsyncGenerator<Buffer> {
  let first = true;
  for await (const chunk of dumpStream(file.path, file.gzipped) as AsyncIterable<Buffer>) {
    const marked = first && chunk.subarray(0, BYTE_ORDER_MARK.length).equals(BYTE_ORDER_MARK);
    yield marked ? chunk.subarray(BYTE_ORDER_MARK.length) : chunk;
    first = false;
  }
}
