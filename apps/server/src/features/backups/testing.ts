import { Duplex } from "node:stream";
import { gunzipSync } from "node:zlib";
import { nanoid } from "nanoid";
import { vi } from "vitest";
import type { ExecOptions, ExecSession } from "../../core/docker";
import type { TestContext } from "../../testing/harness";
import { insertRestore, type NewRestoreRow } from "./repo";

/** What a simulated database does when asked to dump or to import. */
export interface FakeEngineOptions {
  version?: string;
  databases?: string[];
  sizeBytes?: number;
  /** What a dump writes to stdout. */
  dump?: Buffer | string;
  dumpExit?: number;
  /** Has a dump write it over and over until it is told to stop, as one of a large database does for hours. */
  endlessDump?: boolean;
  importExit?: number;
  importStderr?: string;
  /** Leaves the completion marker out of the import's output, as a cut-short import would. */
  noMarker?: boolean;
  /** What the panel loses of an import: how it ended, which Docker never says then, or all it wrote as well. */
  loses?: "exit code" | "everything";
  /** What the database holds, one line each, exactly as the engine's own client prints it. */
  objects?: string[];
  /** What it writes instead of dropping anything, as an engine that refuses to does. */
  dropRefusal?: string;
  /** Has the engine refuse to look at its tables again. */
  recountFails?: boolean;
  /** Has the engine leave the panel without an answer once an import is over. */
  silentAfterImport?: boolean;
  /** What Postgres says of the import's transaction. Left out, it follows how the import ended. */
  transactionStatus?: "committed" | "aborted" | "in progress" | null;
}

/** The number a simulated Postgres gives to the transaction of an import. */
export const FAKE_TRANSACTION = "4242";

export interface FakeEngine {
  options: FakeEngineOptions;
  dumps: ExecOptions[];
  imports: Array<{ options: ExecOptions; stdin: Buffer }>;
  /** Each time the engine was told to look at its tables again, and in which service. */
  recounts: ExecOptions[];
  /** Everything run, in order, as the command's first word. */
  commands: string[];
  /** Every script sent on stdin that the engine answered as a query, whole. */
  scripts: string[];
  /** Set to hold every dump back until `release()` is called. */
  holdDumps: boolean;
  /** The same for every import. */
  holdImports: boolean;
  /** How many of them are being held back right now. */
  held: () => number;
  release: () => void;
  terminated: number;
  /** Runs just before an import is answered, so a test can change how that one import ends. */
  beforeImport?: (options: ExecOptions, index: number) => void;
}

export function framed(streamType: 1 | 2, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header[0] = streamType;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

const isDump = (command: string[]): boolean =>
  command[0] === "pg_dump" ||
  command[0] === "pg_dumpall" ||
  command[0] === "mysqldump" ||
  command[0] === "mariadb-dump" ||
  (command[0] === "/bin/sh" &&
    (command[2]?.includes("mongodump") === true || command[2]?.includes("SHOW CREATE USER") === true)) ||
  (command[0] === "mongosh" && command.includes("--eval"));

/** What follows a dump that only goes back where it comes from: here, there is nothing more to say. */
const isAfterDump = (command: string[]): boolean =>
  command.some((word) => word.includes("mysql.procs_priv") || word.includes("DROP SCHEMA IF EXISTS public"));

/** The panel's own question once an import is over. */
const isProbe = (command: string[]): boolean =>
  command.includes("-w") || command.some((word) => word.startsWith("--host="));

const isRecount = (command: string[]): boolean =>
  command[0] === "/bin/sh" && command[2]?.includes("ANALYZE NO_WRITE_TO_BINLOG") === true;

const isRestore = (command: string[]): boolean =>
  command[0] === "/bin/sh" && command[2]?.includes("mongorestore") === true;

/**
 * Replaces exec with a pretend database. It speaks Docker's framing, so the real demultiplexer is what
 * gets tested, and it keeps every import's bytes so a test can read what the database would have received.
 */
/** A restore of one database under way, as the panel notes it when it begins. Answers with its identifier. */
export function noteRestore(
  { deps }: TestContext,
  projectName: string,
  serviceName: string,
  change: Partial<NewRestoreRow> = {},
): string {
  const id = nanoid();
  insertRestore(deps.db, {
    id,
    projectName,
    serviceName,
    kind: "database",
    scope: "database",
    backupId: null,
    storageProviderName: "Local Disk",
    sourcePath: "app.sql.gz",
    databaseName: "app",
    volumeName: null,
    status: "running",
    phase: "importing",
    safetyBackupId: null,
    unresolved: false,
    actorEmail: null,
    actionId: null,
    createdAt: new Date(deps.now()),
    ...change,
  });
  return id;
}

export function fakeEngine(context: TestContext, options: FakeEngineOptions = {}): FakeEngine {
  const waiting: Array<() => void> = [];
  let lastImport: "committed" | "aborted" = "committed";
  const engine: FakeEngine = {
    options: {
      version: "18.1",
      databases: ["postgres", "app"],
      sizeBytes: 1024,
      dump: "-- dump of the database\nCREATE TABLE items (id int);\n",
      ...options,
    },
    dumps: [],
    imports: [],
    recounts: [],
    commands: [],
    scripts: [],
    holdDumps: false,
    holdImports: false,
    held: () => waiting.length,
    release: () => {
      const work = waiting.shift();
      work?.();
    },
    terminated: 0,
  };

  vi.spyOn(context.docker, "execAttach").mockImplementation(async (execOptions): Promise<ExecSession> => {
    const command = execOptions.command;
    engine.commands.push(command[0] ?? "");
    const stdin: Buffer[] = [];
    let finish: (code: number | null) => void = () => {};
    const exited = new Promise<number | null>((resolve) => {
      finish = resolve;
    });

    const respond = (stream: Duplex, payload: Buffer, exitCode: number | null, stderr = "") => {
      if (stderr !== "") {
        stream.push(framed(2, Buffer.from(stderr, "utf8")));
      }
      if (payload.length > 0) {
        stream.push(framed(1, payload));
      }
      stream.push(null);
      finish(exitCode);
    };

    const session: Duplex = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, callback) {
        stdin.push(Buffer.from(chunk));
        callback();
      },
      final(callback) {
        callback();
        const input = Buffer.concat(stdin);
        const text = input.toString("utf8");
        const isImport =
          !isDump(command) && !isRecount(command) && (isRestore(command) || !text.includes("opsifier-ok"));
        const work = () => {
          if (isAfterDump(command)) {
            respond(session, Buffer.alloc(0), 0);
            return;
          }
          if (engine.options.silentAfterImport === true && isProbe(command)) {
            respond(session, Buffer.alloc(0), 2, "could not connect to server\n");
            return;
          }
          if (isDump(command)) {
            engine.dumps.push(execOptions);
            if (engine.options.endlessDump === true) {
              const piece = framed(1, Buffer.from(engine.options.dump as Buffer | string));
              const goOn = () => {
                if (!session.destroyed) {
                  session.push(piece);
                  setTimeout(goOn, 1);
                }
              };
              goOn();
              return;
            }
            respond(
              session,
              Buffer.from(engine.options.dump as Buffer | string),
              engine.options.dumpExit ?? 0,
            );
            return;
          }
          if (isRecount(command)) {
            engine.recounts.push(execOptions);
            const fails = engine.options.recountFails === true;
            respond(
              session,
              Buffer.from(fails ? "" : "opsifier-ok\n"),
              fails ? 1 : 0,
              fails ? "ERROR 1142: denied\n" : "",
            );
            return;
          }
          if (isImport) {
            engine.beforeImport?.(execOptions, engine.imports.length);
            engine.imports.push({ options: execOptions, stdin: input });
            const importExit = engine.options.importExit ?? 0;
            const started = text.includes("opsifier-transaction:")
              ? `opsifier-transaction:${FAKE_TRANSACTION}\n`
              : "";
            const finished = engine.options.noMarker || importExit !== 0 ? "" : "opsifier-restore-complete\n";
            lastImport = finished === "" ? "aborted" : "committed";
            const { loses } = engine.options;
            respond(
              session,
              Buffer.from(loses === "everything" ? "" : `${started}${finished}`),
              loses === undefined ? importExit : null,
              engine.options.importStderr ?? "",
            );
            return;
          }
          engine.scripts.push(text);
          const { dropRefusal } = engine.options;
          if (dropRefusal !== undefined && text.includes("DROP ")) {
            respond(session, Buffer.alloc(0), 1, dropRefusal);
            return;
          }
          respond(session, Buffer.from(queryAnswer(engine.options, text, lastImport)), 0);
        };
        if ((engine.holdDumps && isDump(command)) || (engine.holdImports && isImport)) {
          waiting.push(work);
        } else {
          work();
        }
      },
    });

    return {
      stream: session,
      resize: async () => {},
      exited: () => exited,
      terminate: async () => {
        engine.terminated += 1;
        if (!session.destroyed) {
          session.destroy();
        }
        finish(143);
      },
    };
  });

  return engine;
}

function queryAnswer(options: FakeEngineOptions, query: string, lastImport: "committed" | "aborted"): string {
  const marker = "opsifier-ok\n";
  if (query.includes("txid_status")) {
    const status = options.transactionStatus === undefined ? lastImport : options.transactionStatus;
    return `${status ?? ""}\n${marker}`;
  }
  if (query.includes("server_version") || query.includes("VERSION()")) {
    return `${options.version}\n${marker}`;
  }
  if (query.includes("pg_database_size") || query.includes("data_length") || query.includes("stats()")) {
    return `${options.sizeBytes}\n${marker}`;
  }
  if (
    query.includes("pg_database") ||
    query.includes("SHOW DATABASES") ||
    query.includes("schema_name") ||
    query.includes("listDatabases")
  ) {
    return `${(options.databases ?? []).join("\n")}\n${marker}`;
  }
  if (query.includes("table_type") || query.includes("getCollectionNames")) {
    const held = options.objects ?? [query.includes("table_type") ? "BASE TABLE:orders" : "orders"];
    return `${held.join("\n")}\n${marker}`;
  }
  return marker;
}

export const unzip = (data: Buffer): string => gunzipSync(data).toString("utf8");
