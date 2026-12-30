import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import type {
  ActionEntry,
  ApiError,
  BackupEntry,
  BackupsDocument,
  ImportOptions,
  RestoreEntry,
  UploadSqlQuery,
} from "@opsifier/contract";
import { MAX_IMPORT_UPLOAD_BYTES } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storageProviders } from "../../core/db/schema";
import { call, signInMember, TEST_EMAIL, TEST_ORIGIN } from "../../testing/harness";
import { insertRestore, type NewRestoreRow } from "../backups/repo";
import { recoverInterruptedRestores } from "../backups/restore";
import { FAKE_TRANSACTION, type FakeEngine, type FakeEngineOptions, fakeEngine } from "../backups/testing";
import { apiErrorOf, type DatabaseTestContext, PROJECT, setupDatabaseTests } from "../databases/testing";
import { BUILT_IN_PROVIDER_ID } from "../storage-providers/service";

let suite: DatabaseTestContext;

const importPath = (service = "db") => `/projects/${PROJECT}/services/${service}/import`;

beforeEach(async () => {
  suite = await setupDatabaseTests();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await suite.close();
});

async function database(
  engine: "postgres" | "mysql" | "mariadb" | "redis" = "postgres",
  options: FakeEngineOptions = {},
): Promise<FakeEngine> {
  await suite.deployed({ engine, databaseName: engine === "redis" ? undefined : "app" });
  return fakeEngine(suite.context, { databases: ["app", "other"], ...options });
}

type SqlQuery = Partial<UploadSqlQuery>;

/** Sends a file the way a browser does: the bytes as the body, everything else in the address. */
function upload(
  data: string | Buffer,
  query: SqlQuery = {},
  options: { cookie?: string; length?: number } = {},
) {
  const search = new URLSearchParams({
    fileName: "dump.sql",
    databaseName: "app",
    confirm: "app",
    ...(query as Record<string, string>),
  });
  return call<ActionEntry>(suite.context.app, `/api/v1${importPath()}/sql/upload?${search}`, {
    method: "POST",
    rawBody: new Blob([typeof data === "string" ? data : new Uint8Array(data)]),
    cookie: options.cookie ?? suite.cookie,
    origin: TEST_ORIGIN,
    headers: {
      "content-type": "application/octet-stream",
      ...(options.length === undefined ? {} : { "content-length": String(options.length) }),
    },
  });
}

async function imported(data: string | Buffer, query: SqlQuery = {}) {
  const accepted = await upload(data, query);
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
  return suite.waitFor(accepted.body.id);
}

const history = async () => (await suite.api<BackupsDocument>(`${suite.service()}/backups`)).body;
const lastImport = async () => (await history()).restores[0] as RestoreEntry;

const tmpEntries = (): string[] => {
  const directory = join(suite.context.dataDir, "tmp");
  return existsSync(directory) ? readdirSync(directory) : [];
};
/** They go once the Action has ended, so not always before its end is known. */
const noFilesLeft = () => vi.waitFor(() => expect(tmpEntries()).toEqual([]));

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 1000 && !predicate(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  expect(predicate()).toBe(true);
}

const signInAs = (role: "viewer" | "operator"): Promise<string> =>
  signInMember(suite.context.app, suite.cookie, `${role}@example.com`, [{ project: PROJECT, role }]);

const sentTo = (engine: FakeEngine, index = 0): string =>
  engine.imports[index]?.stdin.toString("utf8") ?? "nothing was sent";

describe("what can be imported", () => {
  const options = async (service = "db") => (await suite.api<ImportOptions>(importPath(service))).body;

  it("is SQL for a database whose client reads it", async () => {
    await database("mariadb");
    expect(await options()).toEqual({
      sql: true,
      volumes: [],
      fromStorage: true,
      maxUploadBytes: MAX_IMPORT_UPLOAD_BYTES,
    });
  });

  it("is nothing for an engine that does not", async () => {
    await database("redis");
    expect(await options()).toMatchObject({ sql: false, volumes: [] });
    const answer = await upload("SELECT 1;");
    expect(answer.status).toBe(409);
    expect(apiErrorOf(answer).code).toBe("import_not_available");
  });

  it("is refused as SQL for a service that is no database", async () => {
    const created = await suite.api(`/projects/${PROJECT}/services`, "POST", { name: "db", type: "app" });
    expect(created.status).toBe(201);
    const answer = await upload("SELECT 1;");
    expect(answer.status).toBe(409);
    expect(apiErrorOf(answer).code).toBe("not_a_database");
  });
});

describe("a SQL file sent to Postgres", () => {
  const FILE = "CREATE TABLE items (id int);\nINSERT INTO items VALUES (1)";

  it("runs as one transaction, after a safety backup", async () => {
    const engine = await database();
    const action = await imported(FILE);

    expect(action.status, action.log).toBe("succeeded");
    expect(action.title).toBe("Import a file into app of shop/db");
    expect(engine.imports).toHaveLength(1);
    expect(sentTo(engine)).toBe(
      [
        "BEGIN READ WRITE;",
        "SET default_transaction_read_only = off;",
        "SELECT 'opsifier-transaction:' || txid_current();",
        FILE,
        ";",
        "COMMIT;",
        "\\echo opsifier-restore-complete",
        "",
      ].join("\n"),
    );
    const { command, env } = engine.imports[0]?.options ?? { command: [], env: [] };
    expect(command.slice(-3)).toEqual(["--dbname", "app", "--file=-"]);
    expect(env).toContainEqual(expect.stringMatching(/^PGOPTIONS=.* -c default_transaction_read_only=on$/));

    const { backups, restores } = await history();
    const safety = backups[0] as BackupEntry;
    expect(safety).toMatchObject({ origin: "safety", name: "Before import", status: "succeeded" });
    expect(safety.path).toMatch(/^safety\/shop\/db\//);
    expect(restores).toEqual([
      expect.objectContaining({
        imported: true,
        kind: "database",
        scope: "database",
        databaseName: "app",
        sourcePath: "dump.sql",
        storageProviderName: "",
        backupId: null,
        status: "succeeded",
        phase: "done",
        safetyBackupId: safety.id,
        unresolved: false,
        actorEmail: TEST_EMAIL,
        actionId: action.id,
      }),
    ]);
    await until(() => tmpEntries().length === 0);
  });

  it("is unpacked on the way when it is compressed, and loses a byte order mark", async () => {
    const engine = await database();
    const action = await imported(gzipSync(`\u{feff}${FILE}`), { fileName: "C:\\exports\\dump.sql.gz" });
    expect(action.status, action.log).toBe("succeeded");
    expect(sentTo(engine)).toContain(`txid_current();\n${FILE}\n;\nCOMMIT;`);
    expect((await lastImport()).sourcePath).toBe("dump.sql.gz");
  });

  it("empties the database in the same transaction when asked to", async () => {
    const engine = await database();
    const action = await imported(FILE, { emptyFirst: "true" });
    expect(action.status, action.log).toBe("succeeded");
    const script = sentTo(engine);
    expect(script.indexOf("DROP SCHEMA IF EXISTS")).toBeGreaterThan(script.indexOf("BEGIN READ WRITE;"));
    expect(script.indexOf("CREATE TABLE items")).toBeGreaterThan(script.indexOf("$opsifier$;"));
  });

  it("changes nothing when it fails, and says where and what to do", async () => {
    const engine = await database("postgres", {
      importExit: 3,
      // The panel's own three lines come first.
      importStderr: 'psql:<stdin>:4: ERROR:  relation "items" already exists\nLINE 1: CREATE TABLE items (\n',
    });
    const action = await imported(FILE);

    expect(action.status).toBe("failed");
    expect(action.error).toBe(
      'Line 1: ERROR:  relation "items" already exists. The database already holds this. Import the file again and choose to empty the database first.',
    );
    expect(action.log).toContain("changed nothing: the database is as it was before");
    // The safety copy was not loaded: the server said the transaction was undone.
    expect(engine.imports).toHaveLength(1);
    expect(engine.scripts.join("\n")).toContain(`txid_status(${FAKE_TRANSACTION})`);
    expect(await lastImport()).toMatchObject({
      status: "failed",
      unresolved: false,
      error: expect.stringContaining("Line 1: ERROR"),
    });
    await until(() => tmpEntries().length === 0);
  });

  it("puts the data back when the file had already kept some of its changes", async () => {
    const engine = await database("postgres", {
      dump: "-- the data as it was\n",
      transactionStatus: "committed",
      importExit: 3,
      importStderr: "psql:<stdin>:9: ERROR:  division by zero\n",
    });
    engine.beforeImport = (_options, index) => {
      if (index === 1) {
        engine.options.importExit = 0;
        engine.options.importStderr = "";
      }
    };
    const action = await imported(`COMMIT;\n${FILE}`);

    expect(action.status).toBe("failed");
    expect(action.error).toBe(
      "The import failed and the previous data was put back: Line 6: ERROR:  division by zero",
    );
    expect(engine.imports).toHaveLength(2);
    expect(sentTo(engine, 1)).toContain("DROP SCHEMA IF EXISTS");
    expect(sentTo(engine, 1)).toContain("$opsifier$;\n-- the data as it was\n\n;\nCOMMIT;");
    expect(await lastImport()).toMatchObject({ status: "failed", unresolved: false });
  });

  it("is reported when it undid its own changes", async () => {
    await database("postgres", { transactionStatus: "aborted" });
    const action = await imported(`${FILE};\nROLLBACK;`);
    expect(action.status).toBe("failed");
    expect(action.error).toBe("The file undoes its own changes with a ROLLBACK, so nothing was imported.");
  });

  it("blocks the service when the data could not be put back either", async () => {
    await database("postgres", {
      transactionStatus: "committed",
      importExit: 3,
      importStderr: "psql:<stdin>:9: ERROR:  no space left on device\n",
    });
    const action = await imported(FILE);
    expect(action.status).toBe("failed");
    expect(action.error).toContain("the previous data could not be put back automatically");
    expect(await lastImport()).toMatchObject({ status: "failed", unresolved: true });

    const next = await upload(FILE);
    expect(next.status).toBe(409);
    expect(apiErrorOf(next).code).toBe("restore_unresolved");
  });

  it("blocks nothing of a database made later under the same name", async () => {
    await database("postgres", { transactionStatus: "committed", importExit: 3 });
    await imported(FILE);
    expect(await lastImport()).toMatchObject({ status: "failed", unresolved: true });
    const removed = await suite.api<ActionEntry>(suite.service(), "DELETE", { confirm: "db" });
    expect((await suite.waitFor(removed.body.id)).status).toBe("succeeded");
    suite.context.advance(1000);

    await database("postgres");
    expect(await lastImport()).toBeUndefined();
    expect((await imported(FILE)).status).toBe("succeeded");
  });

  it("fails before anything is touched for a database that is not there", async () => {
    const engine = await database();
    const action = await imported(FILE, { databaseName: "nowhere", confirm: "nowhere" });
    expect(action.status).toBe("failed");
    expect(action.error).toBe("This server has no database named nowhere.");
    expect(engine.dumps).toHaveLength(0);
    expect(engine.imports).toHaveLength(0);
  });
});

describe("a SQL file sent to MySQL", () => {
  const FILE = "CREATE TABLE `items` (`id` int);\n";

  it("is followed by the proof that it was read to its end", async () => {
    const engine = await database("mysql");
    const action = await imported(FILE);
    expect(action.status, action.log).toBe("succeeded");
    expect(sentTo(engine)).toBe(`${FILE}\r\n;\r\nSELECT 'opsifier-restore-complete';\r\n`);
    expect(engine.imports[0]?.options.command).toContain("--database=app");
  });

  it("empties the database first when asked to", async () => {
    const engine = await database("mariadb", {
      objects: ["BASE TABLE:node", "VIEW:recent", "SEQUENCE:ids", "PROCEDURE:tidy"],
    });
    const action = await imported(FILE, { emptyFirst: "true" });
    expect(action.status, action.log).toBe("succeeded");
    const emptied = engine.scripts.find((script) => script.includes("DROP"));
    expect(emptied).toContain("SET FOREIGN_KEY_CHECKS = 0;");
    expect(emptied).toContain("DROP TABLE IF EXISTS `node`, `ids`;");
    expect(emptied).toContain("DROP VIEW IF EXISTS `recent`;");
    expect(emptied).toContain("DROP PROCEDURE IF EXISTS `tidy`;");
  });

  it("is undone when it fails, with what it had created", async () => {
    const engine = await database("mysql", {
      dump: "-- the data as it was\n",
      objects: ["BASE TABLE:node"],
      importExit: 1,
      importStderr: "ERROR 1062 (23000) at line 2: Duplicate entry '1' for key 'node.PRIMARY'\n",
    });
    engine.beforeImport = (_options, index) => {
      if (index === 0) {
        engine.options.objects = ["BASE TABLE:node", "BASE TABLE:items"];
      } else {
        engine.options.importExit = 0;
        engine.options.importStderr = "";
      }
    };
    const action = await imported(FILE);

    expect(action.status).toBe("failed");
    expect(action.error).toContain("the previous data was put back: ERROR 1062 (23000) at line 2");
    expect(action.error).toContain("choose to empty the database first");
    const removed = engine.scripts.find((script) => script.includes("DROP"));
    expect(removed).toContain("DROP TABLE IF EXISTS `items`;");
    expect(removed).not.toContain("`node`");
    expect(sentTo(engine, 1)).toContain("-- the data as it was");
    expect(await lastImport()).toMatchObject({ status: "failed", unresolved: false });
  });

  it("does not suggest emptying a database that was emptied", async () => {
    const engine = await database("mysql", {
      importExit: 1,
      importStderr: "ERROR 1062 (23000) at line 2: Duplicate entry '1' for key 'node.PRIMARY'\n",
    });
    engine.beforeImport = (_options, index) => {
      if (index === 1) {
        engine.options.importExit = 0;
      }
    };
    const action = await imported(FILE, { emptyFirst: "true" });
    expect(action.error).toMatch(/Duplicate entry '1' for key 'node\.PRIMARY'$/);
  });

  it.each([
    ["USE `other`;", "other", 2],
    ["use mysql ;", "mysql", 2],
    ["CREATE DATABASE /*!32312 IF NOT EXISTS*/ `fresh` /*!40100 */;\nUSE `fresh`;", "fresh", 3],
    ["create database if not exists fresh;\r\nuse fresh;\r", "fresh", 3],
  ])("is refused before anything is touched when it goes elsewhere: %s", async (line, name, at) => {
    const engine = await database("mysql");
    const action = await imported(`SET NAMES utf8mb4;\n${line}\n${FILE}`);
    expect(action.status).toBe("failed");
    expect(action.error).toContain(`Line ${at} of this file switches to the database ${name},`);
    expect(engine.dumps).toHaveLength(0);
    expect(engine.imports).toHaveLength(0);
    expect(await lastImport()).toMatchObject({ status: "failed", phase: "verifying", unresolved: false });
  });

  it("may name its own database, and hold text that only looks like a change of database", async () => {
    const engine = await database("mysql");
    const file = `CREATE DATABASE IF NOT EXISTS \`app\`;\nUSE \`app\`;\nINSERT INTO posts VALUES ('#!/usr/bin/perl\nuse strict;\nuse warnings;');\n`;
    const action = await imported(file);
    expect(action.status, action.log).toBe("succeeded");
    expect(sentTo(engine)).toContain("use strict;");
  });

  it("is undone when it is cancelled", async () => {
    const engine = await database("mysql", { dump: "-- the data as it was\n" });
    const accepted = await upload(FILE);
    engine.beforeImport = (_options, index) => {
      if (index === 0) {
        suite.context.deps.actions.cancel(accepted.body.id);
        engine.options.noMarker = true;
      } else {
        engine.options.noMarker = false;
      }
    };
    const action = await suite.waitFor(accepted.body.id);
    expect(action.status).toBe("cancelled");
    expect(action.log).toContain("The previous data was put back. Nothing was lost.");
    expect(sentTo(engine, 1)).toContain("-- the data as it was");
    expect(await lastImport()).toMatchObject({ status: "cancelled", error: null, unresolved: false });
  });
});

describe("a dump that was cut short", () => {
  it.each([
    ["postgres", "--\n-- PostgreSQL database dump\n--\n", "-- PostgreSQL database dump complete"],
    [
      "mysql",
      "-- MySQL dump 10.13  Distrib 8.4.7, for Linux (aarch64)\n--\n",
      "-- Dump completed on 2026-12-15 10:00:00",
    ],
    ["mariadb", "/*M!999999\\- enable the sandbox mode */ \n-- MariaDB dump 10.19\n", "-- Dump completed"],
  ] as const)("is refused on %s, and accepted whole", async (kind, head, end) => {
    const engine = await database(kind);
    const cut = await imported(`${head}CREATE TABLE items (id int);\n`);
    expect(cut.status).toBe("failed");
    expect(cut.error).toContain("This file was cut short");
    expect(engine.dumps).toHaveLength(0);

    const whole = await imported(`${head}CREATE TABLE items (id int);\n\n${end}\n`);
    expect(whole.status, whole.log).toBe("succeeded");
  });

  it("is refused when it is compressed and its end is missing", async () => {
    const engine = await database();
    const packed = gzipSync(Buffer.from("INSERT INTO items VALUES (1);\n".repeat(20_000)));
    const action = await imported(packed.subarray(0, packed.length - 40), { fileName: "dump.sql.gz" });
    expect(action.status).toBe("failed");
    expect(action.error).toContain("cannot be unpacked to its end");
    expect(engine.dumps).toHaveLength(0);
  });
});

describe("a file that no database could run", () => {
  const tarWith = (name: string): Buffer => {
    const block = Buffer.alloc(1024);
    block.write(name, 0, "utf8");
    block.write("ustar", 257, "latin1");
    return block;
  };

  it.each<[string, string | Buffer, string]>([
    ["nothing", "", "upload_empty"],
    ["nothing, compressed", gzipSync(""), "upload_empty"],
    ["nothing but blank lines", "\u{feff}\r\n  \n\t\n", "upload_empty"],
    ["nothing but blank lines, compressed", gzipSync("\n".repeat(200)), "upload_empty"],
    ["pg_dump's own format", "PGDMP\x01\x0e", "sql_file_custom_dump"],
    ["pg_dump's tar", tarWith("toc.dat"), "sql_file_custom_dump"],
    ["a zip", "PK\x03\x04dump.sql", "sql_file_archive"],
    ["a tar", tarWith("dump.sql"), "sql_file_archive"],
    ["a tar, compressed", gzipSync(tarWith("dump.sql")), "sql_file_archive"],
    ["bzip2", "BZh91AY&SY", "sql_file_compression"],
    ["UTF-16", Buffer.from("\u{feff}SELECT 1;", "utf16le"), "sql_file_utf16"],
    ["a program", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0]), "sql_file_binary"],
    [
      "something that only starts like gzip",
      Buffer.from([0x1f, 0x8b, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
      "sql_file_damaged",
    ],
    ["a whole server", "--\n-- PostgreSQL database cluster dump\n--\n", "sql_file_whole_server"],
  ])("is refused at once: %s", async (_what, data, code) => {
    await database();
    const answer = await upload(data);
    expect(answer.status).toBe(400);
    expect(apiErrorOf(answer).code).toBe(code);
    expect((await history()).restores).toEqual([]);
    await noFilesLeft();
  });

  const FROM_POSTGRES = "--\n-- PostgreSQL database dump\n--\n\n-- PostgreSQL database dump complete\n";
  const FROM_MYSQL = "-- MySQL dump 10.13\n-- Dump completed on 2026-12-15\n";
  const FROM_MARIADB =
    "/*M!999999\\- enable the sandbox mode */ \n-- MariaDB dump 10.19\n-- Dump completed\n";

  it.each([
    ["postgres", FROM_MYSQL, "sql_file_from_mysql"],
    ["postgres", FROM_MARIADB, "sql_file_from_mysql"],
    ["mysql", FROM_POSTGRES, "sql_file_from_postgres"],
    ["mariadb", FROM_POSTGRES, "sql_file_from_postgres"],
  ] as const)(
    "is refused at once on %s when it comes from another kind of database",
    async (engine, data, code) => {
      await database(engine);
      const answer = await upload(gzipSync(data));
      expect(answer.status).toBe(400);
      expect(apiErrorOf(answer).code).toBe(code);
      await noFilesLeft();
    },
  );

  it.each([
    ["mysql", FROM_MARIADB],
    ["mariadb", FROM_MYSQL],
  ] as const)("isn't what %s is given by its sister engine", async (engine, data) => {
    await database(engine);
    expect((await imported(data)).status).toBe("succeeded");
  });
});

describe("an import of SQL", () => {
  it("is refused when it is larger than the panel accepts, before it is read", async () => {
    await database();
    const answer = await upload("SELECT 1;", {}, { length: MAX_IMPORT_UPLOAD_BYTES + 1 });
    expect(answer.status).toBe(413);
    expect(apiErrorOf(answer).code).toBe("upload_too_large");
  });

  it("needs the name of the database typed", async () => {
    await database();
    const answer = await upload("SELECT 1;", { confirm: "ap" });
    expect(answer.status).toBe(409);
    expect(apiErrorOf(answer)).toMatchObject({
      code: "confirmation_mismatch",
      fields: { confirm: "This does not match" },
    });
  });

  it("waits for the service to be running and free", async () => {
    const engine = await database();
    engine.holdDumps = true;
    const first = await upload("SELECT 1;");
    expect(first.status).toBe(202);
    await until(() => engine.held() === 1);
    const second = await upload("SELECT 1;");
    expect(second.status).toBe(409);
    expect(apiErrorOf(second).code).toBe("service_busy");
    engine.holdDumps = false;
    engine.release();
    expect((await suite.waitFor(first.body.id)).status).toBe("succeeded");

    await suite.run(`${suite.service()}/stop`);
    const stopped = await upload("SELECT 1;");
    expect(stopped.status).toBe(409);
    expect(apiErrorOf(stopped).message).toBe("Start this database before importing into it.");
  });

  it("is open to an operator of the project, and to nobody below", async () => {
    await database();
    const operator = await signInAs("operator");
    const viewer = await signInAs("viewer");
    const accepted = await upload("SELECT 1;", {}, { cookie: operator });
    expect(accepted.status).toBe(202);
    expect((await suite.waitFor(accepted.body.id)).status).toBe("succeeded");
    expect((await upload("SELECT 1;", {}, { cookie: viewer })).status).toBe(403);
  });
});

describe("a SQL file at a storage provider", () => {
  const request = (change: Record<string, unknown> = {}) => ({
    storageProviderId: BUILT_IN_PROVIDER_ID,
    path: "exports/site.sql.gz",
    databaseName: "app",
    confirm: "app",
    ...change,
  });

  const store = (path: string, data: string | Buffer) => {
    const file = join(suite.context.dataDir, "backups", path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  };

  it("is fetched and imported", async () => {
    const engine = await database("mariadb");
    store("exports/site.sql.gz", gzipSync("CREATE TABLE node (nid int);\n"));
    const action = await suite.run(`${importPath()}/sql`, "POST", request());
    expect(action.status, action.log).toBe("succeeded");
    expect(sentTo(engine)).toContain("CREATE TABLE node (nid int);\n");
    const entry = await lastImport();
    expect(entry).toMatchObject({ imported: true, sourcePath: "exports/site.sql.gz" });
    expect(entry.storageProviderName).not.toBe("");
    await until(() => tmpEntries().length === 0);
  });

  it("is said to be missing when it is not there", async () => {
    await database();
    const action = await suite.run(`${importPath()}/sql`, "POST", request());
    expect(action.status).toBe("failed");
    expect(action.error).toMatch(/^There is no file exports\/site\.sql\.gz on /);
  });

  it("is checked once it is here, as a file from a browser is when it arrives", async () => {
    const engine = await database();
    store("exports/site.sql.gz", "PK\x03\x04");
    const action = await suite.run(`${importPath()}/sql`, "POST", request());
    expect(action.status).toBe("failed");
    expect(action.error).toContain("This is an archive.");
    expect(engine.dumps).toHaveLength(0);
  });

  it("cannot be named by someone who does not see every project", async () => {
    await database();
    const operator = await signInAs("operator");
    const answer = await call(suite.context.app, `/api/v1${importPath()}/sql`, {
      method: "POST",
      body: request(),
      cookie: operator,
      origin: TEST_ORIGIN,
    });
    expect(answer.status).toBe(403);
    expect((answer.body as ApiError).error.code).toBe("admin_required");
    const options = await call<ImportOptions>(suite.context.app, `/api/v1${importPath()}`, {
      cookie: operator,
    });
    expect(options.body.fromStorage).toBe(false);
  });

  it("needs a provider that exists and is connected", async () => {
    await database();
    const unknown = await suite.api(`${importPath()}/sql`, "POST", request({ storageProviderId: "nowhere" }));
    expect(unknown.status).toBe(400);
    expect(apiErrorOf(unknown).fields).toEqual({ storageProviderId: "This destination does not exist" });

    suite.context.deps.db
      .update(storageProviders)
      .set({ connected: false })
      .where(eq(storageProviders.id, BUILT_IN_PROVIDER_ID))
      .run();
    const away = await suite.api(`${importPath()}/sql`, "POST", request());
    expect(away.status).toBe(400);
    expect(apiErrorOf(away).code).toBe("provider_not_connected");
  });
});

describe("an import the panel was restarted in the middle of", () => {
  const recover = async (change: Partial<NewRestoreRow>) => {
    const row = insertRestore(suite.context.deps.db, {
      id: "interrupted",
      projectName: PROJECT,
      serviceName: "db",
      kind: "database",
      scope: "database",
      imported: true,
      storageProviderName: "",
      sourcePath: "dump.sql",
      databaseName: "app",
      status: "running",
      phase: "verifying",
      createdAt: new Date(suite.context.deps.now()),
      ...change,
    });
    await recoverInterruptedRestores(suite.context.deps, [row]);
    return lastImport();
  };

  beforeEach(async () => {
    await database("mysql");
  });

  it("is recorded as failed when it had not started to write", async () => {
    expect(await recover({ phase: "safety" })).toMatchObject({
      status: "failed",
      unresolved: false,
      error: "The panel restarted during this import. Nothing had been changed yet.",
    });
  });

  it("keeps everything else off a database it was writing to", async () => {
    const entry = await recover({ phase: "importing", safetyBackupId: "safety-1" });
    expect(entry).toMatchObject({ status: "failed", unresolved: true });
    expect(entry.error).toContain("either the old or the imported data");
    expect(entry.error).toContain("safety backup");
    expect(apiErrorOf(await upload("SELECT 1;")).code).toBe("restore_unresolved");
  });

  it("leaves the service usable when it was adding files to a volume", async () => {
    const files = { kind: "volume", scope: "volume", databaseName: null, volumeName: "data" } as const;
    const entry = await recover({ ...files, phase: "importing", safetyBackupId: "safety-1" });
    expect(entry).toMatchObject({ status: "failed", unresolved: false });
    expect(entry.error).toContain("Some of its files may already be in the volume.");
    expect(entry.error).toContain("The safety backup holds what was there before.");
  });
});
