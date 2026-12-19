import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findMigrationsFolder, openDatabase } from "./index";

interface Journal {
  entries: Array<{ tag: string }>;
}

let scratch: string;

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** The checked-in migrations as a panel had them before the one named. */
function migrationsBefore(tag: string): string {
  const folder = join(scratch, "drizzle");
  cpSync(findMigrationsFolder(), folder, { recursive: true });
  const journalFile = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalFile, "utf8")) as Journal;
  const index = journal.entries.findIndex((entry) => entry.tag === tag);
  expect(index).toBeGreaterThan(0);
  writeFileSync(journalFile, JSON.stringify({ ...journal, entries: journal.entries.slice(0, index) }));
  return folder;
}

describe("upgrading the database", () => {
  it("archives the last successful branch inventory and skips unaudited sources", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0038_revision_inventory"));
    const sha = "a".repeat(40);
    const packages = JSON.stringify([
      { name: "drupal/core", version: "10.6.23", kind: "direct", directory: ".", manager: "composer" },
    ]);
    before.db.$client
      .prepare("INSERT INTO projects (name, created_at, updated_at) VALUES ('shop',0,0)")
      .run();
    before.db.$client
      .prepare(
        "INSERT INTO tracked_sources (id, project_name, identity, spec, inventory, findings, commit_sha, checked_at, error) VALUES ('s1','shop','main','{}',?,'[]',?,123,'last read failed'),('s2','shop','dev','{}','[]','[]',NULL,NULL,NULL)",
      )
      .run(packages, sha);
    before.close();
    const after = openDatabase(file);
    const rows = after.db.$client.prepare("SELECT * FROM branch_inventories").all();
    after.close();
    expect(rows).toEqual([{ source_id: "s1", commit_sha: sha, checked_at: 123, inventory: packages }]);
  });

  it("signs everyone out when sessions gain their second secret", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");

    const before = openDatabase(file, migrationsBefore("0025_session_binding"));
    before.db.$client
      .prepare(
        "INSERT INTO users (id, email, name, password_hash, role, created_at, updated_at) VALUES ('u1', 'ada@example.com', 'Ada', 'x', 'admin', 0, 0)",
      )
      .run();
    before.db.$client
      .prepare(
        "INSERT INTO sessions (id, token_hash, user_id, persistent, created_at, expires_at) VALUES ('s1', 'h', 'u1', 0, 0, 1)",
      )
      .run();
    before.close();

    const after = openDatabase(file);
    const left = after.db.$client.prepare("SELECT count(*) AS n FROM sessions").get() as { n: number };
    const users = after.db.$client.prepare("SELECT count(*) AS n FROM users").get() as { n: number };
    after.close();

    expect(left.n).toBe(0);
    expect(users.n).toBe(1);
  });

  it("tells the command line's sessions from a browser's when sessions gain a kind", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");

    const before = openDatabase(file, migrationsBefore("0030_sessions_kind"));
    const run = (sql: string) => before.db.$client.prepare(sql).run();
    run(
      "INSERT INTO users (id, email, name, password_hash, role, created_at, updated_at) VALUES ('u1', 'ada@example.com', 'Ada', 'x', 'admin', 0, 0)",
    );
    run(
      "INSERT INTO sessions (id, token_hash, user_id, persistent, user_agent, created_at, expires_at) VALUES ('s1', 'h1', 'u1', 0, 'opsifier command line on build-box', 0, 4102444800000)",
    );
    run(
      "INSERT INTO sessions (id, token_hash, user_id, persistent, user_agent, created_at, expires_at) VALUES ('s2', 'h2', 'u1', 1, 'Mozilla/5.0', 0, 4102444800000)",
    );
    before.close();

    const after = openDatabase(file);
    const rows = after.db.$client
      .prepare("SELECT id, kind, client, last_used_at AS lastUsedAt FROM sessions ORDER BY id")
      .all();
    after.close();

    expect(rows).toEqual([
      { id: "s1", kind: "command-line", client: "build-box", lastUsedAt: null },
      { id: "s2", kind: "browser", client: null, lastUsedAt: null },
    ]);
  });
});
