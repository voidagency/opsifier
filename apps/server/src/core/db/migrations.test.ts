import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findMigrationsFolder, openDatabase } from "./index";

interface Journal {
  entries: Array<{ idx: number; tag: string; when: number }>;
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

  it("adds profiles after the released inventory migration without dropping archived commits", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0039_project_profiles"));
    const sha = "b".repeat(40);
    before.db.$client.exec(`
      INSERT INTO projects (name, created_at, updated_at) VALUES ('shop',0,0);
      INSERT INTO tracked_sources (id, project_name, identity, spec, inventory, findings)
      VALUES ('s1','shop','main','{}','[]','[]');
    `);
    before.db.$client
      .prepare(
        "INSERT INTO branch_inventories (source_id, commit_sha, checked_at, inventory) VALUES ('s1',?,12,'[]')",
      )
      .run(sha);
    before.close();

    const after = openDatabase(file);
    const sql = after.db.$client;
    try {
      expect(sql.prepare("SELECT commit_sha FROM branch_inventories").all()).toEqual([{ commit_sha: sha }]);
      sql.exec(`
        INSERT INTO project_profiles (project_name, profile, updated_at) VALUES ('shop','{}',20);
        INSERT INTO project_manifests (source_id,validated) VALUES ('s1','{}');
        DELETE FROM tracked_sources WHERE id='s1';
      `);
      expect(sql.prepare("SELECT * FROM project_manifests").all()).toEqual([]);
      expect(sql.prepare("SELECT project_name FROM project_profiles").all()).toEqual([
        { project_name: "shop" },
      ]);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("adds durable executions without replacing profiles or revision inventories", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0040_scenario_runs"));
    before.db.$client.exec(`
      INSERT INTO projects (name, created_at, updated_at) VALUES ('shop',0,0);
      INSERT INTO tracked_sources (id, project_name, identity, spec, inventory, findings)
      VALUES ('s1','shop','main','{}','[]','[]');
      INSERT INTO branch_inventories (source_id, commit_sha, checked_at, inventory) VALUES ('s1','abc',12,'[]');
      INSERT INTO project_profiles (project_name, profile, updated_at) VALUES ('shop','{}',20);
      INSERT INTO project_manifests (source_id,validated) VALUES ('s1','{}');
    `);
    before.close();
    const after = openDatabase(file);
    const sql = after.db.$client;
    try {
      expect(
        sql
          .prepare(
            "SELECT p.project_name, p.updated_at, m.source_id, b.commit_sha FROM project_profiles p JOIN tracked_sources t ON p.project_name=t.project_name JOIN project_manifests m ON t.id=m.source_id JOIN branch_inventories b ON b.source_id=m.source_id",
          )
          .all(),
      ).toEqual([{ project_name: "shop", updated_at: 20, source_id: "s1", commit_sha: "abc" }]);
      sql.exec(
        "INSERT INTO scenario_runs (id,project_name,request_key,created_at,data) VALUES ('e1','shop','once',25,'{}')",
      );
      expect(() =>
        sql.exec(
          "INSERT INTO scenario_runs (id,project_name,request_key,created_at,data) VALUES ('e2','shop','once',26,'{}')",
        ),
      ).toThrow(/UNIQUE/);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("keeps pending executions while introducing revocable grants and a single pull per advisory", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0041_publication"));
    before.db.$client.exec(`
      INSERT INTO projects (name, created_at, updated_at) VALUES ('shop',0,0);
      INSERT INTO tracked_sources (id, project_name, identity, spec, inventory, findings)
      VALUES ('s1','shop','main','{}','[]','[]');
      INSERT INTO scenario_runs (id,project_name,request_key,created_at,data)
      VALUES ('e1','shop','once',25,'{"state":"waiting"}');
    `);
    before.close();
    const after = openDatabase(file);
    const sql = after.db.$client;
    try {
      sql.exec(`
        INSERT INTO publication_grants (source_id,spec,sealed,nonce) VALUES ('s1','{}','fixture','n1');
        INSERT INTO publication_pulls (project_name,advisory,record) VALUES ('shop','issue1','{}');
        DELETE FROM tracked_sources WHERE id='s1';
      `);
      expect(sql.prepare("SELECT source_id FROM publication_grants").all()).toEqual([]);
      expect(() =>
        sql.exec(
          "INSERT INTO publication_pulls (project_name,advisory,record) VALUES ('shop','issue1','{}')",
        ),
      ).toThrow(/UNIQUE/);
      expect(sql.prepare("SELECT id,data,finished_at FROM scenario_runs").all()).toEqual([
        { id: "e1", data: '{"state":"waiting"}', finished_at: null },
      ]);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("adds site checks without changing grants and removes reports with their project", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0042_site_checks"));
    before.db.$client.exec(`
      INSERT INTO projects (name, created_at, updated_at) VALUES ('shop',0,0);
      INSERT INTO tracked_sources (id,project_name,identity,spec,inventory,findings)
      VALUES ('s1','shop','main','{}','[]','[]');
      INSERT INTO publication_grants (source_id,spec,sealed,nonce) VALUES ('s1','{}','fixture','n1');
      INSERT INTO publication_pulls (project_name,advisory,record) VALUES ('shop','issue1','{}');
    `);
    before.close();
    const after = openDatabase(file);
    const sql = after.db.$client;
    try {
      sql.exec(
        "INSERT INTO site_checks (id,project_name,identity,baseline,created_at,report) VALUES ('c1','shop','case1',1,10,'{}')",
      );
      expect(sql.prepare("SELECT source_id,nonce FROM publication_grants").all()).toEqual([
        { source_id: "s1", nonce: "n1" },
      ]);
      expect(sql.prepare("SELECT advisory FROM publication_pulls").all()).toEqual([{ advisory: "issue1" }]);
      sql.exec("DELETE FROM projects WHERE name='shop'");
      expect(sql.prepare("SELECT id FROM site_checks").all()).toEqual([]);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("archives the last box report at its original time and restores it with a panel snapshot", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const snapshot = join(scratch, "snapshot.db");
    const before = openDatabase(file, migrationsBefore("0043_event_outbox"));
    const checkedAt = "2026-01-02T03:04:05.237Z";
    const report = JSON.stringify({
      actionId: "-existing",
      checkedAt,
      projects: [],
      projectsOmitted: 0,
      simulated: false,
    });
    const db = before.db.$client;
    try {
      db.exec("INSERT INTO projects (name,created_at,updated_at) VALUES ('shop',0,0)");
      for (const [name, value] of [
        ["box", report],
        ["empty", null],
        ["unreadable", "{"],
        ["unknown", "{}"],
      ]) {
        db.prepare(
          "INSERT INTO services (project_name,name,type,spec,created_at,updated_at) VALUES ('shop',?,'app','{}',0,0)",
        ).run(name);
        db.prepare(
          "INSERT INTO box_dependency_reports (project_name,service_name,report) VALUES ('shop',?,?)",
        ).run(name, value);
      }
    } finally {
      before.close();
    }
    const after = openDatabase(file);
    try {
      after.db.$client.exec("UPDATE box_dependency_reports SET report = NULL WHERE service_name = 'box'");
      after.db.$client.prepare("VACUUM INTO ?").run(snapshot);
    } finally {
      after.close();
    }
    const restored = openDatabase(snapshot);
    try {
      const sql = restored.db.$client;
      expect(sql.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(sql.pragma("foreign_key_check")).toEqual([]);
      expect(sql.prepare("SELECT * FROM dependency_evidence").all()).toEqual([
        {
          id: "-existing",
          project_name: "shop",
          service_name: "box",
          created_at: Date.parse(checkedAt),
          report,
        },
      ]);
    } finally {
      restored.close();
    }
  });

  it("preserves baselines and inventories when adding project-owned webhook deliveries", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0043_event_outbox"));
    before.db.$client.exec(`
      INSERT INTO projects (name,created_at,updated_at) VALUES ('shop',0,0);
      INSERT INTO tracked_sources (id,project_name,identity,spec,inventory,findings)
        VALUES ('s1','shop','main','{}','[]','[]');
      INSERT INTO branch_inventories (source_id,commit_sha,checked_at,inventory) VALUES ('s1','abc',12,'[]');
      INSERT INTO site_checks (id,project_name,identity,baseline,created_at,report)
        VALUES ('c1','shop','case1',1,10,'{}');
    `);
    before.close();
    const after = openDatabase(file);
    const sql = after.db.$client;
    try {
      expect(sql.prepare("SELECT id,baseline FROM site_checks").all()).toEqual([{ id: "c1", baseline: 1 }]);
      expect(sql.prepare("SELECT commit_sha FROM branch_inventories").all()).toEqual([{ commit_sha: "abc" }]);
      sql.exec(`
        INSERT INTO event_subscriptions (id,project_name,spec,sealed) VALUES ('sub','shop','{}','fixture');
        INSERT INTO event_outbox (id,subscription_id,event_id,event,created_at) VALUES ('q','sub','evt','{}',15);
        INSERT INTO dependency_evidence (id,project_name,service_name,report,created_at)
          VALUES ('r','shop','web','{}',15);
        DELETE FROM projects WHERE name='shop';
      `);
      expect(sql.prepare("SELECT id FROM event_outbox").all()).toEqual([]);
      expect(sql.prepare("SELECT id FROM event_subscriptions").all()).toEqual([]);
      expect(sql.prepare("SELECT id FROM dependency_evidence").all()).toEqual([]);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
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

  it("keeps the activity as this server's own when a panel can have nodes", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0045_nodes"));
    before.db.$client.exec(`
      INSERT INTO projects (name,created_at,updated_at) VALUES ('shop',10,10);
      INSERT INTO actions (id,type,title,status,project_name,service_name,has_log,created_at)
        VALUES ('a1','service.deploy','Deploy web','succeeded','shop','web',1,10),
               ('a2','service.deploy','Deploy web','running','shop','web',1,11);
    `);
    before.close();

    const after = openDatabase(file);
    try {
      const sql = after.db.$client;
      expect(sql.prepare("SELECT id, node, status FROM actions ORDER BY seq").all()).toEqual([
        { id: "a1", node: null, status: "succeeded" },
        { id: "a2", node: null, status: "running" },
      ]);
      expect(sql.prepare("SELECT count(*) AS n FROM nodes").get()).toEqual({ n: 0 });
      // What a node holds goes with it, and with nothing else.
      sql.exec(`
        INSERT INTO nodes (id,name,candidates,host_keys,created_at,updated_at) VALUES ('n1','front','[]','[]',12,12);
        INSERT INTO node_services (project_name,name,node_id,updated_at) VALUES ('shop','front','n1',12);
        DELETE FROM nodes WHERE id='n1';
      `);
      expect(sql.prepare("SELECT count(*) AS n FROM node_services").get()).toEqual({ n: 0 });
      expect(sql.prepare("SELECT count(*) AS n FROM projects").get()).toEqual({ n: 1 });
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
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

  it("keeps channels and what they still have to be told, and is ready to gather messages", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0049_one_message"));
    const events = JSON.stringify({
      deploy: false,
      diskUsage: { enabled: true, minPercent: 70, cron: "0 2 * * *" },
    });
    before.db.$client
      .prepare(
        "INSERT INTO notification_channels (id, name, type, config, events, created_at, updated_at) VALUES ('c1','ops','slack','{\"type\":\"slack\"}',?,1,2)",
      )
      .run(events);
    before.db.$client.exec(`
      INSERT INTO notification_deliveries
        (id, event_id, channel_id, channel_name, event, title, body, status, attempts, created_at, updated_at)
      VALUES ('d1','e1','c1','ops','backup','Backup failed','No room.','pending',3,10,11),
             ('d2','e2','c1','ops','backup','Backup done','','sent',1,20,21);
    `);
    before.close();

    const after = openDatabase(file);
    const sql = after.db.$client;
    try {
      expect(sql.prepare("SELECT id, events, disk_told FROM notification_channels").all()).toEqual([
        { id: "c1", events, disk_told: null },
      ]);
      expect(sql.prepare("SELECT id, status, attempts, due_at FROM notification_deliveries").all()).toEqual([
        { id: "d1", status: "pending", attempts: 3, due_at: null },
        { id: "d2", status: "sent", attempts: 1, due_at: null },
      ]);
      sql.exec("INSERT INTO security_news (kind, project_name, created_at) VALUES ('missed','shop',30)");
      expect(sql.prepare("SELECT * FROM security_news").all()).toEqual([
        {
          id: 1,
          kind: "missed",
          project_name: "shop",
          place: null,
          findings: "[]",
          reason: null,
          window_day: null,
          created_at: 30,
        },
      ]);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("leaves every project apart from the private network until somebody turns it on", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0050_private_network"));
    before.db.$client.exec(`
      INSERT INTO projects (name,created_at,updated_at) VALUES ('shop',10,10);
      INSERT INTO nodes (id,name,address,candidates,host_keys,created_at,updated_at)
        VALUES ('n1','front','203.0.113.7','[]','[]',12,12);
      INSERT INTO node_services (project_name,name,node_id,service_id,updated_at)
        VALUES ('shop','front','n1','s1',12);
    `);
    before.close();

    const after = openDatabase(file);
    try {
      const sql = after.db.$client;
      expect(sql.prepare("SELECT name, private_network AS on_it FROM projects").all()).toEqual([
        { name: "shop", on_it: 0 },
      ]);
      expect(sql.prepare("SELECT address, network_key, network_port FROM nodes").all()).toEqual([
        { address: "203.0.113.7", network_key: null, network_port: null },
      ]);
      expect(sql.prepare("SELECT service_id, endpoint FROM node_services").all()).toEqual([
        { service_id: "s1", endpoint: null },
      ]);
      // An address that was somebody's is never given to anybody else.
      sql.exec(`
        INSERT INTO private_addresses (owner) VALUES ('s1'), ('s2');
        DELETE FROM private_addresses WHERE owner='s2';
        INSERT INTO private_addresses (owner) VALUES ('s3');
      `);
      expect(sql.prepare("SELECT number, owner FROM private_addresses").all()).toEqual([
        { number: 1, owner: "s1" },
        { number: 3, owner: "s3" },
      ]);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("keeps the moves of whole projects as they were, whatever step they had reached", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0051_move_one_service"));
    before.db.$client.exec(`
      INSERT INTO projects (name,created_at,updated_at) VALUES ('shop',10,10), ('blog',10,10);
      INSERT INTO project_moves (id,project_name,from_node,to_node,services,step,created_at,updated_at,finished_at)
        VALUES ('m1','shop',NULL,'n1','[{"id":"s1","name":"web","running":true}]','copy',12,12,NULL),
               ('m2','blog','n1',NULL,'[]','done',11,13,13);
    `);
    before.close();

    const after = openDatabase(file);
    try {
      const sql = after.db.$client;
      const read =
        "SELECT id, step, services, service, users, turned_network_on AS turned FROM project_moves";
      expect(sql.prepare(`${read} ORDER BY id`).all()).toEqual([
        {
          id: "m1",
          step: "copy",
          services: '[{"id":"s1","name":"web","running":true}]',
          service: null,
          users: "[]",
          turned: 0,
        },
        { id: "m2", step: "done", services: "[]", service: null, users: "[]", turned: 0 },
      ]);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("keeps every domain opening its service until somebody sends its visitors on", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0052_file_sources"));
    before.db.$client.exec(`
      INSERT INTO projects (name,created_at,updated_at) VALUES ('shop',10,10);
      INSERT INTO services (project_name,name,type,spec,created_at,updated_at)
        VALUES ('shop','web','app','{}',11,11);
      INSERT INTO domains (id,project_name,service_name,host,path,port,https,is_primary,wildcard,created_at,updated_at)
        VALUES ('d1','shop','web','shop.example.com','/',3000,1,1,0,12,12),
               ('d2','shop','web','old.example.com','/api',3000,0,0,1,12,13);
    `);
    const read = "SELECT * FROM domains ORDER BY id";
    const rows = before.db.$client.prepare(read).all() as object[];
    before.close();

    const after = openDatabase(file);
    try {
      const sql = after.db.$client;
      expect(rows).toHaveLength(2);
      expect(sql.prepare(read).all()).toEqual(rows.map((row) => ({ ...row, redirect_to: null })));
      expect(sql.prepare("SELECT count(*) AS n FROM dns_accounts").get()).toEqual({ n: 0 });
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("goes on keeping what destroyed services left behind, now that a registry can be one of them", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0058_registry_volumes"));
    before.db.$client.exec(`
      INSERT INTO retained_volumes (name,project_name,service_name,kind,retained_at)
        VALUES ('shop_web_data','shop','web','app',10), ('shop_db_data','shop','db','database',11),
               ('shop_stack_files','shop','stack','compose',12);
    `);
    const read = "SELECT * FROM retained_volumes ORDER BY retained_at";
    const rows = before.db.$client.prepare(read).all() as object[];
    before.close();

    const after = openDatabase(file);
    try {
      const sql = after.db.$client;
      const keep = (kind: string) =>
        sql
          .prepare(
            "INSERT INTO retained_volumes (name,project_name,service_name,kind,retained_at) VALUES (?,'shop','images',?,13)",
          )
          .run(kind, kind);
      expect(rows).toHaveLength(3);
      // Nobody had said of any of them that it was in production.
      expect(sql.prepare(read).all()).toEqual(rows.map((row) => ({ ...row, people_only: 0 })));
      keep("registry");
      expect(() => keep("anything")).toThrow("retained_volumes_kind_check");
      expect(sql.prepare("PRAGMA index_list('retained_volumes')").all()).toContainEqual(
        expect.objectContaining({ name: "retained_volumes_service_idx" }),
      );
    } finally {
      after.close();
    }
  });

  it("adds images to a panel that already keeps a registry", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0059_images"));
    const applied = ({ db }: typeof before) =>
      (db.$client.prepare("SELECT count(*) AS n FROM __drizzle_migrations").get() as { n: number }).n;
    const tables = ({ db }: typeof before) =>
      db.$client
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .pluck()
        .all() as string[];
    // Only the migration of the registries, the one just before, lets this kind in.
    before.db.$client.exec(`
      INSERT INTO retained_volumes (name,project_name,service_name,kind,retained_at)
        VALUES ('shop_images_data','shop','images','registry',10);
    `);
    const count = applied(before);
    const had = tables(before);
    before.close();

    const after = openDatabase(file, migrationsBefore("0060_checked_deploys"));
    try {
      expect(applied(after)).toBe(count + 1);
      expect(tables(after).filter((name) => !had.includes(name))).toEqual([
        "image_builders",
        "image_builds",
        "image_destinations",
        "image_known_refs",
        "image_tags",
        "image_troubles",
        "images",
      ]);
      expect(after.db.$client.prepare("SELECT kind FROM retained_volumes").pluck().all()).toEqual([
        "registry",
      ]);
    } finally {
      after.close();
    }
  });

  it("dates each migration after the one before: an older one would be skipped, and nothing would say so", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const { entries } = JSON.parse(
      readFileSync(join(findMigrationsFolder(), "meta", "_journal.json"), "utf8"),
    ) as Journal;
    expect(entries.map(({ idx }) => idx)).toEqual(entries.map((_, index) => index));
    const late = entries.filter(({ when }, index) => when <= (entries[index - 1]?.when ?? 0));
    expect(late.map(({ tag }) => tag)).toEqual([]);
  });

  it("adds images beside what a panel already has, and takes them away with their project", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0059_images"));
    before.db.$client.exec(`
      INSERT INTO projects (name,created_at,updated_at) VALUES ('shop',10,10), ('blog',10,10);
      INSERT INTO services (project_name,name,type,spec,created_at,updated_at)
        VALUES ('shop','web','app','{}',11,11);
      INSERT INTO nodes (id,name,created_at,updated_at) VALUES ('n1','paris',12,12);
    `);
    const read = "SELECT * FROM services ORDER BY name";
    const rows = before.db.$client.prepare(read).all();
    before.close();

    const after = openDatabase(file);
    try {
      const sql = after.db.$client;
      const count = (table: string) =>
        (sql.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
      expect(sql.prepare(read).all()).toEqual(rows);
      sql.exec(`
        INSERT INTO image_destinations (id,name,address,username,sealed_password,created_at,updated_at)
          VALUES ('d1','Hub','docker.io','acme','sealed',20,20);
        INSERT INTO image_builders
          (id,node_id,is_default,cpus,memory_mb,at_once,cache_gb,mirror_id,state,created_at,updated_at)
          VALUES ('main',NULL,0,2,4096,1,20,NULL,'{}',20,20), ('n1','n1',1,4.5,8192,2,60,'d1','{}',20,20);
        INSERT INTO images
          (id,project_name,name,source,dockerfile,context,platform,builder_id,targets,created_at,updated_at)
          VALUES ('i1','shop','site','{}','Dockerfile','/','linux/amd64','n1','[]',21,21),
                 ('i2','blog','site','{}','Dockerfile','/','linux/amd64',NULL,'[]',21,21);
        INSERT INTO image_known_refs (image_id,kind,name,\`commit\`) VALUES ('i1','tag','v1','c1');
        INSERT INTO image_tags (image_id,name,moves,build,rank,digest,updated_at)
          VALUES ('i1','latest',1,1,1,'sha256:1',22);
        INSERT INTO image_builds
          (id,image_id,number,rank,status,trigger,origin,repository,ref_kind,ref_name,\`commit\`,dockerfile,
           context,stage,names,repositories,platform,requested_at,queued_at)
          VALUES ('b1','i1',1,1,'waiting','watch','system','acme/site','tag','v1','c1','Dockerfile',
                  '/','','[]','[]','linux/amd64',22,22);
      `);
      expect(() => sql.exec("UPDATE image_builders SET is_default = 1")).toThrow(/UNIQUE/);

      // The server that goes takes its builder with it. Who builds its images then is written beside it.
      sql.exec("DELETE FROM nodes WHERE id = 'n1'");
      expect(count("image_builders")).toBe(1);
      expect(sql.prepare("SELECT builder_id FROM images WHERE id = 'i1'").get()).toEqual({
        builder_id: null,
      });
      sql.exec("DELETE FROM projects WHERE name = 'shop'");
      expect(["images", "image_known_refs", "image_tags", "image_builds"].map(count)).toEqual([1, 0, 0, 0]);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("deploys every service as before until somebody asks for a check, and forgets them with it", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0060_checked_deploys"));
    before.db.$client.exec(`
      INSERT INTO projects (name,created_at,updated_at) VALUES ('shop',10,10);
      INSERT INTO services (project_name,name,type,spec,created_at,updated_at)
        VALUES ('shop','web','app','{}',11,11);
    `);
    const read = "SELECT * FROM services";
    const rows = before.db.$client.prepare(read).all();
    before.close();

    const after = openDatabase(file);
    try {
      const sql = after.db.$client;
      const count = (table: string) => sql.prepare(`SELECT count(*) AS n FROM ${table}`).get();
      expect(sql.prepare(read).all()).toEqual(rows);
      expect(count("checked_deploys")).toEqual({ n: 0 });
      sql.exec(`
        INSERT INTO checked_deploy_settings (project_name,service_name,settings) VALUES ('shop','web','{}');
        INSERT INTO checked_deploys (id,project_name,service_name,status,record,started_at)
          VALUES ('a1','shop','web','kept','{}',12);
        DELETE FROM services;
      `);
      expect([count("checked_deploys"), count("checked_deploy_settings")]).toEqual([{ n: 0 }, { n: 0 }]);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("leaves every key what it was, and no pipeline anything to do, until somebody says so", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0062_pipeline"));
    before.db.$client.exec(`
      INSERT INTO users (id,email,password_hash,role,created_at,updated_at)
        VALUES ('u1','ada@example.com','hash','admin',10,10);
      INSERT INTO api_tokens (id,user_id,name,token_prefix,token_hash,level,projects,created_at,expires_at)
        VALUES ('k1','u1','agent','opsifier_a','hash1','write',NULL,10,99999999999999),
               ('k2','u1','reader','opsifier_b','hash2','read','["shop"]',10,99999999999999);
      INSERT INTO projects (name,created_at,updated_at) VALUES ('shop',10,10);
      INSERT INTO services (project_name,name,type,spec,created_at,updated_at)
        VALUES ('shop','web','app','{}',11,11);
    `);
    const read = "SELECT * FROM api_tokens ORDER BY id";
    const rows = before.db.$client.prepare(read).all() as object[];
    before.close();

    const after = openDatabase(file);
    try {
      const sql = after.db.$client;
      const count = (table: string) =>
        (sql.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
      expect(sql.prepare(read).all()).toEqual(
        rows.map((row) => ({ ...row, pipeline: 0, sandbox_models: null })),
      );
      const added = ["service_environments", "pipeline_projects", "pipeline_requests"];
      expect(added.map(count)).toEqual([0, 0, 0]);
      sql.exec(`
        INSERT INTO pipeline_projects (project_name,is_on,changed_at) VALUES ('shop',1,12);
        INSERT INTO pipeline_requests
          (id,project_name,service_id,service_name,kind,token_id,token_name,asked_at)
          VALUES ('r1','shop','s1','web','deploy','k1','agent',12);
        DELETE FROM services;
        DELETE FROM projects;
      `);
      expect(added.map(count)).toEqual([0, 0, 0]);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("takes no build that waits for a pipeline's, and forgets the keys of requests with their project", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0063_requests"));
    before.db.$client.exec(`
      INSERT INTO projects (name,created_at,updated_at) VALUES ('shop',10,10);
      INSERT INTO images (id,project_name,name,source,dockerfile,context,platform,targets,created_at,updated_at)
        VALUES ('i1','shop','site','{}','Dockerfile','/','linux/amd64','[]',21,21);
      INSERT INTO image_builds
        (id,image_id,number,rank,status,trigger,origin,repository,ref_kind,ref_name,\`commit\`,dockerfile,
         context,stage,names,repositories,platform,requested_at,queued_at)
        VALUES ('b1','i1',1,1,'waiting','watch','system','acme/site','tag','v1','c1','Dockerfile',
                '/','','[]','[]','linux/amd64',22,22);
    `);
    const read = "SELECT * FROM image_builds";
    const rows = before.db.$client.prepare(read).all() as object[];
    before.close();

    const after = openDatabase(file);
    try {
      const sql = after.db.$client;
      const keys = () => sql.prepare("SELECT key, subject FROM request_keys").all();
      expect(sql.prepare(read).all()).toEqual(rows.map((row) => ({ ...row, pipeline: 0 })));
      expect(keys()).toEqual([]);
      const save = sql.prepare(`
        INSERT INTO request_keys (project_name,key,print,kind,subject,asked_at) VALUES (?,'k','p','build','b1',23)
      `);
      save.run("shop");
      expect(() => save.run("shop")).toThrow(/UNIQUE/);
      expect(() => save.run("nowhere")).toThrow(/FOREIGN KEY/);
      expect(keys()).toEqual([{ key: "k", subject: "b1" }]);
      sql.exec("DELETE FROM projects");
      expect(keys()).toEqual([]);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("closes no network, and takes no project for a sandbox, until somebody says so", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0065_sandboxes"));
    before.db.$client.exec(`
      INSERT INTO users (id,email,password_hash,role,created_at,updated_at)
        VALUES ('u1','ada@example.com','hash','admin',10,10);
      INSERT INTO api_tokens (id,user_id,name,token_prefix,token_hash,level,projects,created_at,expires_at)
        VALUES ('k1','u1','agent','opsifier_a','hash1','write',NULL,10,99999999999999);
      INSERT INTO projects (name,created_at,updated_at,expires_at) VALUES ('shop',10,10,NULL),('demo',11,11,99);
    `);
    const all = (sql: typeof before.db.$client, table: string) =>
      sql.prepare(`SELECT * FROM ${table} ORDER BY 1`).all() as object[];
    const [projects, keys] = [all(before.db.$client, "projects"), all(before.db.$client, "api_tokens")];
    before.close();

    const after = openDatabase(file);
    try {
      const sql = after.db.$client;
      expect(all(sql, "projects")).toEqual(
        projects.map((row) => ({ ...row, closed_network: 0, sandbox: null })),
      );
      expect(all(sql, "api_tokens")).toEqual(keys.map((row) => ({ ...row, sandbox_models: null })));
      expect([all(sql, "sandbox_models"), all(sql, "sandboxes")]).toEqual([[], []]);

      const ask = sql.prepare(`
        INSERT INTO sandboxes (id,project_name,model,token_id,made_by,request_key,created_at,expires_at)
          VALUES (?,?,'shop','k1','u1',?,12,99)
      `);
      ask.run("s1", "shop-sandbox-1", "ticket-7");
      expect(() => ask.run("s2", "shop-sandbox-2", "ticket-7")).toThrow(/UNIQUE/);
      ask.run("s2", "shop-sandbox-2", null);
      ask.run("s3", "shop-sandbox-3", null);
      // What was asked for is remembered once its model is gone, which is no model any more.
      sql.exec(`
        INSERT INTO sandbox_models (project_name,memory_mb,cpus,changed_at) VALUES ('shop',512,1,12);
        DELETE FROM projects WHERE name = 'shop';
      `);
      expect([all(sql, "sandbox_models").length, all(sql, "sandboxes").length]).toEqual([0, 3]);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("looks at no site elsewhere until somebody adds one, whose history goes with it", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0066_outside_sites"));
    before.db.$client.exec("INSERT INTO projects (name,created_at,updated_at) VALUES ('shop',10,10)");
    before.close();

    const after = openDatabase(file);
    try {
      const sql = after.db.$client;
      const all = (table: string) => sql.prepare(`SELECT * FROM ${table} ORDER BY 1`).all() as object[];
      expect([all("outside_sites"), all("outside_readings")]).toEqual([[], []]);

      const add = sql.prepare(`
        INSERT INTO outside_sites (id,name,host,project_name,witness,expectations,notify,told,changed_at)
          VALUES (?,?,'www.shop.example','shop','/','[]',1,'{}',12)
      `);
      add.run("s1", "Shop");
      expect(() => add.run("s2", "Shop")).toThrow(/UNIQUE/);
      sql.exec(`
        INSERT INTO outside_readings (site_id,at,until,times,"trigger",verdict,findings)
          VALUES ('s1',12,14,3,'schedule','held','[]');
        DELETE FROM projects WHERE name = 'shop';
      `);
      expect(all("outside_sites")).toMatchObject([{ id: "s1", project_name: null }]);
      expect(all("outside_readings")).toHaveLength(1);
      sql.exec("DELETE FROM outside_sites WHERE id = 's1'");
      expect(all("outside_readings")).toEqual([]);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("puts no version of a site elsewhere online until somebody writes how, each program with its own key", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0068_outside_deliveries"));
    before.db.$client.exec(`
      INSERT INTO outside_sites (id,name,host,witness,expectations,notify,told,changed_at)
        VALUES ('s1','Shop','www.shop.example','/','[]',1,'{}',12), ('s2','News','news.example','/','[]',1,'{}',12);
      INSERT INTO outside_readings (site_id,at,until,times,"trigger",verdict,findings)
        VALUES ('s1',12,14,3,'schedule','held','[]');
    `);
    before.close();

    const after = openDatabase(file);
    try {
      const sql = after.db.$client;
      const all = (table: string) => sql.prepare(`SELECT * FROM ${table} ORDER BY 1`).all() as object[];
      expect([all("outside_programs"), all("outside_deliveries")]).toEqual([[], []]);
      expect([all("outside_sites").length, all("outside_readings").length]).toEqual([2, 1]);

      const write = sql.prepare(`
        INSERT INTO outside_programs
            (site_id,steps,versions,step_minutes,settle_minutes,text,digest,key_hash,changed_by,changed_at)
          VALUES (?,'{}','*',15,5,'#!/bin/sh','d',?,'a@example.com',12)
      `);
      write.run("s1", null);
      write.run("s2", null);
      expect(() => write.run("s1", null)).toThrow(/UNIQUE/);
      const give = sql.prepare("UPDATE outside_programs SET key_hash = 'k' WHERE site_id = ?");
      give.run("s1");
      expect(() => give.run("s2")).toThrow(/UNIQUE/);
      sql.exec(`
        INSERT INTO outside_deliveries
            (id,site_id,kind,version,status,params,held,worse,already,steps,asked_by,at)
          VALUES ('a1','s1','deliver','1.3.1','running','{}','[]','[]','[]','[]','a@example.com',13);
        DELETE FROM outside_sites WHERE id = 's1';
      `);
      expect(all("outside_programs")).toMatchObject([{ site_id: "s2" }]);
      expect(all("outside_deliveries")).toEqual([]);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("counts nothing of the log of a site elsewhere until somebody asks, and lets go of it with the site", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0070_outside_log_counts"));
    before.db.$client.exec(`
      INSERT INTO outside_sites (id,name,host,witness,expectations,notify,told,changed_at)
        VALUES ('s1','Shop','www.shop.example','/','[]',1,'{}',12), ('s2','News','news.example','/','[]',1,'{}',12);
    `);
    before.close();

    const after = openDatabase(file);
    try {
      const sql = after.db.$client;
      const counts = () => sql.prepare("SELECT id, site_id FROM outside_log_counts ORDER BY id").all();
      expect(counts()).toEqual([]);
      sql.exec(`
        INSERT INTO outside_log_counts (id,site_id,status,params,asked,asked_by,at)
          VALUES ('a1','s1','running','{}','{}','a@example.com',13), ('a2','s2','running','{}','{}','a@example.com',13);
        DELETE FROM outside_sites WHERE id = 's1';
      `);
      expect(counts()).toEqual([{ id: "a2", site_id: "s2" }]);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("has no version handed over until somebody writes one, and lets go of it with the site", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0071_outside_handovers"));
    before.db.$client.exec(`
      INSERT INTO outside_sites (id,name,host,witness,expectations,notify,told,changed_at)
        VALUES ('s1','Shop','www.shop.example','/','[]',1,'{}',12), ('s2','News','news.example','/','[]',1,'{}',12);
    `);
    before.close();

    const after = openDatabase(file);
    try {
      const sql = after.db.$client;
      const handovers = () => sql.prepare("SELECT id, site_id FROM outside_handovers ORDER BY id").all();
      expect(handovers()).toEqual([]);
      sql.exec(`
        INSERT INTO outside_handovers (id,site_id,version,brings,steps,checks,back,proofs,signs,changed_by,changed_at)
          VALUES ('h1','s1','1.2','A banner','[]','[]','The one before','[]','[]','a@example.com',13),
            ('h2','s2','1.2','A banner','[]','[]','The one before','[]','[]','a@example.com',13);
        DELETE FROM outside_sites WHERE id = 's1';
      `);
      expect(handovers()).toEqual([{ id: "h2", site_id: "s2" }]);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });

  it("keeps no series until one is asked for, and lets go of its rows with it", () => {
    scratch = mkdtempSync(join(tmpdir(), "opsifier-migrations-"));
    const file = join(scratch, "panel.db");
    const before = openDatabase(file, migrationsBefore("0069_series"));
    before.db.$client.exec(`
      INSERT INTO projects (name,created_at,updated_at) VALUES ('shop',10,10);
      INSERT INTO actions (id,type,title,status,created_at) VALUES ('a1','deploy','Deploy web','succeeded',10);
    `);
    const all = (sql: typeof before.db.$client, table: string) =>
      sql.prepare(`SELECT * FROM ${table}`).all() as object[];
    const projects = all(before.db.$client, "projects");
    const actions = all(before.db.$client, "actions");
    before.close();

    const after = openDatabase(file);
    try {
      const sql = after.db.$client;
      const count = (table: string) => sql.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
      expect(all(sql, "projects")).toEqual(projects);
      // Whatever was done before counts as what was done in projects that stay.
      expect(all(sql, "actions")).toEqual(actions.map((row) => ({ ...row, ephemeral: 0 })));
      expect([count("series"), count("series_rows")]).toEqual([0, 0]);

      sql.exec(`
        INSERT INTO series (id,recipe,state,asked_by,created_at) VALUES ('s1','{}','waiting','ada',12);
        INSERT INTO series_rows (series_id,position,project_name,state) VALUES
          ('s1',0,'shop','waiting'),('s1',1,'gone','waiting');
      `);
      const again =
        "INSERT INTO series_rows (series_id,position,project_name,state) VALUES ('s1',0,'x','waiting')";
      expect(() => sql.exec(again)).toThrow(/UNIQUE/);
      // What was found in a project is still there once the project is not.
      sql.exec("DELETE FROM projects");
      expect(count("series_rows")).toBe(2);
      sql.exec("DELETE FROM series");
      expect(count("series_rows")).toBe(0);
      expect(sql.pragma("foreign_key_check")).toEqual([]);
    } finally {
      after.close();
    }
  });
});
