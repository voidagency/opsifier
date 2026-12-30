import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backupOpsFor, keptInUse } from "./engines";

const credentials = { user: "app", password: "secret", rootPassword: "root-secret" };

describe("what a database says it holds", () => {
  it.each(["mysql", "mariadb"] as const)(
    "comes back in UTF-8 from %s, or an accent makes it another name",
    (engine) => {
      const { command } = backupOpsFor(engine)?.listObjects?.(credentials, "app") ?? { command: [] };
      expect(command).toContain("--default-character-set=utf8mb4");
      expect(command).toContain("--raw");
    },
  );

  it("leaves out what Mongo keeps for itself, and refuses to drop", () => {
    const { stdin } = backupOpsFor("mongo")?.listObjects?.(credentials, "app") ?? {};
    expect(stdin).toContain('!name.startsWith("system.")');
  });
});

describe("a database that is emptied by name", () => {
  it.each(["mysql", "mariadb"] as const)(
    "loses every table of %s at once and first, or none while one stays in use",
    (engine) => {
      const held = ["PROCEDURE:tidy", "BASE TABLE:node", "VIEW:recent", "BASE TABLE:odd`name"];
      const { stdin } = backupOpsFor(engine)?.dropObjects?.(credentials, "app", held) ?? {};
      expect(String(stdin).split("\n").slice(0, -2)).toEqual([
        "SET SESSION lock_wait_timeout = 300;",
        "SET FOREIGN_KEY_CHECKS = 0;",
        "DROP TABLE IF EXISTS `node`, `odd``name`;",
        "DROP PROCEDURE IF EXISTS `tidy`;",
        "DROP VIEW IF EXISTS `recent`;",
      ]);
      const views = backupOpsFor(engine)?.dropObjects?.(credentials, "app", ["VIEW:recent"]);
      expect(views?.stdin).not.toContain("DROP TABLE");
    },
  );
});

describe("a table that something else keeps in use", () => {
  it.each([
    "ERROR:  canceling statement due to lock timeout",
    "ERROR 1205 (HY000) at line 3: Lock wait timeout exceeded; try restarting transaction",
  ])("is what is wrong when a client writes: %s", (line) => {
    expect(keptInUse(line)).toBe("Something else kept a table in use for 5 minutes.");
  });

  it("is not blamed for anything else", () => {
    expect(keptInUse("ERROR 1021 (HY000) at line 3: Disk full")).toBeNull();
  });
});

describe("a right on one table or one routine", () => {
  const to = "TO `reader`@`%`";
  const only = (found: string, statement: string) =>
    `SET SESSION sql_mode = ''; SET @opsifier_right = IF(EXISTS(SELECT 1 FROM information_schema.${found}), '${statement}', 'DO 0'); PREPARE opsifier_right FROM @opsifier_right; EXECUTE opsifier_right; DEALLOCATE PREPARE opsifier_right;`;
  const products = "WHERE table_schema = 'shop' AND table_name = 'products'";

  describe.each(["mysql", "mariadb"] as const)("of %s", (engine) => {
    const exported = backupOpsFor(engine);
    const after = (line: string) => exported?.instance.afterData?.(line);

    it("waits for the data, and is only given on what came with it", () => {
      expect(after(`GRANT SELECT, INSERT ON \`shop\`.\`products\` ${to};`)).toEqual([
        only(`tables ${products}`, `GRANT SELECT, INSERT ON \`shop\`.\`products\` ${to}`),
      ]);
      expect(after("GRANT EXECUTE ON PROCEDURE `shop`.`tidy` TO 'reader'@'%' WITH GRANT OPTION;")).toEqual([
        only(
          "routines WHERE routine_schema = 'shop' AND routine_name = 'tidy' AND routine_type = 'PROCEDURE'",
          "GRANT EXECUTE ON PROCEDURE `shop`.`tidy` TO ''reader''@''%'' WITH GRANT OPTION",
        ),
      ]);
      // The accounts go by themselves too, onto a server that may have lost one of those tables.
      expect(exported?.accounts.afterData).toBe(exported?.instance.afterData);
    });

    it("is given column by column: one that is gone takes no other with it", () => {
      const line = `GRANT SELECT, INSERT (\`na)me\`, \`price\`), SHOW VIEW ON \`shop\`.\`products\` ${to} WITH GRANT OPTION;`;
      const given = (what: string) => `GRANT ${what} ON \`shop\`.\`products\` ${to} WITH GRANT OPTION`;
      expect(after(line)).toEqual([
        only(`columns ${products} AND column_name = 'na)me'`, given("INSERT (`na)me`)")),
        only(`columns ${products} AND column_name = 'price'`, given("INSERT (`price`)")),
        only(`tables ${products}`, given("SELECT, SHOW VIEW")),
      ]);
      // As MySQL 5.7 says it.
      expect(after("GRANT UPDATE (name, price) ON `shop`.`products` TO 'reader'@'%';")).toHaveLength(2);
    });

    it("needs no table when it is the right to create it", () => {
      for (const what of ["SELECT, CREATE", "ALL PRIVILEGES"]) {
        const line = `GRANT ${what} ON \`shop\`.\`later\` ${to};`;
        expect(after(line)).toEqual([line]);
      }
      expect(after(`GRANT CREATE VIEW ON \`shop\`.\`products\` ${to};`)?.[0]).toContain("EXISTS");
    });

    it("keeps its names as they are, whatever is in them", () => {
      const [statement] = after(`GRANT SELECT ON \`o'shop\`.\`a\`\`b\\c\` ${to};`) ?? [];
      expect(statement).toContain("table_schema = 'o''shop' AND table_name = 'a`b\\\\c'");
      expect(statement).toContain("'GRANT SELECT ON `o''shop`.`a``b\\\\c` TO `reader`@`%`'");
    });

    it("is told apart from everything else about the accounts, which goes first", () => {
      for (const line of [
        "DROP USER IF EXISTS 'reader'@'%';",
        "CREATE USER `reader`@`%` IDENTIFIED WITH 'caching_sha2_password' AS 0xbb;",
        `GRANT USAGE ON *.* ${to};`,
        `GRANT SELECT ON \`shop\`.* ${to};`,
        `GRANT \`staff\`@\`%\` ${to};`,
        "GRANT PROXY ON ''@'' TO 'reader'@'%';",
        "REVOKE SELECT ON `mysql`.* FROM `reader`@`%`;",
      ]) {
        expect(after(line), line).toBeNull();
      }
    });
  });

  it("is said by Postgres and Mongo where it belongs already", () => {
    expect(backupOpsFor("postgres")?.instance.afterData).toBeUndefined();
    expect(backupOpsFor("mongo")?.instance.afterData).toBeUndefined();
  });
});

describe("a copy that only goes back where it comes from", () => {
  it.each(["mysql", "mariadb"] as const)("ends with the rights %s keeps outside of its dumps", (engine) => {
    const ops = backupOpsFor(engine);
    expect(ops?.dump(credentials, "app")).toHaveLength(1);
    const [dump, rights, ...others] = ops?.dump(credentials, "app", true) ?? [];
    expect(others).toEqual([]);
    expect(dump).toEqual(ops?.dump(credentials, "app")[0]);
    expect(rights?.command).toContain("--database=app");
    expect(rights?.command.at(-1)).toMatch(/^--execute=.*mysql\.procs_priv.* WHERE base = DATABASE\(\)/);
  });

  it("says who owns what on Postgres, which any other copy leaves out", () => {
    const flags = (rights: boolean) =>
      backupOpsFor("postgres")
        ?.dump(credentials, "app", rights)
        .flatMap(({ command }) => command.filter((word) => word.startsWith("--no-")));
    expect(flags(false)).toEqual(["--no-owner", "--no-privileges"]);
    expect(flags(true)).toEqual([]);
  });

  it("says that a Postgres database had no schema public, for one that is emptied first and has it", () => {
    const ops = backupOpsFor("postgres");
    expect(ops?.dump(credentials, "app")).toHaveLength(1);
    const [, last, ...others] = ops?.dump(credentials, "app", true) ?? [];
    expect(others).toEqual([]);
    expect(last?.command).toEqual(expect.arrayContaining(["--dbname", "app"]));
    expect(last?.command.at(-1)).toBe(
      "SELECT 'DROP SCHEMA IF EXISTS public;' WHERE pg_catalog.to_regnamespace('public') IS NULL",
    );
    expect(ops?.emptyFirst).toContain("CREATE SCHEMA public;");
    // An error on a database without it, where the function answers nothing.
    expect(ops?.emptyFirst).not.toContain("'public'::");
  });
});

describe.each(["mysql", "mariadb"] as const)("a large row of %s", (engine) => {
  const GIGABYTE = 1024 ** 3;
  let folder: string;

  /** A client that writes down what it is asked, and answers as told. */
  const importWith = (client: string, input: string) => {
    const asked = join(folder, "asked");
    const path = join(folder, "client");
    writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${asked}'\n${client}\n`);
    chmodSync(path, 0o755);
    const { command } = backupOpsFor(engine)?.restore(credentials, "app", null) ?? { command: [] };
    const [shell = "", ...rest] = command.map((word) => (word === engine ? path : word));
    const { status, stdout } = spawnSync(shell, rest, { input, encoding: "utf8" });
    return { status, stdout, asked: readFileSync(asked, "utf8").trim().split("\n") };
  };
  const statements = (asked: readonly string[]) =>
    asked.map((line) => /--execute=(.*)$/.exec(line)?.[1] ?? "the import");

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "opsifier-import-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it("comes back on a server whose limit is lower, which has it again afterwards", () => {
    const client = 'case "$*" in *@@GLOBAL*) echo 16777216 ;; *--execute*) ;; *) cat ;; esac';
    const { status, stdout, asked } = importWith(client, "INSERT INTO files VALUES (0x00);\n");
    expect({ status, stdout }).toEqual({ status: 0, stdout: "INSERT INTO files VALUES (0x00);\n" });
    expect(statements(asked)).toEqual([
      "SELECT @@GLOBAL.max_allowed_packet",
      `SET GLOBAL max_allowed_packet = ${GIGABYTE}`,
      "the import",
      "SET GLOBAL max_allowed_packet = 16777216",
    ]);
    expect(asked[2]).toContain(`--max-allowed-packet=${GIGABYTE}`);
    expect(asked[2]).toContain("--database=app");
  });

  it("says how the import ended, with the limit back all the same", () => {
    const client = 'case "$*" in *@@GLOBAL*) echo 16777216 ;; *--execute*) ;; *) exit 7 ;; esac';
    const { status, asked } = importWith(client, "");
    expect(status).toBe(7);
    expect(statements(asked).at(-1)).toBe("SET GLOBAL max_allowed_packet = 16777216");
  });

  it.each([
    ["has the largest there is", `echo ${GIGABYTE}`, 1],
    ["does not say", "exit 1", 1],
    ["won't be told", 'case "$*" in *@@GLOBAL*) echo 16777216 ;; *) exit 1 ;; esac', 2],
  ])("changes nothing on a server that %s", (_, answer, questions) => {
    const client = `case "$*" in *--execute*) ${answer} ;; *) cat ;; esac`;
    const { status, stdout, asked } = importWith(client, "SELECT 1;\n");
    expect({ status, stdout }).toEqual({ status: 0, stdout: "SELECT 1;\n" });
    expect(statements(asked)).toHaveLength(questions + 1);
    expect(statements(asked).at(-1)).toBe("the import");
  });

  it("is not in a dump when it could never come back", () => {
    const [dump] = backupOpsFor(engine)?.dump(credentials, "app") ?? [];
    expect(dump?.command).toContain(`--max-allowed-packet=${GIGABYTE / 2}`);
  });
});
