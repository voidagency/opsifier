import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionEntry, ActionPage, ImportOptions } from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeEngine } from "../../../apps/server/src/features/backups/testing";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

let panel: LivePanel;
let folder: string;
let cli: TestedCli;

beforeAll(async () => {
  panel = await startLivePanel();
  const { token: key } = await panel.createKey({ name: "import", level: "write" });
  folder = await mkdtemp(join(tmpdir(), "opsifier-import-"));
  cli = cliFor({ url: panel.url, key }, folder, async () => undefined);
  await cli.run([
    "create",
    "lab/site",
    "--box",
    "drupal",
    "--with-database",
    "mariadb",
    "--deploy",
    "--wait",
  ]);
  await writeFile(join(folder, "dump.sql"), "create table visits (id int);\n");
  await writeFile(join(folder, "files.zip"), "not really an archive");
});

afterAll(async () => {
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

const load = (...argv: string[]) => cli.run(["import", ...argv]);
const importsOf = async (type: string) =>
  (await panel.session<ActionPage>("GET", `/api/v1/actions?type=${type}&limit=100`)).body.items;

describe("what a service takes", () => {
  it("is a SQL file for a database, an archive for a volume, and nothing for the rest", async () => {
    const database = await load("lab/site-db", "--text");
    expect(database.stdout).toContain("opsifier import sql lab/site-db");
    const box = await load("lab/site", "--text");
    expect(box.stdout).toContain("opsifier import files lab/site");
    expect(box.stdout).toContain("/workspace");
    const app = jsonOf<ImportOptions>(await load("shop/web"));
    expect(app).toMatchObject({ sql: false, volumes: [] });
  });

  it("is refused with what it takes instead", async () => {
    expect((await load("sql", "shop/web", "dump.sql", "--confirm", "web")).code).toBe(6);
    expect((await load("files", "shop/web", "files.zip", "--confirm", "data")).code).toBe(6);
  });
});

describe("an archive", () => {
  it("goes nowhere until the name of the volume is given", async () => {
    const asked = await load("files", "lab/site", "files.zip");
    expect(asked.code).toBe(2);
    expect(errorOf(asked).message).toContain("--confirm workspace");
    expect(await importsOf("backup.import-files")).toEqual([]);
  });

  it("goes into a volume the service has", async () => {
    const result = await load("files", "lab/site", "files.zip", "--volume", "media", "--confirm", "media");

    expect(result.code).toBe(5);
    expect(errorOf(result).code).toBe("unknown_volume");
    expect(errorOf(result).message).toContain("workspace");
  });

  it("is refused by its name when the panel could not unpack it, and by what it holds otherwise", async () => {
    await writeFile(join(folder, "notes.txt"), "notes");
    expect((await load("files", "lab/site", "notes.txt", "--confirm", "workspace")).code).toBe(2);

    const broken = await load("files", "lab/site", "files.zip", "--confirm", "workspace", "--wait");
    expect(broken.code).toBe(1);
    // The reason is the panel's own, and another one where bsdtar, which reads archives, isn't installed.
    expect(errorOf(broken).message).toMatch(
      /did not succeed \(failed\): (This is not a zip, tar, 7z or rar archive|bsdtar is not installed)/,
    );
  });
});

describe("a SQL file", () => {
  it("goes nowhere until the name of the database is given, exactly", async () => {
    const asked = await load("sql", "lab/site-db", "dump.sql");
    expect(asked.code).toBe(2);
    expect(errorOf(asked).message).toContain("--confirm lab");

    const wrong = await load("sql", "lab/site-db", "dump.sql", "--confirm", "site-db");
    expect(wrong.code).toBe(6);
    expect(errorOf(wrong).code).toBe("confirmation_mismatch");
    expect(await importsOf("backup.import-database")).toEqual([]);
  });

  it("is loaded as it is, with what is sent and what came of it told", async () => {
    const engine = fakeEngine(panel.context, { databases: ["lab"] });

    const result = await load("sql", "lab/site-db", "dump.sql", "--confirm", "lab", "--wait", "--text");

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Sending dump.sql");
    expect(result.stdout).toContain("succeeded in");
    expect(engine.imports).toHaveLength(1);
    expect(engine.imports[0]?.stdin.toString()).toContain("create table visits (id int);");
  });

  it("only empties the database when told to, which it says before doing it", async () => {
    const asked = await load("sql", "lab/site-db", "dump.sql", "--empty-first");

    expect(asked.code).toBe(2);
    expect(errorOf(asked).message.toLowerCase()).toContain("empt");
    expect(await importsOf("backup.import-database")).toHaveLength(1);
  });

  it("can be left to load on its own", async () => {
    const result = await load("sql", "lab/site-db", "dump.sql", "--confirm", "lab");

    expect(jsonOf<ActionEntry>(result)).toMatchObject({
      type: "backup.import-database",
      projectName: "lab",
      serviceName: "site-db",
    });
  });

  it("has to be there", async () => {
    expect((await load("sql", "lab/site-db", "missing.sql", "--confirm", "lab")).code).toBe(2);
    expect((await load("sql", "lab/site-db", ".", "--confirm", "lab")).code).toBe(2);
  });
});

describe("a file that is at a storage provider", () => {
  /** The panel's providers, as if there were these: a test panel has its own disk alone. */
  const withProviders =
    (...options: Array<{ id: string; name: string }>): typeof fetch =>
    async (input, init) =>
      String(input).endsWith("/backups/destinations")
        ? new Response(JSON.stringify({ options }), { headers: { "content-type": "application/json" } })
        : fetch(input, init);

  it("is looked for at one that exists, the others named when it does not", async () => {
    const result = await load(
      "sql",
      "lab/site-db",
      "dumps/a.sql",
      "--provider",
      "offsite",
      "--confirm",
      "lab",
    );

    expect(result.code).toBe(5);
    expect(errorOf(result).code).toBe("unknown_provider");
    expect(errorOf(result).message).toContain("Local Disk");
  });

  it("needs the id of one of two that share a name", async () => {
    const result = await cli.run(
      ["import", "sql", "lab/site-db", "dumps/a.sql", "--provider", "offsite", "--confirm", "lab"],
      { fetch: withProviders({ id: "one", name: "offsite" }, { id: "two", name: "offsite" }) },
    );

    expect(result.code).toBe(2);
    expect(errorOf(result).message).toContain("one, two");
  });

  it("is not looked for on this machine", async () => {
    const sent: unknown[] = [];
    const result = await cli.run(
      ["import", "sql", "lab/site-db", "dumps/a.sql", "--provider", "two", "--confirm", "lab"],
      {
        fetch: async (input, init) => {
          if (String(input).includes("/import") && init?.method === "POST") {
            sent.push(JSON.parse(String(init.body)));
            return new Response(JSON.stringify({ id: "a1", title: "Import", status: "queued" }), {
              status: 202,
              headers: { "content-type": "application/json" },
            });
          }
          return withProviders({ id: "one", name: "offsite" }, { id: "two", name: "offsite" })(input, init);
        },
      },
    );

    expect(result.code).toBe(0);
    expect(sent).toEqual([
      {
        databaseName: "lab",
        confirm: "lab",
        storageProviderId: "two",
        path: "dumps/a.sql",
        emptyFirst: false,
      },
    ]);
  });
});
