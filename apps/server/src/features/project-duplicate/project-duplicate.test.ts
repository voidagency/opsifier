import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ActionEntry,
  type BasicAuthList,
  type DomainList,
  duplicateActionType,
  type ProjectSummary,
  type RevealedSecret,
} from "@opsifier/contract";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { actions, projectMembers, users } from "../../core/db/schema";
import { requirementFor } from "../access/policy";
import { updateRestore } from "../backups/repo";
import { fakeEngine, noteRestore } from "../backups/testing";
import { apiErrorOf, type DatabaseTestContext, PROJECT, setupDatabaseTests } from "../databases/testing";
import * as barrier from "../pipeline/barrier";
import { noteCapacityReading } from "../project-expiry/capacity";
import { findProject } from "../projects/repo";
import { seedProtection } from "../server-purpose/repo";
import { listDomainRows } from "../service-tabs/domains/service";
import { listSchedulesOf } from "../service-tabs/scripts/repo";
import { findService, saveServiceSpec } from "../services/repo";
import * as copying from "./copy";

let suite: DatabaseTestContext;

beforeEach(async () => {
  suite = await setupDatabaseTests();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await suite.close();
});

const db = () => suite.context.deps.db;
const docker = () => suite.context.docker;
const serviceOf = (project: string, name: string) => {
  const found = findService(db(), project, name);
  if (found === undefined) {
    throw new Error(`No service ${project}/${name}`);
  }
  return found;
};

const duplicate = (body: Record<string, unknown>, source = PROJECT) =>
  suite.api<ActionEntry>(`/projects/${source}/duplicate`, "POST", body);

async function duplicated(body: Record<string, unknown>, source = PROJECT) {
  const accepted = await duplicate(body, source);
  if (accepted.status !== 202) {
    throw new Error(`Duplicate answered ${accepted.status}: ${JSON.stringify(accepted.body)}`);
  }
  return suite.waitFor(accepted.body.id);
}

async function app(name = "web", deployed = false) {
  await suite.api(`/projects/${PROJECT}/services`, "POST", { name });
  await suite.api(`/projects/${PROJECT}/services/${name}/source`, "PUT", { image: "nginx:alpine" });
  if (deployed) {
    const action = await suite.run(`/projects/${PROJECT}/services/${name}/deploy`);
    expect(action.status).toBe("succeeded");
  }
}

describe("duplicating a project", () => {
  it("copies variables, members and services, and leaves out what names the source", async () => {
    await app("web");
    await suite.api(`/projects/${PROJECT}/env`, "PUT", { env: "SHARED=1" });
    const now = new Date();
    db()
      .insert(users)
      .values({
        id: "u1",
        email: "dev@example.com",
        passwordHash: "x",
        role: "member",
        createdAt: now,
        updatedAt: now,
      })
      .run();
    db()
      .insert(projectMembers)
      .values({ userId: "u1", projectName: PROJECT, role: "operator", createdAt: now, updatedAt: now })
      .run();
    await suite.api(`/projects/${PROJECT}/services/web/environment`, "PUT", { env: "SECRET=hunter2" });
    const source = serviceOf(PROJECT, "web");
    saveServiceSpec(
      db(),
      PROJECT,
      "web",
      {
        ...source.spec,
        ports: [{ protocol: "tcp", published: 8080, target: 80 }],
        build: {
          ...source.spec.build,
          deployToken: { hash: "x", createdBy: null, createdAt: null, legacyUrl: false },
          webhook: {
            id: "hook",
            sealedSecret: null,
            repository: "r",
            ref: "main",
            paused: false,
            createdBy: null,
            createdAt: null,
          },
        },
        scripts: [
          {
            name: "cron",
            script: "echo hi",
            maxDurationSeconds: 60,
            overlap: "skip",
            afterDeploy: false,
            schedule: { cron: "0 * * * *", timeZone: "UTC" },
            savedBy: null,
          } as never,
        ],
      },
      new Date(),
    );

    const action = await duplicated({ name: "stage", data: "none", deploy: false });

    expect(action.status).toBe("succeeded");
    expect(action.log).toContain("its published ports stay with the source");
    expect(action.log).toContain("Configuration only");
    expect(findProject(db(), "stage")?.sealedEnv).toBe(findProject(db(), PROJECT)?.sealedEnv);
    expect(
      db().select().from(projectMembers).where(eq(projectMembers.projectName, "stage")).all(),
    ).toMatchObject([{ userId: "u1", role: "operator" }]);
    const copy = serviceOf("stage", "web");
    const original = serviceOf(PROJECT, "web");
    expect(copy.id).not.toBe(original.id);
    expect(copy.spec.sealedEnv).toBe(original.spec.sealedEnv);
    expect(copy.spec.source).toEqual(original.spec.source);
    expect(copy.spec.ports).toEqual([]);
    expect(copy.spec.build.deployToken).toBeNull();
    expect(copy.spec.build.webhook).toBeNull();
    expect(listDomainRows(db(), { projectName: "stage", serviceName: "web" }).map((row) => row.host)).toEqual(
      ["stage-web.203.0.113.10.sslip.io"],
    );
    expect(
      listSchedulesOf(db(), { projectName: "stage", serviceName: "web" }).map((row) => row.scriptName),
    ).toEqual(["cron"]);
    // Asked not to deploy: nothing runs.
    expect(await docker().inspectService("stage_web")).toBeNull();

    const revealed = await suite.api<{ env: string }>(
      "/projects/stage/services/web/environment/reveal",
      "POST",
    );
    expect(revealed.status).toBe(200);
    expect(revealed.body.env).toContain("SECRET=hunter2");
  });

  it("treats the copy's requests as the source's, and asks for the password everywhere", async () => {
    await app("web");
    const web = `/projects/${PROJECT}/services/web`;
    const [first] = listDomainRows(db(), { projectName: PROJECT, serviceName: "web" });
    const saved = await suite.api(`${web}/domains/${first?.id}`, "PUT", {
      host: "shop.example.com",
      port: 8443,
      destinationProtocol: "https",
      destinationPath: "/app",
      middlewares: ["office-only@file"],
    });
    expect(saved.status).toBe(200);
    await suite.api(`${web}/basic-auth`, "POST", { username: "team", password: "let-me-in" });
    await suite.api(`${web}/basic-auth-exceptions`, "POST", { kind: "domain", value: first?.id });
    await suite.api(`${web}/basic-auth-exceptions`, "POST", { kind: "path", value: "/health" });
    expect(serviceOf(PROJECT, "web").spec.basicAuthExceptions).toHaveLength(2);

    expect((await duplicated({ name: "stage", data: "none", deploy: false })).status).toBe("succeeded");

    expect(listDomainRows(db(), { projectName: "stage", serviceName: "web" })).toMatchObject([
      {
        host: "stage-web.203.0.113.10.sslip.io",
        port: 8443,
        destinationProtocol: "https",
        destinationPath: "/app",
        // The upstream's certificate still names the source's host.
        upstreamServerName: "shop.example.com",
        middlewares: ["office-only@file"],
      },
    ]);
    const copy = serviceOf("stage", "web").spec;
    expect(copy.basicAuth).toHaveLength(1);
    expect(copy.basicAuthExceptions).toMatchObject([{ kind: "path", value: "/health" }]);
  });

  it("refuses what a new project would refuse, and leaves nothing behind", async () => {
    await app("web");

    expect(apiErrorOf(await duplicate({ name: PROJECT })).code).toBe("project_exists");
    expect((await duplicate({ name: "releases" })).status).toBe(400);
    expect((await duplicate({ name: "Not A Name" })).status).toBe(400);
    expect((await duplicate({ name: "stage" }, "nowhere")).status).toBe(404);
    expect(findProject(db(), "stage")).toBeUndefined();
  });

  it("copies each volume's files while the source runs, then deploys what ran", async () => {
    await app("web");
    await suite.api(`/projects/${PROJECT}/services/web/storage/mounts`, "POST", {
      type: "volume",
      name: "uploads",
      mountPath: "/data",
    });
    const deployedSource = await suite.run(`/projects/${PROJECT}/services/web/deploy`);
    expect(deployedSource.status).toBe("succeeded");
    const sourceVolume = join(suite.context.dataDir, "projects", PROJECT, "web", "volumes", "uploads");
    mkdirSync(join(sourceVolume, "images"), { recursive: true });
    writeFileSync(join(sourceVolume, "images", "logo.png"), "picture");
    await app("worker");

    const action = await duplicated({ name: "stage" });

    expect(action.status).toBe("succeeded");
    const copied = join(
      suite.context.dataDir,
      "projects",
      "stage",
      "web",
      "volumes",
      "uploads",
      "images",
      "logo.png",
    );
    expect(readFileSync(copied, "utf8")).toBe("picture");
    expect(action.log).toContain("web is up");
    expect(await docker().inspectService("stage_web")).not.toBeNull();
    // Never deployed in the source: the copy waits too.
    expect(action.log).toContain("worker was not running");
    expect(await docker().inspectService("stage_worker")).toBeNull();
  });

  describe("under a name that files of an earlier project are kept under", () => {
    const left = () => join(suite.context.dataDir, "projects", "stage", "web", "volumes", "uploads");
    const leave = () => {
      mkdirSync(left(), { recursive: true });
      writeFileSync(join(left(), "old.txt"), "old");
    };

    beforeEach(async () => {
      await app("web", false);
      await suite.api(`/projects/${PROJECT}/services/web/storage/mounts`, "POST", {
        type: "volume",
        name: "uploads",
        mountPath: "/data",
      });
      await suite.run(`/projects/${PROJECT}/services/web/deploy`);
    });

    it("copies nothing, and says so before there is any copy", async () => {
      leave();

      const refused = await duplicate({ name: "stage" });

      expect(refused.status).toBe(409);
      expect(apiErrorOf(refused)).toMatchObject({
        code: "name_holds_kept_data",
        fields: { name: "Holds volumes kept from an earlier service" },
      });
      expect(findProject(db(), "stage")).toBeUndefined();
      expect(existsSync(join(left(), "old.txt"))).toBe(true);
      // The folder a volume that went left empty holds nothing, and settings alone are mixed with no file.
      rmSync(join(left(), "old.txt"));
      expect((await duplicated({ name: "stage", deploy: false })).status).toBe("succeeded");
      leave();
      expect((await duplicate({ name: "other", data: "none", deploy: false })).status).toBe(202);
    });

    it("never mixes the copy with files that came there meanwhile", async () => {
      const { copyVolume } = copying;
      vi.spyOn(copying, "copyVolume").mockImplementation((...asked) => {
        leave();
        return copyVolume(...asked);
      });

      const action = await duplicated({ name: "stage" });

      expect(action.status).toBe("failed");
      expect(action.error).toMatch(/web: its data could not be copied/);
      expect(await docker().inspectService("stage_web")).toBeNull();
      expect(existsSync(join(left(), "old.txt"))).toBe(true);
    });
  });

  it("exports each database while it runs and loads it into the copy, with the same passwords", async () => {
    await suite.deployed({ engine: "postgres", databaseName: "app", user: "owner" });
    const engine = fakeEngine(suite.context, { dump: "CREATE TABLE orders ();\n" });

    const action = await duplicated({ name: "stage" });

    expect(action.status).toBe("succeeded");
    const source = serviceOf(PROJECT, "db").spec.database;
    const copy = serviceOf("stage", "db").spec.database;
    expect(copy?.sealedPassword).toBe(source?.sealedPassword);
    expect(copy?.volume).toBe("stage_db_data");
    expect(copy?.volume).not.toBe(source?.volume);
    expect(engine.imports.some((entry) => entry.stdin.toString("utf8").includes("CREATE TABLE orders"))).toBe(
      true,
    );
    expect(await docker().inspectService("stage_db")).not.toBeNull();
  });

  it("keeps the copy working with the addresses its variables and files were written with", async () => {
    await suite.deployed({ engine: "postgres" });
    fakeEngine(suite.context, { dump: "SELECT 1;\n" });
    await app("web");
    await suite.api(`${suite.service("web")}/environment`, "PUT", {
      env: "DB_HOST=shop-db\nDATABASE_URL=postgres://u:p@shop_db:5432/app",
    });
    expect((await suite.run(`${suite.service("web")}/deploy`)).status).toBe("succeeded");

    const action = await duplicated({ name: "stage" });

    expect(action.error).toBeNull();
    expect(action.status).toBe("succeeded");
    const networks = (await docker().inspectService("stage_db"))?.spec.TaskTemplate.Networks;
    expect(networks).toEqual([
      { Target: "opsifier-stage", Aliases: ["stage-db", "db", "shop_db", "shop-db"] },
    ]);
  });

  it("does not start by itself what is given the address of a database, which the copy would share", async () => {
    await app("web", true);
    await app("docs", true);
    const variables = "DB_HOST=192.0.2.10\nDB_PASSWORD=hunter2";
    await suite.api(`/projects/${PROJECT}/services/web/environment`, "PUT", { env: variables });

    const action = await duplicated({ name: "stage", data: "none" });

    expect(action.status).toBe("succeeded");
    expect(action.log).toContain("web: DB_HOST gives the address of a database");
    expect(action.log).toContain("web is not started: it would work in the data of");
    expect(action.log).toContain("stage is ready, but not started: web.");
    expect(action.log).not.toContain("192.0.2.10");
    expect(await docker().inspectService("stage_web")).toBeNull();
    expect(await docker().inspectService("stage_docs")).not.toBeNull();
    // Somebody who knows that it does no harm starts it.
    expect((await suite.run("/projects/stage/services/web/deploy")).status).toBe("succeeded");
  });

  it("says what the copy goes on sharing with the source, by the names of its variables", async () => {
    await app("web");
    await app("front");
    const added = await suite.api(`/projects/${PROJECT}/services/web/domains`, "POST", {
      host: "web.example.com",
      port: 80,
      https: true,
    });
    expect(added.status).toBeLessThan(300);
    await suite.api(`/projects/${PROJECT}/services/front/environment`, "PUT", {
      env: "API_URL=https://web.example.com/api\nTITLE=Shop",
    });
    const { spec } = serviceOf(PROJECT, "web");
    const folder = {
      type: "bind",
      hostPath: "/srv/shop",
      mountPath: "/data",
      acknowledgeRisk: false,
    } as const;
    const socket = { ...folder, hostPath: "/run/app.sock", mountPath: "/run/app.sock" };
    saveServiceSpec(db(), PROJECT, "web", { ...spec, mounts: [folder, socket] }, new Date());
    saveServiceSpec(
      db(),
      PROJECT,
      "front",
      { ...serviceOf(PROJECT, "front").spec, mounts: [socket] },
      new Date(),
    );

    const { log } = await duplicated({ name: "stage", data: "none", deploy: false });

    expect(log).toContain(`front: API_URL names an address of ${PROJECT}`);
    expect(log).not.toContain("web.example.com");
    expect(log).toContain("web: its copy would write in /srv/shop too, so it is not started by itself");
    expect(log).not.toContain("front: its copy would write");
  });

  it("starts what is given a socket of the server, and not what works in a folder of it", async () => {
    await app("web", true);
    await app("agent", true);
    for (const [name, hostPath] of [
      ["web", "/srv/shop"],
      ["agent", "/run/app.sock"],
    ] as const) {
      const mount = { type: "bind", hostPath, mountPath: "/given", acknowledgeRisk: false } as const;
      saveServiceSpec(db(), PROJECT, name, { ...serviceOf(PROJECT, name).spec, mounts: [mount] }, new Date());
    }

    const action = await duplicated({ name: "stage", data: "none" });

    expect(action.log).toContain("stage is ready, but not started: web.");
    expect(await docker().inspectService("stage_web")).toBeNull();
    expect(await docker().inspectService("stage_agent")).not.toBeNull();
  });

  it("does not start a stack whose files are in a folder of the server, or in a volume of a fixed name", async () => {
    const files = {
      folder: "services:\n  db:\n    image: mysql:9\n    volumes: [/srv/shop/db:/var/lib/mysql]\n",
      named:
        "services:\n  db:\n    image: mysql:9\n    volumes: [data:/var/lib/mysql]\nvolumes:\n  data:\n    name: shop-data\n",
      own: "services:\n  db:\n    image: mysql:9\n    volumes: [data:/var/lib/mysql, ./conf:/etc/mysql]\nvolumes:\n  data: {}\n",
    };
    for (const [name, content] of Object.entries(files)) {
      await suite.api(`/projects/${PROJECT}/compose`, "POST", { name });
      const stack = `/projects/${PROJECT}/services/${name}/compose/source`;
      expect((await suite.api(stack, "PUT", { type: "inline", content })).status).toBeLessThan(300);
    }

    const { log } = await duplicated({ name: "stage", data: "none", deploy: false });

    expect(log).toContain("folder: its copy would write in /srv/shop/db too, so it is not started by itself");
    expect(log).toContain("named: its copy would write in the volume data too, so it is not started");
    expect(log).not.toContain("own: its copy would write");
  });

  it("reads the files a service is given, and names where others are kept", async () => {
    await app("web", true);
    await app("media", true);
    const file = { type: "file", mountPath: "/app/.env", content: "DB_HOST=192.0.2.10\nDB_PASSWORD=hunter2" };
    await suite.api(`/projects/${PROJECT}/services/web/storage/mounts`, "POST", file);
    await suite.api(`/projects/${PROJECT}/services/media/environment`, "PUT", {
      env: "S3_ENDPOINT=https://s3.example.com\nS3_SECRET_KEY=hunter2",
    });

    const action = await duplicated({ name: "stage", data: "none" });

    expect(action.log).toContain("web: /app/.env gives the address of a database");
    expect(action.log).toContain("media: S3_ENDPOINT says where files are kept out of the project");
    expect(action.log).toContain("stage is ready, but not started: web.");
    expect(action.log).not.toMatch(/192\.0\.2\.10|s3\.example\.com|hunter2/);
    expect(await docker().inspectService("stage_media")).not.toBeNull();
  });

  it("reads the scripts that run by themselves, and not one that waits for somebody", async () => {
    await app("web", true);
    await app("docs", true);
    const dump = { script: "mysqldump -h 192.0.2.10 app > /backup.sql" };
    const nightly = { ...dump, name: "nightly", schedule: { cron: "0 3 * * *", timeZone: "UTC" } };
    await suite.api(`/projects/${PROJECT}/services/web/scripts`, "POST", nightly);
    await suite.api(`/projects/${PROJECT}/services/docs/scripts`, "POST", { ...dump, name: "by-hand" });

    const action = await duplicated({ name: "stage", data: "none" });

    expect(action.log).toContain("web: its script nightly gives the address of a database");
    expect(action.log).toContain("stage is ready, but not started: web.");
    expect(action.log).not.toContain("192.0.2.10");
    expect(await docker().inspectService("stage_docs")).not.toBeNull();
  });

  it("does not start what calls a database of the project through a port of the server", async () => {
    await app("store");
    const { spec } = serviceOf(PROJECT, "store");
    const ports = [{ protocol: "tcp", published: 15433, target: 5432 }] as const;
    if (spec.source?.type !== "image") {
      throw new Error("store runs no image");
    }
    const source = { ...spec.source, image: "postgres:18" };
    saveServiceSpec(db(), PROJECT, "store", { ...spec, source, ports: [...ports] }, new Date());
    await suite.api(`/projects/${PROJECT}/compose`, "POST", { name: "cache" });
    const content = 'services:\n  one:\n    image: valkey/valkey:9\n    ports: ["127.0.0.1:16379:6379"]\n';
    const stack = `/projects/${PROJECT}/services/cache/compose/source`;
    expect((await suite.api(stack, "PUT", { type: "inline", content })).status).toBeLessThan(300);
    for (const [name, env] of Object.entries({
      web: "LEGACY=203.0.113.5:15433",
      jobs: "QUEUE_HOST=203.0.113.5\nQUEUE_PORT=16379",
      docs: "SEARCH=203.0.113.5:17000",
    })) {
      await app(name, true);
      await suite.api(`/projects/${PROJECT}/services/${name}/environment`, "PUT", { env });
    }

    const action = await duplicated({ name: "stage", data: "none" });

    expect(action.log).toContain("web: LEGACY gives the address of a database");
    expect(action.log).toContain("jobs: QUEUE_HOST gives the address of a database");
    expect(action.log).toMatch(/stage is ready, but not started: (?:web, jobs|jobs, web)\./);
    expect(await docker().inspectService("stage_docs")).not.toBeNull();
  });

  it("lets nothing else in the copy take a name it was copied with, and a copy of it keeps them all", async () => {
    await app("api");
    await duplicated({ name: "stage", data: "none", deploy: false });

    const refused = await suite.api("/projects/stage/services", "POST", { name: "shop-api" });
    expect(apiErrorOf(refused).code).toBe("address_taken");
    // Nothing is called that in the source's project, where the names mean what they always did.
    expect((await suite.api(`/projects/${PROJECT}/services`, "POST", { name: "stage-api" })).status).toBe(
      201,
    );

    expect((await duplicated({ name: "demo", data: "none", deploy: false }, "stage")).status).toBe(
      "succeeded",
    );
    expect(serviceOf("demo", "api").spec.copyOf).toEqual([
      { project: PROJECT, service: "api" },
      { project: "stage", service: "api" },
    ]);

    // In another project nothing knows it by those names, so it leaves them behind.
    await suite.api("/projects", "POST", { name: "other" });
    const moved = await suite.api("/projects/demo/services/api/rename", "POST", {
      projectName: "other",
      name: "api",
    });
    expect(moved.status).toBe(200);
    expect(serviceOf("other", "api").spec.copyOf).toEqual([]);
  });

  it("refuses a name that would give two services of the copy one address", async () => {
    await app("b");
    await app("a-b");

    const refused = await duplicate({ name: "shop-a", data: "none" });

    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused)).toMatchObject({
      code: "address_taken",
      fields: { name: expect.any(String) },
    });
    expect(findProject(db(), "shop-a")).toBeUndefined();
  });

  it("takes no data from a database that a restore left half way, but copies its settings", async () => {
    await suite.deployed({ engine: "postgres", databaseName: "app", user: "owner" });
    fakeEngine(suite.context);
    const id = noteRestore(suite.context, PROJECT, "db");
    // It may still end well, so the copy waits for it.
    const accepted = await duplicate({ name: "early" });
    expect(accepted.status).toBe(202);
    updateRestore(db(), id, { status: "failed", unresolved: true });
    const early = await suite.waitFor(accepted.body.id);
    expect(early.status).toBe("failed");
    expect(early.error).toContain("db: its data could not be copied");
    expect(serviceOf("early", "db").applied).toBeNull();

    const refused = await duplicate({ name: "stage" });
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused)).toMatchObject({ code: "database_unsettled", params: { service: "db" } });
    expect(findProject(db(), "stage")).toBeUndefined();
    expect((await duplicated({ name: "stage", data: "none" })).status).toBe("succeeded");
  });

  describe("of a database that is not running", () => {
    const logOfSource = async () => {
      const [row] = db()
        .select()
        .from(actions)
        .where(and(eq(actions.projectName, PROJECT), eq(actions.type, duplicateActionType)))
        .all();
      return row === undefined ? undefined : await suite.waitFor(row.id);
    };
    const runs = async (name: string) =>
      (await docker().listTasks({ service: name })).some(
        ({ state, desiredState }) => state === "running" && desiredState === "running",
      );

    it("starts one that was stopped for as long as it is read, and stops it again", async () => {
      await suite.deployed({ engine: "postgres", databaseName: "app", user: "owner" });
      const engine = fakeEngine(suite.context, { dump: "CREATE TABLE orders ();\n" });
      expect((await suite.run(`${suite.service()}/stop`)).status).toBe("succeeded");

      const action = await duplicated({ name: "stage" });

      expect(action.error).toBeNull();
      expect(action.log).toContain(`db: is not running in ${PROJECT}. It is started there`);
      expect(engine.imports.some(({ stdin }) => stdin.toString("utf8").includes("CREATE TABLE orders"))).toBe(
        true,
      );
      // It is as it was, and its own Activity says what happened to it.
      expect(serviceOf(PROJECT, "db").spec.stopped).toBe(true);
      expect(await runs("shop_db")).toBe(false);
      const own = await logOfSource();
      expect(own).toMatchObject({
        status: "succeeded",
        serviceName: "db",
        title: expect.stringContaining("stage"),
      });
      expect(own?.log).toContain("db: stopped again, as it was");
      // The copy is as its source: with its data, and not running.
      expect(await docker().inspectVolume("stage_db_data")).not.toBeNull();
      expect(action.log).toContain("db was not running");
      expect(await runs("stage_db")).toBe(false);
    });

    it("reads what a copy that was never started was given", async () => {
      await suite.deployed({ engine: "postgres", databaseName: "app", user: "owner" });
      const engine = fakeEngine(suite.context, { dump: "CREATE TABLE orders ();\n" });
      expect((await duplicated({ name: "stage", deploy: false })).status).toBe("succeeded");
      expect(serviceOf("stage", "db").applied).toBeNull();
      engine.imports.length = 0;

      const action = await duplicated({ name: "second" }, "stage");

      expect(action.error).toBeNull();
      expect(action.log).toContain("db: is not running in stage");
      expect(engine.imports.some(({ stdin }) => stdin.toString("utf8").includes("CREATE TABLE orders"))).toBe(
        true,
      );
      expect(await runs("stage_db")).toBe(false);
    });

    it("has nothing to copy from one that never ran", async () => {
      await suite.deployed({ engine: "postgres" });
      const engine = fakeEngine(suite.context);
      await duplicated({ name: "stage", data: "none", deploy: false });

      const action = await duplicated({ name: "second" }, "stage");

      expect(action.status).toBe("succeeded");
      expect(action.log).toContain("db: never ran and holds nothing yet");
      expect(engine.imports).toEqual([]);
      expect(await docker().inspectService("stage_db")).toBeNull();
    });

    it("stops it again when it can't be read", async () => {
      await suite.deployed({ engine: "postgres" });
      const engine = fakeEngine(suite.context);
      await suite.run(`${suite.service()}/stop`);
      engine.options.dumpExit = 1;

      const action = await duplicated({ name: "stage" });

      expect(action.status).toBe("failed");
      expect(action.error).toContain("db: its data could not be copied");
      expect(serviceOf(PROJECT, "db").spec.stopped).toBe(true);
      expect(await runs("shop_db")).toBe(false);
    });

    it("lets two copies read it one after the other", async () => {
      await suite.deployed({ engine: "postgres" });
      const engine = fakeEngine(suite.context);
      await suite.run(`${suite.service()}/stop`);

      const both = await Promise.all(["one", "two"].map((name) => duplicated({ name })));

      expect(both.map(({ error }) => error)).toEqual([null, null]);
      expect(engine.imports).toHaveLength(2);
      expect(await runs("shop_db")).toBe(false);
    });

    it("leaves one that fails to somebody, but copies its settings", async () => {
      await suite.deployed({ engine: "postgres" });
      await suite.run(`${suite.service()}/stop`);
      docker().taskFailure = () => "it does not start";
      const started = await suite.run(`${suite.service()}/start`);
      expect(started.status).toBe("failed");

      const refused = await duplicate({ name: "stage" });

      expect(refused.status).toBe(409);
      expect(apiErrorOf(refused)).toMatchObject({ code: "database_not_running", params: { service: "db" } });
      expect(findProject(db(), "stage")).toBeUndefined();
      docker().taskFailure = null;
      expect((await duplicated({ name: "stage", data: "none" })).status).toBe("succeeded");
    });

    it("is never started in production for a program", async () => {
      await suite.deployed({ engine: "postgres" });
      await suite.run(`${suite.service()}/stop`);
      vi.spyOn(barrier, "mayChangeNow").mockReturnValue(false);

      const refused = await duplicate({ name: "stage" });

      expect(apiErrorOf(refused)).toMatchObject({ code: "database_not_running" });
      expect(serviceOf(PROJECT, "db").spec.stopped).toBe(true);
    });
  });

  describe("on a server that asks its visitors for no password", () => {
    const domainsOf = async (project: string, service: string) =>
      (await suite.api<DomainList>(`/projects/${project}/services/${service}/domains`)).body.domains;
    const passwordOf = async (service: string) => {
      const path = `/projects/stage/services/${service}/basic-auth`;
      const [entry] = (await suite.api<BasicAuthList>(path)).body.entries;
      const revealed = await suite.api<RevealedSecret>(`${path}/${entry?.id}/reveal`, "POST");
      return { username: entry?.username, password: revealed.body.value };
    };

    it("closes the copy with a password of its own, which its people can read", async () => {
      await app("web", true);
      await app("docs", true);
      expect(await domainsOf(PROJECT, "web")).toMatchObject([{ passwordAskedBy: null }]);

      const action = await duplicated({ name: "stage" });

      expect(action.log).toContain(
        "web: this server asks visitors for no password, so the copy asks for one",
      );
      const web = await passwordOf("web");
      expect(web).toEqual({ username: "copy", password: expect.stringMatching(/^[a-z0-9]{20}$/) });
      // One for all of it, since its sites are looked at together.
      expect(await passwordOf("docs")).toEqual(web);
      expect(action.log).not.toContain(web.password);
      expect(await domainsOf("stage", "web")).toMatchObject([{ passwordAskedBy: "service" }]);
      expect(serviceOf(PROJECT, "web").spec.basicAuth).toEqual([]);
      const routes = readFileSync(join(suite.context.dataDir, "traefik/dynamic/stage__web.yaml"), "utf8");
      expect(routes).toContain("copy:$2");
    });

    it("leaves it to the server's password where there is one", async () => {
      seedProtection(db(), "staging", new Date());
      await app("web");

      const action = await duplicated({ name: "stage", deploy: false });

      expect(action.log).not.toContain("asks visitors for no password");
      expect(serviceOf("stage", "web").spec.basicAuth).toEqual([]);
      expect(await domainsOf("stage", "web")).toMatchObject([{ passwordAskedBy: "server" }]);
    });
  });

  describe("when a service of the copy does not start", () => {
    /** As an app that ends at once for as long as what it calls is not there. */
    const needs = (name: string, other: string | null) => {
      const create = docker().createService.bind(docker());
      return vi.spyOn(docker(), "createService").mockImplementation(async (spec, ...rest) => {
        if (
          spec.Name === `stage_${name}` &&
          (other === null || (await docker().inspectService(`stage_${other}`)) === null)
        ) {
          throw new Error(`host not found in upstream "${other ?? "nowhere"}"`);
        }
        return create(spec, ...rest);
      });
    };

    it("goes on with the rest, and tries again once all of it had its turn", async () => {
      await app("api", true);
      await app("web", true);
      needs("api", "web");

      const action = await duplicated({ name: "stage" });

      expect(action.error).toBeNull();
      expect(action.status).toBe("succeeded");
      expect(action.log).toMatch(/api does not start yet: .*host not found in upstream "web"/);
      expect(action.log).toContain("api: trying again");
      expect(action.log).toContain("api is up");
      expect(action.log).toContain("the names that shop calls its services by, such as shop_api, lead to");
    });

    it("says what is up and what is not, and keeps the copy", async () => {
      await app("api", true);
      await app("web", true);
      needs("api", null);

      const action = await duplicated({ name: "stage" });

      expect(action.status).toBe("failed");
      expect(action.error).toContain(
        "stage is made, with all of its data, but not all of it starts. web is up.",
      );
      expect(action.error).toMatch(/api: .*host not found in upstream "nowhere"/);
      expect(await docker().inspectService("stage_web")).not.toBeNull();
      expect(findProject(db(), "stage")).not.toBeUndefined();
    });

    it("starts nothing without its databases", async () => {
      await suite.deployed({ engine: "postgres" });
      fakeEngine(suite.context);
      await app("web", true);
      needs("db", null);

      const action = await duplicated({ name: "stage" });

      expect(action.status).toBe("failed");
      expect(action.log).not.toContain("Deploying web");
      expect(await docker().inspectService("stage_web")).toBeNull();
    });
  });

  it("looks at the room for the copy of an empty project, as for a new one", async () => {
    const { deps } = suite.context;
    const expiry = { expiresAt: new Date(deps.now() + 72 * 3_600_000).toISOString(), deleteVolumes: true };
    noteCapacityReading(deps, { at: deps.now(), memoryPercent: 40, cpuPercent: 5, diskPercent: 97 });

    const refused = await duplicate({ name: "stage", expiry });

    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("capacity_exceeded");
    expect(findProject(db(), "stage")).toBeUndefined();
  });

  it("makes the copy ephemeral when asked", async () => {
    await app("web");
    const expiresAt = new Date(suite.context.deps.now() + 3 * 24 * 3600 * 1000).toISOString();

    const action = await duplicated({ name: "stage", data: "none", expiry: { expiresAt } });

    expect(action.status).toBe("succeeded");
    const summary = await suite.api<ProjectSummary>("/projects/stage");
    expect(summary.body.expiry?.expiresAt).toBe(expiresAt);
  });

  it("takes an administrator, as creating a project does", () => {
    expect(requirementFor("POST", "/api/v1/projects/shop/duplicate")).toEqual({
      kind: "admin",
      session: false,
    });
  });
});
