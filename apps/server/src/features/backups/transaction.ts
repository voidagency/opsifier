import { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { AppDeps } from "../../core/context";
import { type EngineCredentials, postgresQuery } from "./engines";
import { queryEngine, secretsOf } from "./run";

/*
 * Postgres takes a file as one transaction, which stands or falls whole. A panel that lost sight of the client
 * can't tell which it was. The server can, so it is asked, and only its own answer is taken as proof.
 */

const TRANSACTION_MARKER = "opsifier-transaction:";

/** Runs first in the transaction: the client then prints its number, before anything of the file. */
export const SAY_TRANSACTION = `SELECT '${TRANSACTION_MARKER}' || txid_current();`;

const KEPT_OUTPUT_CHARS = 4096;

/** The two ends of what a client prints: the panel's own lines are there, and the file's in between. */
export class OutputEnds extends Writable {
  head = "";
  tail = "";

  /** The number of the transaction, once the client has said it. */
  get transaction(): string | null {
    return new RegExp(`${TRANSACTION_MARKER}(\\d+)`).exec(this.head)?.[1] ?? null;
  }

  override _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    const text = chunk.toString("utf8");
    if (this.head.length < KEPT_OUTPUT_CHARS) {
      this.head = (this.head + text).slice(0, KEPT_OUTPUT_CHARS);
    }
    this.tail = (this.tail + text).slice(-KEPT_OUTPUT_CHARS);
    callback();
  }
}

/** How long Postgres gets to say what became of a transaction, including time to come back up. */
const SETTLE_MS = 2 * 60_000;
const SETTLE_POLL_MS = 1000;

export type TransactionStatus = "committed" | "aborted" | "in progress" | "unknown";

/** Runs statements of the panel's own next to an import, and answers with a line per row. */
export type AskServer = (statements: string) => Promise<string[]>;

export const askAboutImport =
  (deps: Pick<AppDeps, "docker">, service: string, credentials: EngineCredentials): AskServer =>
  (statements) =>
    queryEngine(
      deps,
      service,
      postgresQuery(credentials, "postgres", statements),
      "Could not ask the server about the import",
      secretsOf(credentials),
    );

export const statusOf = async (ask: AskServer, id: string): Promise<TransactionStatus> =>
  ((await ask(`SELECT txid_status(${id});`))[0] ?? "unknown") as TransactionStatus;

/**
 * Ends the import's connection, which may still be busy with the last statement it was given, then waits for
 * the server to say what became of its transaction. Null for one whose number was never heard.
 */
export async function settledStatus(
  ask: AskServer,
  session: string,
  id: string | null,
): Promise<TransactionStatus> {
  await ask(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = '${session}';`,
  ).catch(() => {});
  if (id === null) {
    // A client that was cut off may have got further than what was heard of it.
    return "unknown";
  }
  const deadline = Date.now() + SETTLE_MS;
  for (;;) {
    const status = await statusOf(ask, id).catch(() => "in progress" as const);
    if (status !== "in progress" || Date.now() >= deadline) {
      return status;
    }
    await sleep(SETTLE_POLL_MS);
  }
}
