import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { type EngineBackupOps, type EngineCredentials, postgresQuery } from "../backups/engines";
import { runBinaryExec } from "../backups/exec-stream";
import { currentObjects, RESTORE_COMPLETE_MARKER, reloadSafetyCopy } from "../backups/restore";
import { DUMP_TIMEOUT_MS, progressLogger, queryEngine, redactorFor, secretsOf } from "../backups/run";
import type { ExecPlan } from "../databases/exec";
import { describeExit, ErrorOutput } from "./error-output";
import { hintForSqlError } from "./sql-errors";
import { type SqlFile, sqlText } from "./sql-file";

/** The database a file goes into, and what reaches it. */
export interface SqlTarget {
  deps: AppDeps;
  /** The database's service in Swarm. */
  service: string;
  ops: EngineBackupOps;
  credentials: EngineCredentials;
  databaseName: string;
  ctx: ActionContext;
}

/** Runs a file in one database, and undoes it when the file fails part of the way. */
export interface SqlLoader {
  load(file: SqlFile, emptyFirst: boolean): Promise<void>;
  /** After a load that failed: whether the database is known to be as it was before. */
  untouched(): Promise<boolean>;
  putBack(safetyFile: string): Promise<void>;
}

/** How an error starts, for either client. Text repeated from the file may well hold the same words. */
const ERROR_LINE = /^(?:Line \d+: |psql: )?(?:ERROR|FATAL|PANIC|error)\b/;

const KEPT_OUTPUT_CHARS = 4096;

/** The two ends of what a client prints: the panel's own lines are there, and the file's in between. */
class OutputEnds extends Writable {
  head = "";
  tail = "";

  override _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    const text = chunk.toString("utf8");
    if (this.head.length < KEPT_OUTPUT_CHARS) {
      this.head = (this.head + text).slice(0, KEPT_OUTPUT_CHARS);
    }
    this.tail = (this.tail + text).slice(-KEPT_OUTPUT_CHARS);
    callback();
  }
}

interface ScriptRun {
  plan: ExecPlan;
  script: AsyncIterable<Buffer>;
  output: OutputEnds;
  rewriteError?: (line: string) => string;
  emptied: boolean;
  signal?: AbortSignal;
}

/** The client ended by itself before the script did. One that was cut off fails in another way. */
class ClientStopped extends Error {}

/** Feeds a script to the engine's own client, and fails with that client's first error. */
async function runScript(to: SqlTarget, run: ScriptRun): Promise<void> {
  const redactor = redactorFor(to.credentials);
  const errors = new ErrorOutput(
    to.ctx,
    (line) => ERROR_LINE.test(line),
    (raw) => (run.rewriteError ?? String)(redactor.apply(raw)),
  );
  const { exitCode, stdinFailed } = await runBinaryExec({
    docker: to.deps.docker,
    service: to.service,
    plan: run.plan,
    stdin: Readable.from(run.script, { objectMode: false, highWaterMark: 1 << 20 }),
    stdout: run.output,
    onStderr: errors.add,
    signal: run.signal,
    timeoutMs: DUMP_TIMEOUT_MS,
  });
  if (exitCode === null) {
    throw new Error("The connection to the database's container was lost.");
  }
  if (exitCode !== 0) {
    const hint = errors.first === null ? null : hintForSqlError(errors.first, run.emptied);
    throw new ClientStopped(
      [errors.first ?? describeExit("client", exitCode), hint].filter((part) => part !== null).join(". "),
    );
  }
  if (stdinFailed || !run.output.tail.includes(RESTORE_COMPLETE_MARKER)) {
    throw new ClientStopped("The client ended before it had read the whole file.");
  }
}

/** The file, with how far it is written to the log from time to time. */
async function* withProgress(file: SqlFile, ctx: ActionContext): AsyncGenerator<Buffer> {
  const report = progressLogger(ctx, "Loaded", file.bytes);
  let sent = 0;
  for await (const chunk of sqlText(file)) {
    yield chunk;
    sent += chunk.length;
    report(sent);
  }
}

/**
 * The lone semicolon ends a last statement that has none, and does nothing after one that has. Lines
 * end as on Windows, because a file made there leaves the client expecting it: after `DELIMITER ;`
 * such a file has made the carriage return part of what ends a statement.
 */
const MYSQL_END = `\r\n;\r\nSELECT '${RESTORE_COMPLETE_MARKER}';\r\n`;

async function* mysqlScript(text: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  yield* text;
  yield Buffer.from(MYSQL_END);
}

/** MySQL and MariaDB keep each statement as it comes, so a file that fails has to be undone. */
export function mysqlLoader(to: SqlTarget): SqlLoader {
  const { deps, service, ops, credentials, databaseName, ctx } = to;
  let before: string[] = [];
  let started = false;

  return {
    async load(file, emptyFirst) {
      before = (await currentObjects(deps, service, ops, credentials, databaseName, ctx.signal)) ?? [];
      ctx.signal.throwIfAborted();
      started = true;
      if (emptyFirst && before.length > 0 && ops.dropObjects !== null) {
        ctx.log(`Emptying the database: ${before.length} object(s) to remove`);
        // Not given the signal: a client told to stop could still be removing while the data goes back.
        await queryEngine(
          deps,
          service,
          ops.dropObjects(credentials, databaseName, before),
          "Could not empty the database",
          secretsOf(credentials),
          undefined,
          DUMP_TIMEOUT_MS,
        );
      }
      await runScript(to, {
        plan: ops.restore(credentials, databaseName, databaseName),
        script: mysqlScript(withProgress(file, ctx)),
        output: new OutputEnds(),
        emptied: emptyFirst,
        signal: ctx.signal,
      });
    },
    untouched: async () => !started,
    putBack: (safetyFile) =>
      reloadSafetyCopy(deps, service, ops, "database", credentials, databaseName, before, safetyFile, ctx),
  };
}

const TRANSACTION_MARKER = "opsifier-transaction:";

/**
 * A file may connect somewhere else with `\connect`. A connection starts read-only, so that it can do
 * nothing there, and only the import's own is allowed to write.
 */
const POSTGRES_START = [
  "BEGIN READ WRITE;",
  "SET default_transaction_read_only = off;",
  `SELECT '${TRANSACTION_MARKER}' || txid_current();`,
];

/**
 * Removes every schema with what it holds, and makes `public` again with the owner and the rights it
 * had. What an extension brought along goes with the extension.
 */
const POSTGRES_EMPTY = [
  "DO $opsifier$",
  "DECLARE",
  "  entry record;",
  "  owner text;",
  "  rights aclitem[];",
  "BEGIN",
  "  SELECT nspowner::regrole::text, nspacl INTO owner, rights FROM pg_namespace WHERE nspname = 'public';",
  "  PERFORM lo_unlink(oid) FROM pg_largeobject_metadata;",
  "  FOR entry IN",
  "    SELECT nspname FROM pg_namespace AS space",
  "    WHERE nspname <> 'information_schema' AND left(nspname, 3) <> 'pg_' AND NOT EXISTS (",
  "      SELECT 1 FROM pg_depend",
  "      WHERE classid = 'pg_namespace'::regclass AND objid = space.oid AND deptype = 'e'",
  "    )",
  "  LOOP",
  "    EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', entry.nspname);",
  "  END LOOP;",
  "  IF owner IS NULL THEN",
  "    CREATE SCHEMA public;",
  "    RETURN;",
  "  END IF;",
  "  EXECUTE 'CREATE SCHEMA public AUTHORIZATION ' || owner;",
  "  FOR entry IN SELECT grantee, privilege_type, is_grantable FROM aclexplode(rights) LOOP",
  "    EXECUTE format('GRANT %s ON SCHEMA public TO %s', entry.privilege_type,",
  "      CASE WHEN entry.grantee = 0 THEN 'PUBLIC' ELSE entry.grantee::regrole::text END)",
  "      || CASE WHEN entry.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END;",
  "  END LOOP;",
  "END",
  "$opsifier$;",
];

const POSTGRES_END = `\n;\nCOMMIT;\n\\echo ${RESTORE_COMPLETE_MARKER}\n`;

async function* postgresScript(
  start: readonly string[],
  text: AsyncIterable<Buffer>,
): AsyncGenerator<Buffer> {
  yield Buffer.from(`${start.join("\n")}\n`);
  yield* text;
  yield Buffer.from(POSTGRES_END);
}

/** How long Postgres gets to say what became of a transaction, including time to come back up. */
const SETTLE_MS = 2 * 60_000;
const SETTLE_POLL_MS = 1000;

type TransactionStatus = "committed" | "aborted" | "in progress" | "unknown";

/**
 * Postgres takes the file as one transaction, so one that fails leaves nothing behind. A file can end
 * that transaction itself though, and go on after it. The server is therefore asked what became of it,
 * and only its own answer is taken as proof that nothing changed.
 */
export function postgresLoader(to: SqlTarget): SqlLoader {
  const { deps, service, ops, credentials, databaseName, ctx } = to;
  const session = `opsifier-import-${ctx.id}`;
  let output = new OutputEnds();
  let stoppedByItself = false;

  const transaction = (): string | null =>
    new RegExp(`${TRANSACTION_MARKER}(\\d+)`).exec(output.head)?.[1] ?? null;

  const ask = (statements: string): Promise<string[]> =>
    queryEngine(
      deps,
      service,
      postgresQuery(credentials, "postgres", statements),
      "Could not ask the server about the import",
      secretsOf(credentials),
    );

  const statusOf = async (id: string): Promise<TransactionStatus> =>
    ((await ask(`SELECT txid_status(${id});`))[0] ?? "unknown") as TransactionStatus;

  const run = async (
    text: AsyncIterable<Buffer>,
    emptyFirst: boolean,
    signal: AbortSignal | undefined,
  ): Promise<void> => {
    const start = emptyFirst ? [...POSTGRES_START, ...POSTGRES_EMPTY] : POSTGRES_START;
    const plan = ops.restore(credentials, databaseName, databaseName);
    output = new OutputEnds();
    try {
      await runScript(to, {
        plan: {
          ...plan,
          // Read as a file, so that the client says which line it stopped at.
          command: [...plan.command, "--file=-"],
          env: [
            ...(plan.env ?? []).map((entry) =>
              entry.startsWith("PGOPTIONS=") ? `${entry} -c default_transaction_read_only=on` : entry,
            ),
            `PGAPPNAME=${session}`,
          ],
        },
        script: postgresScript(start, text),
        output,
        rewriteError: (line) =>
          line.replace(/^psql:<stdin>:(\d+): /, (_prefix, number: string) => {
            const inFile = Number(number) - start.length;
            return inFile > 0 ? `Line ${inFile}: ` : "";
          }),
        emptied: emptyFirst,
        signal,
      });
    } catch (error) {
      stoppedByItself = error instanceof ClientStopped;
      throw error;
    }
  };

  /** Ends the import's connection, which may still be busy with the last statement it was given. */
  const endSession = () =>
    ask(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = '${session}';`);

  return {
    async load(file, emptyFirst) {
      if (emptyFirst) {
        ctx.log("The database is emptied and loaded in one transaction");
      }
      await run(withProgress(file, ctx), emptyFirst, ctx.signal);
      // Asked only to catch this: the client reports no error for a file that undoes itself.
      const id = transaction();
      if (id !== null && (await statusOf(id).catch(() => "unknown")) === "aborted") {
        throw new Error("The file undoes its own changes with a ROLLBACK, so nothing was imported.");
      }
    },
    async untouched() {
      const id = transaction();
      if (id === null && stoppedByItself) {
        // It comes out before the first line of the file is read, so nothing of the file has run.
        return true;
      }
      await endSession().catch(() => {});
      if (id === null) {
        // A client that was cut off may have got further than what was heard of it.
        return false;
      }
      const deadline = Date.now() + SETTLE_MS;
      for (;;) {
        const status = await statusOf(id).catch(() => "in progress" as const);
        if (status !== "in progress" || Date.now() >= deadline) {
          return status === "aborted";
        }
        await sleep(SETTLE_POLL_MS);
      }
    },
    async putBack(safetyFile) {
      ctx.log("Loading the safety backup");
      // Over an empty database: what the file added would otherwise stay among the old data.
      await run(sqlText({ path: safetyFile, gzipped: true }), true, undefined);
    },
  };
}
