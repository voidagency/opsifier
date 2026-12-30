import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ActionEntry, ProjectSummary } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectMembers, users } from "../../core/db/schema";
import { requirementFor } from "../access/policy";
import { updateRestore } from "../backups/repo";
import { fakeEngine, noteRestore } from "../backups/testing";
import { apiErrorOf, type DatabaseTestContext, PROJECT, setupDatabaseTests } from "../databases/testing";
import { findProject } from "../projects/repo";
import { listDomainRows } from "../service-tabs/domains/service";
import { listSchedulesOf } from "../service-tabs/scripts/repo";
import { findService, saveServiceSpec } from "../services/repo";

let suite: DatabaseTestContext;

beforeEach(async () => {
  suite = await setupDatabaseTests();
});

afterEach(async () => {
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

  it("never mixes the copy with files an earlier project of the same name left", async () => {
    await app("web", false);
    await suite.api(`/projects/${PROJECT}/services/web/storage/mounts`, "POST", {
      type: "volume",
      name: "uploads",
      mountPath: "/data",
    });
    await suite.run(`/projects/${PROJECT}/services/web/deploy`);
    const left = join(suite.context.dataDir, "projects", "stage", "web", "volumes", "uploads");
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, "old.txt"), "old");

    const action = await duplicated({ name: "stage" });

    expect(action.status).toBe("failed");
    expect(action.error).toMatch(/web: its data could not be copied/);
    expect(await docker().inspectService("stage_web")).toBeNull();
    expect(existsSync(join(left, "old.txt"))).toBe(true);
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

  it("refuses to copy the data of a database that is not running, but copies its settings", async () => {
    await suite.deployed({ engine: "postgres" });
    expect((await suite.run(`${suite.service()}/stop`)).status).toBe("succeeded");

    const refused = await duplicate({ name: "stage" });

    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused)).toMatchObject({ code: "database_not_running", params: { service: "db" } });
    expect(findProject(db(), "stage")).toBeUndefined();

    const action = await duplicated({ name: "stage", data: "none" });
    expect(action.status).toBe("succeeded");
    expect(action.log).toContain("db was not running");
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
