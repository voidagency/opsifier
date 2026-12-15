import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import type { BackupsDocument } from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { e2ePanel } from "../../testing/e2e-panel";
import { type TarEntry, tarArchive } from "../service-tabs/source/build/archive-testing";

/**
 * Imports files made elsewhere with the engines' own clients and the containers' own tar programs, in a
 * Docker-in-Docker sandbox. How a client reads a file, and what it leaves when one fails, is exactly
 * what a simulation would get wrong. Against a panel in the sandbox:
 *
 *   OPSIFIER_E2E=1 OPSIFIER_E2E_URL=http://127.0.0.1:3410 OPSIFIER_E2E_DOCKER_HOST=tcp://127.0.0.1:23810 \
 *   OPSIFIER_E2E_EMAIL=... OPSIFIER_E2E_PASSWORD=... OPSIFIER_E2E_IMPORTS=mysql,busybox \
 *   OPSIFIER_E2E_IMAGES='{"mysql":"mysql:8.4.7"}' \
 *   bunx vitest run apps/server/src/features/data-import/data-import.e2e.test.ts
 */
const enabled = process.env.OPSIFIER_E2E === "1";
const BASE = `${process.env.OPSIFIER_E2E_URL ?? "http://127.0.0.1:3410"}/api/v1`;
const DOCKER_HOST = process.env.OPSIFIER_E2E_DOCKER_HOST ?? "";
const PARTS = (process.env.OPSIFIER_E2E_IMPORTS ?? "postgres,mysql,mariadb,busybox,gnu").split(",");
const chosen = (part: string): boolean => PARTS.includes(part);
const IMAGES: Record<string, string> = {
  postgres: "postgres:18.6-alpine",
  mysql: "mysql:9.7.4",
  mariadb: "mariadb:11.8.9",
  busybox: "alpine:3.24.4",
  gnu: "debian:12-slim",
  ...(JSON.parse(process.env.OPSIFIER_E2E_IMAGES ?? "{}") as Record<string, string>),
};
const PROJECT = `e2e-import-${Date.now().toString(36)}`;
const LONG = 600_000;

const { api, send, signIn } = e2ePanel(BASE);

interface Action {
  id: string;
  status: string;
  error: string | null;
  log?: string;
}

async function finished(action: Action): Promise<Action> {
  for (;;) {
    const current = await api<Action>(`/actions/${action.id}`);
    if (current.status !== "queued" && current.status !== "running") {
      return current;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function succeeded(action: Action): Promise<Action> {
  const done = await finished(action);
  expect(done.error ?? done.status, done.log).toBe("succeeded");
  return done;
}

async function failed(action: Action): Promise<string> {
  const done = await finished(action);
  expect(done.status, done.log).toBe("failed");
  return done.error ?? "";
}

const servicePath = (service: string) => `/projects/${PROJECT}/services/${service}`;

async function upload(
  service: string,
  what: "sql" | "files",
  data: Buffer | string,
  query: Record<string, string>,
): Promise<Action> {
  const path = `${servicePath(service)}/import/${what}/upload?${new URLSearchParams(query)}`;
  const response = await send(path, {
    method: "POST",
    body: new Uint8Array(Buffer.from(data)),
    headers: { "content-type": "application/octet-stream" },
  });
  const body = await response.text();
  expect(response.status, body).toBe(202);
  return JSON.parse(body) as Action;
}

/** Only ever the sandbox's daemon: an empty host would fall through to the machine's own. */
function docker(args: readonly string[], input?: string): string {
  if (DOCKER_HOST === "") {
    throw new Error("Set OPSIFIER_E2E_DOCKER_HOST to the sandbox's daemon.");
  }
  return execFileSync("docker", ["-H", DOCKER_HOST, ...args], {
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

const containerOf = (service: string): string => {
  const [id = ""] = docker(["ps", "-q", "--filter", `name=${PROJECT}_${service}`]).split("\n");
  expect(id, `no running container for ${service}`).not.toBe("");
  return id;
};

describe.skipIf(!enabled)("imports with real programs", () => {
  beforeAll(async () => {
    await signIn();
    await api("/projects", "POST", { name: PROJECT });
  }, LONG);

  afterAll(async () => {
    const detail = await api<{ services: Array<{ name: string }> }>(`/projects/${PROJECT}`).catch(() => null);
    for (const { name } of detail?.services ?? []) {
      await api<Action>(servicePath(name), "DELETE", { confirm: name })
        .then(finished)
        .catch(() => undefined);
    }
    await api(`/projects/${PROJECT}`, "DELETE", { confirm: PROJECT }).catch(() => undefined);
  }, LONG);

  const sql = (service: string, data: Buffer | string, emptyFirst = false) =>
    upload(service, "sql", data, {
      fileName: typeof data === "string" ? "dump.sql" : "dump.sql.gz",
      databaseName: "shop",
      emptyFirst: String(emptyFirst),
      confirm: "shop",
    });

  async function createDatabase(engine: string, accounts: Record<string, string>): Promise<void> {
    const created = await api<{ activeAction: Action }>(`/projects/${PROJECT}/databases`, "POST", {
      name: engine,
      engine,
      image: IMAGES[engine],
      databaseName: "shop",
      ...accounts,
    });
    await succeeded(created.activeAction);
  }

  describe.each(["mysql", "mariadb"].filter(chosen))("%s", (engine) => {
    const ROOT = "root-Passw0rd";
    const ask = (statement: string) =>
      docker([
        "exec",
        "-e",
        `MYSQL_PWD=${ROOT}`,
        containerOf(engine),
        engine,
        "-uroot",
        "--default-character-set=utf8mb4",
        "-N",
        "-B",
        "-e",
        statement,
        "shop",
      ]);

    /** What a site's own tools write: quoted names, conditional comments, a trigger, no last semicolon. */
    const DUMP = [
      "-- Made by a site's own tool",
      "/*!40101 SET NAMES utf8mb4 */;",
      "/*!40014 SET FOREIGN_KEY_CHECKS=0 */;",
      "DROP TABLE IF EXISTS `node`;",
      "CREATE TABLE `node` (`id` int NOT NULL, `title` varchar(190), `body` longtext, PRIMARY KEY (`id`));",
      `INSERT INTO \`node\` VALUES (1,'L''été à Fès ; \\'2026\\'','${"x".repeat(2_000_000)}'),(2,'USE other;',NULL);`,
      "CREATE TABLE `log` (`message` varchar(190));",
      "DELIMITER ;;",
      "/*!50003 CREATE*/ /*!50017 DEFINER=`gone`@`%`*/ /*!50003 TRIGGER `t` AFTER INSERT ON `node` FOR EACH ROW BEGIN",
      "  INSERT INTO `log` VALUES (CONCAT('new ; ', NEW.title));",
      "END */;;",
      "DELIMITER ;",
      "INSERT INTO `log` VALUES ('last')",
    ].join("\n");

    beforeAll(
      () => createDatabase(engine, { user: "appuser", password: "app-Passw0rd", rootPassword: ROOT }),
      LONG,
    );

    it(
      "loads a dump, compressed or not",
      async () => {
        const done = await succeeded(await sql(engine, DUMP));
        expect(ask("SELECT title FROM node WHERE id = 1")).toBe("L'été à Fès ; '2026'");
        expect(ask("SELECT LENGTH(body) FROM node WHERE id = 1")).toBe("2000000");
        expect(ask("SELECT message FROM log")).toBe("last");
        expect(done.log).not.toContain(ROOT);

        ask("CREATE TABLE extra (id int)");
        await succeeded(await sql(engine, gzipSync(DUMP), true));
        expect(ask("SHOW TABLES")).toBe("log\nnode");
      },
      LONG,
    );

    it(
      "puts everything back when a statement fails, and says which",
      async () => {
        const before = ask("SELECT COUNT(*), MAX(title) FROM node");
        for (const emptyFirst of [false, true]) {
          const broken = [
            "CREATE TABLE fresh (id int);",
            "DELETE FROM node;",
            "INSERT INTO nowhere VALUES (1);",
            "CREATE TABLE never (id int);",
          ].join("\n");
          const error = await failed(
            await sql(engine, emptyFirst ? broken.replace("DELETE", "-- ") : broken, emptyFirst),
          );
          expect(error).toMatch(/nowhere/);
          expect(error).toMatch(/line 3/i);
          expect(ask("SHOW TABLES")).toBe("log\nnode");
          expect(ask("SELECT COUNT(*), MAX(title) FROM node")).toBe(before);
        }
        const { restores } = await api<BackupsDocument>(`${servicePath(engine)}/backups`);
        expect(restores.every(({ unresolved }) => !unresolved)).toBe(true);
      },
      LONG,
    );

    it(
      "refuses a file that is cut, or that goes to another database",
      async () => {
        const before = ask("SHOW TABLES");
        const whole = gzipSync(DUMP);
        expect(await failed(await sql(engine, whole.subarray(0, whole.length / 2)))).toMatch(
          /cut|damaged|end/i,
        );
        expect(await failed(await sql(engine, "USE `mysql`;\nDROP TABLE user;\n"))).toMatch(/mysql/);
        expect(ask("SHOW TABLES")).toBe(before);
        expect(ask("SELECT COUNT(*) > 0 FROM mysql.user")).toBe("1");
      },
      LONG,
    );
  });

  describe.runIf(chosen("postgres"))("postgres", () => {
    const ask = (statement: string) =>
      docker(["exec", "-i", containerOf("postgres"), "psql", "-U", "owner", "-d", "shop", "-At"], statement);

    const DUMP = [
      "SET client_encoding = 'UTF8';",
      "SELECT pg_catalog.set_config('search_path', '', false);",
      "CREATE TABLE public.node (id integer PRIMARY KEY, title text);",
      "COPY public.node (id, title) FROM stdin;",
      "1\tL'été à Fès ; \\\\connect",
      "2\t\\N",
      "\\.",
      "CREATE FUNCTION public.f() RETURNS text LANGUAGE sql AS $$ SELECT 'a;b'; $$;",
      "ALTER TABLE public.node OWNER TO owner",
    ].join("\n");

    beforeAll(() => createDatabase("postgres", { user: "owner" }), LONG);

    it(
      "loads a dump, then puts everything back when the next one fails",
      async () => {
        await succeeded(await sql("postgres", DUMP));
        expect(ask("SELECT title FROM node WHERE id = 1")).toBe("L'été à Fès ; \\connect");

        const error = await failed(
          await sql("postgres", "DROP TABLE public.node;\nSELECT * FROM nowhere;\n"),
        );
        expect(error).toMatch(/nowhere/);
        expect(ask("SELECT count(*) FROM node")).toBe("2");

        await succeeded(await sql("postgres", gzipSync(DUMP), true));
        expect(ask("SELECT f()")).toBe("a;b");
      },
      LONG,
    );
  });

  describe.each(["busybox", "gnu"].filter(chosen))("files, unpacked by %s tar", (tar) => {
    const inside = (script: string) => docker(["exec", containerOf(tar), "sh", "-c", script]);
    const files = (data: Buffer, query: Record<string, string> = {}) =>
      upload(tar, "files", data, { fileName: "files.tar.gz", volumeName: "data", confirm: "data", ...query });
    const tgz = (entries: TarEntry[]) => gzipSync(tarArchive(entries));
    /** Made by a real tool, for a name that does not fit in a tar's own header. */
    const longNames = (name: string): Buffer => {
      const folder = mkdtempSync(join(tmpdir(), "opsifier-e2e-"));
      try {
        mkdirSync(join(folder, dirname(name)), { recursive: true });
        writeFileSync(join(folder, name), "long");
        return execFileSync("bsdtar", ["-cz", "--no-mac-metadata", "-f", "-", "-C", folder, "."]);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    };

    beforeAll(async () => {
      await api(`/projects/${PROJECT}/services`, "POST", { name: tar, type: "app" });
      await api(`${servicePath(tar)}/source`, "PUT", { type: "image", image: IMAGES[tar] });
      await api(`${servicePath(tar)}/storage/mounts`, "POST", {
        type: "volume",
        name: "data",
        mountPath: "/data",
      });
      await api(`${servicePath(tar)}/advanced/deploy`, "PUT", { command: "sleep infinity" });
      await succeeded(await api<Action>(`${servicePath(tar)}/deploy`, "POST", {}));
    }, LONG);

    it(
      "adds them to a folder, as the one who has it",
      async () => {
        inside("mkdir -p /data/sites && echo kept > /data/sites/kept && chown -R 1234:5678 /data/sites");
        // A sandbox whose data is on a Mac does not keep owners: there, every file is the reader's own.
        const owner = inside("stat -c %u:%g /data/sites");
        const long = `un dossier/${"é".repeat(90)}.txt`;
        const done = await succeeded(
          await files(
            tgz([
              { name: "site/default/", type: "5", mode: 0o555 },
              { name: "site/default/settings.php", content: "<?php", mode: 0o444 },
              { name: "site/same.php", type: "1", link: "site/default/settings.php" },
              { name: "site/été.txt", content: "accents" },
              { name: "site/un dossier/court.txt", content: "" },
            ]),
            { folder: "sites", stripTopFolder: "true" },
          ),
        );
        expect(inside("cd /data/sites && cat kept default/settings.php same.php été.txt")).toBe(
          "kept\n<?php<?phpaccents",
        );
        expect(inside("cd /data/sites && stat -c '%u:%g %a' default default/settings.php été.txt")).toBe(
          `${owner} 755\n${owner} 444\n${owner} 644`,
        );
        expect(done.log).toContain("Taking a safety backup");

        await succeeded(await files(longNames(long), { folder: "new/par dessus" }));
        expect(inside(`cd "/data/new/par dessus" && stat -c %u "${long}" && cat "${long}"`)).toBe("0\nlong");
      },
      LONG,
    );

    it(
      "goes nowhere else",
      async () => {
        inside("ln -s /etc /data/out");
        expect(await failed(await files(tgz([{ name: "a", content: "a" }]), { folder: "out" }))).toMatch(
          /leads out of the volume/,
        );
        // A volume with a link in it has no backup, which is said before the file is taken in.
        await expect(files(tgz([{ name: "a", content: "a" }]))).rejects.toThrow(/safety_backup_impossible/);
        inside("rm /data/out");
        expect(await failed(await files(tgz([{ name: "../a", content: "a" }])))).toMatch(/escape/);
        inside("test ! -e /etc/a && test ! -e /a");
      },
      LONG,
    );

    it(
      "says what its tar could not do",
      async () => {
        inside("mkdir -p /data/busy/a && echo x > /data/busy/a/x");
        const error = await failed(await files(tgz([{ name: "a", content: "a file" }]), { folder: "busy" }));
        expect(error).toMatch(/could not be unpacked in full/);
        expect(error).toMatch(/tar: .*\ba\b/);
      },
      LONG,
    );
  });
});
