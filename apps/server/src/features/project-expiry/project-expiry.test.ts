import type { ActionEntry, CapacityGateState, ProjectSummary } from "@opsifier/contract";
import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAs } from "../../core/actions";
import { actions } from "../../core/db/schema";
import {
  apiErrorOf,
  call,
  createTestContext,
  setupAdmin,
  TEST_ORIGIN,
  type TestContext,
} from "../../testing/harness";
import { requirementFor } from "../access/policy";
import { writeEnvironment } from "../pipeline/repo";
import { findProject } from "../projects/repo";
import { deleteRetainedVolume, findRetainedVolume, saveRetainedVolume } from "../retained-volumes/repo";
import { enqueueDeploy } from "../services/lifecycle";
import { findService, insertService, listServiceRecords, saveRuntimeUncertain } from "../services/repo";
import { appServiceSpec } from "../services/spec";
import { noteCapacityReading, READING_FRESH_MS } from "./capacity";
import { dropExpiry, saveExpiry } from "./repo";
import { sweepExpiries } from "./service";
import { expiryOf } from "./view";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

let context: TestContext;
let cookie: string;

beforeEach(async () => {
  context = await createTestContext();
  cookie = await setupAdmin(context.app);
});

afterEach(async () => {
  await context.close();
});

const api = <T = unknown>(path: string, method = "GET", body?: unknown) =>
  call<T>(context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });

const inFromNow = (ms: number) => new Date(context.deps.now() + ms).toISOString();

/** Read from the database: a session does not outlive the hours these tests skip. */
const expiryNow = (name: string) => {
  const project = findProject(context.deps.db, name);
  return project === undefined ? undefined : expiryOf(project, context.deps.now());
};

const typesIn = (project: string) =>
  context.deps.db
    .select({ type: actions.type, projectName: actions.projectName })
    .from(actions)
    .all()
    .filter((row) => row.projectName === project)
    .map((row) => row.type);

const titlesOf = (type: string) =>
  context.deps.db
    .select({ title: actions.title })
    .from(actions)
    .where(eq(actions.type, type))
    .all()
    .map(({ title }) => title);

async function settle(): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const active = context.deps.db
      .select({ id: actions.id })
      .from(actions)
      .where(inArray(actions.status, ["queued", "running"]))
      .all();
    if (active.length === 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Actions did not finish");
}

/** Passes until nothing more happens, as the minute timer would over a few minutes. */
async function sweepUntilSettled(passes = 6): Promise<void> {
  for (let pass = 0; pass < passes; pass += 1) {
    await sweepExpiries(context.deps);
    await settle();
  }
}

function addService(project: string, name: string): void {
  insertService(
    context.deps.db,
    project,
    name,
    "app",
    appServiceSpec.parse({}),
    new Date(context.deps.now()),
  );
}

describe("setting an expiry date", () => {
  beforeEach(async () => {
    await api("/projects", "POST", { name: "preview" });
  });

  it("makes a project ephemeral, and shows when and how it goes", async () => {
    const expiresAt = inFromNow(3 * DAY);

    const result = await api<ProjectSummary>("/projects/preview/expiry", "PUT", {
      expiresAt,
      deleteVolumes: true,
    });

    expect(result.status).toBe(200);
    expect(result.body.expiry).toEqual({
      expiresAt,
      deleteVolumes: true,
      warnedAt: null,
      removing: false,
      blocked: null,
    });
    expect((await api<ProjectSummary>("/projects/preview")).body.expiry?.expiresAt).toBe(expiresAt);
  });

  it("keeps volumes unless told otherwise", async () => {
    const result = await api<ProjectSummary>("/projects/preview/expiry", "PUT", {
      expiresAt: inFromNow(DAY),
    });

    expect(result.body.expiry?.deleteVolumes).toBe(false);
  });

  it("refuses a date that has gone by, or one too close or too far to mean anything", async () => {
    for (const expiresAt of [inFromNow(-HOUR), inFromNow(60_000), inFromNow(400 * DAY)]) {
      const result = await api("/projects/preview/expiry", "PUT", { expiresAt });
      expect(result.status).toBe(400);
      expect(apiErrorOf(result).fields).toHaveProperty("expiresAt");
    }
    expect((await api<ProjectSummary>("/projects/preview")).body.expiry).toBeNull();
  });

  it("makes a project stay again", async () => {
    await api("/projects/preview/expiry", "PUT", { expiresAt: inFromNow(DAY) });

    const result = await api<ProjectSummary>("/projects/preview/expiry", "DELETE");

    expect(result.status).toBe(200);
    expect(result.body.expiry).toBeNull();
    expect((await api("/projects/preview/expiry", "DELETE")).status).toBe(409);
  });

  it("can be given when the project is created", async () => {
    const expiresAt = inFromNow(7 * DAY);

    const result = await api<ProjectSummary>("/projects", "POST", {
      name: "review-42",
      expiry: { expiresAt },
    });

    expect(result.status).toBe(201);
    expect(result.body.expiry).toMatchObject({ expiresAt, deleteVolumes: false });
  });

  it("leaves nothing behind when the date of a new project is refused", async () => {
    const result = await api("/projects", "POST", {
      name: "review-43",
      expiry: { expiresAt: inFromNow(-DAY) },
    });

    expect(result.status).toBe(400);
    expect(findProject(context.deps.db, "review-43")).toBeUndefined();
    expect(await context.docker.inspectNetwork("opsifier-review-43")).toBeNull();
  });

  it("records who set it", async () => {
    await api("/projects/preview/expiry", "PUT", { expiresAt: inFromNow(DAY) });
    const { body } = await api<{ items: ActionEntry[] }>("/actions?projectName=preview");

    expect(body.items.map((item) => item.type)).toContain("project.expiry");
  });
});

describe("who may set it", () => {
  it("takes an administrator, as deleting the project does; anyone who sees the project sees the date", () => {
    for (const method of ["PUT", "DELETE"]) {
      expect(requirementFor(method, "/api/v1/projects/shop/expiry")).toMatchObject({
        kind: "project",
        level: "admin",
      });
    }
    expect(requirementFor("GET", "/api/v1/projects/shop")).toMatchObject({ level: "viewer" });
    expect(requirementFor("GET", "/api/v1/server/capacity-gate")).toEqual({ kind: "admin", session: true });
  });
});

describe("when the date comes near", () => {
  it("warns once, a day ahead", async () => {
    await api("/projects", "POST", { name: "preview", expiry: { expiresAt: inFromNow(3 * DAY) } });

    await sweepExpiries(context.deps);
    expect(expiryNow("preview")?.warnedAt).toBeNull();

    context.advance(2 * DAY + HOUR);
    await sweepExpiries(context.deps);
    const warnedAt = expiryNow("preview")?.warnedAt;
    expect(warnedAt).toBe(new Date(context.deps.now()).toISOString());

    context.advance(HOUR);
    await sweepExpiries(context.deps);
    expect(expiryNow("preview")?.warnedAt).toBe(warnedAt);
  });

  it("doesn't warn of a date that removes nothing, and does as soon as it would", async () => {
    await api("/projects", "POST", { name: "preview", expiry: { expiresAt: inFromNow(2 * HOUR) } });
    addService("preview", "web");
    const web = "/projects/preview/pipeline/services/web";
    expect((await api(web, "PUT", { environment: "production" })).status).toBe(200);
    await sweepExpiries(context.deps);
    expect(expiryNow("preview")?.warnedAt).toBeNull();

    expect((await api(web, "PUT", { environment: "staging" })).status).toBe(200);
    await sweepExpiries(context.deps);
    expect(expiryNow("preview")?.warnedAt).toBe(new Date(context.deps.now()).toISOString());
  });

  it("starts over when the date moves", async () => {
    await api("/projects", "POST", { name: "preview", expiry: { expiresAt: inFromNow(2 * HOUR) } });
    await sweepExpiries(context.deps);

    const moved = await api<ProjectSummary>("/projects/preview/expiry", "PUT", {
      expiresAt: inFromNow(5 * DAY),
    });

    expect(moved.body.expiry?.warnedAt).toBeNull();
  });
});

describe("when the date has come", () => {
  it("removes the services one by one, then the project", async () => {
    await api("/projects", "POST", { name: "preview", expiry: { expiresAt: inFromNow(HOUR) } });
    addService("preview", "web");
    addService("preview", "worker");

    context.advance(2 * HOUR);
    expect(expiryNow("preview")?.removing).toBe(true);
    await sweepUntilSettled();

    expect(findService(context.deps.db, "preview", "web")).toBeUndefined();
    expect(findService(context.deps.db, "preview", "worker")).toBeUndefined();
    expect(findProject(context.deps.db, "preview")).toBeUndefined();
    const types = typesIn("preview");
    expect(types.filter((type) => type === "service.destroy")).toHaveLength(2);
    expect(types).toContain("project.destroy");
  });

  it("removes a service whose last deployment left it uncertain too", async () => {
    await api("/projects", "POST", { name: "preview", expiry: { expiresAt: inFromNow(HOUR) } });
    addService("preview", "web");
    saveRuntimeUncertain(context.deps.db, "preview", "web", { reason: "restore_failed", actionId: "gone" });

    context.advance(2 * HOUR);
    await sweepUntilSettled();

    expect(findProject(context.deps.db, "preview")).toBeUndefined();
  });

  // What programs do is stopped in a sandbox alone, which is made for them to try things in.
  it.each([
    ["a person", { origin: "session", actorEmail: "somebody@example.com" }],
    ["a program", { origin: "api_key", detail: "deployer" }],
  ] as const)("waits for the end of what %s does there", async (_, source) => {
    await api("/projects", "POST", { name: "preview", expiry: { expiresAt: inFromNow(HOUR) } });
    addService("preview", "web");
    let finish = () => {};
    const { id } = runAs(source, () =>
      context.deps.actions.enqueue({
        type: "service.script",
        title: "Work",
        projectName: "preview",
        serviceName: "web",
        run: () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      }),
    );
    const status = () => context.deps.db.select().from(actions).where(eq(actions.id, id)).get()?.status;

    context.advance(2 * HOUR);
    for (let pass = 0; pass < 3; pass += 1) {
      await sweepExpiries(context.deps);
    }
    expect(status()).toBe("running");
    expect(findService(context.deps.db, "preview", "web")).toBeDefined();

    finish();
    await sweepUntilSettled();
    expect(status()).toBe("succeeded");
    expect(findProject(context.deps.db, "preview")).toBeUndefined();
  });

  it("leaves projects that stay, and ephemeral ones whose date has not come, alone", async () => {
    await api("/projects", "POST", { name: "production" });
    await api("/projects", "POST", { name: "later", expiry: { expiresAt: inFromNow(10 * DAY) } });
    addService("production", "web");
    addService("later", "web");

    context.advance(2 * DAY);
    await sweepUntilSettled(2);

    expect(findService(context.deps.db, "production", "web")).toBeDefined();
    expect(findService(context.deps.db, "later", "web")).toBeDefined();
  });

  it("keeps the volumes its services kept, unless asked to delete them", async () => {
    await api("/projects", "POST", { name: "keeps", expiry: { expiresAt: inFromNow(HOUR) } });
    await api("/projects", "POST", {
      name: "drops",
      expiry: { expiresAt: inFromNow(HOUR), deleteVolumes: true },
    });
    for (const project of ["keeps", "drops"]) {
      saveRetainedVolume(context.deps, {
        name: `${project}_db_data`,
        projectName: project,
        serviceName: "db",
        kind: "database",
        retainedAt: new Date(context.deps.now()),
      });
    }

    context.advance(2 * HOUR);
    await sweepUntilSettled();

    expect(findProject(context.deps.db, "keeps")).toBeUndefined();
    expect(findRetainedVolume(context.deps.db, "keeps_db_data")).toBeDefined();
    expect(findProject(context.deps.db, "drops")).toBeUndefined();
    expect(findRetainedVolume(context.deps.db, "drops_db_data")).toBeUndefined();
  });

  it("never deletes a volume kept by an earlier project of the same name", async () => {
    saveRetainedVolume(context.deps, {
      name: "preview_old_data",
      projectName: "preview",
      serviceName: "old",
      kind: "app",
      retainedAt: new Date(context.deps.now() - DAY),
    });
    await api("/projects", "POST", {
      name: "preview",
      expiry: { expiresAt: inFromNow(HOUR), deleteVolumes: true },
    });

    context.advance(2 * HOUR);
    await sweepUntilSettled();

    expect(findProject(context.deps.db, "preview")).toBeUndefined();
    expect(findRetainedVolume(context.deps.db, "preview_old_data")).toBeDefined();
  });

  it("makes a project stay when something there is in production by then, whoever gave the date", async () => {
    const expiry = { expiresAt: inFromNow(HOUR), deleteVolumes: true };
    await api("/projects", "POST", { name: "preview", expiry });
    addService("preview", "web");
    addService("preview", "worker");
    const said = await api("/projects/preview/pipeline/services/web", "PUT", { environment: "production" });
    expect(said.status).toBe(200);

    context.advance(2 * HOUR);
    await sweepUntilSettled(2);

    const isWhole = () => {
      expect(listServiceRecords(context.deps.db, "preview")).toHaveLength(2);
      expect(typesIn("preview")).not.toContain("service.destroy");
      expect(expiryNow("preview")).toBeNull();
    };
    isWhole();
    expect(titlesOf("project.expiry")).toEqual(["Keep preview past its date: web is in production"]);

    // Nothing is left waiting for the day when nothing there is in production any more.
    const serviceId = findService(context.deps.db, "preview", "web")?.id ?? "";
    const now = new Date(context.deps.now());
    writeEnvironment(context.deps.db, { serviceId, projectName: "preview" }, "staging", null, now);
    await sweepUntilSettled(2);
    isWhole();
  });

  it("leaves the date somebody gives while it looks at another one", async () => {
    const expiresAt = new Date(context.deps.now() + HOUR);
    const later = new Date(context.deps.now() + 5 * DAY);
    await api("/projects", "POST", { name: "preview", expiry: { expiresAt: expiresAt.toISOString() } });
    saveExpiry(context.deps.db, "preview", { expiresAt: later, deleteVolumes: false }, expiresAt);

    expect(dropExpiry(context.deps.db, "preview", expiresAt, expiresAt)).toBe(false);
    expect(expiryNow("preview")?.expiresAt).toBe(later.toISOString());
    expect(dropExpiry(context.deps.db, "preview", later, expiresAt)).toBe(true);
    expect(expiryNow("preview")).toBeNull();
  });

  it("deletes no data that something in production left behind, whoever gave the date", async () => {
    const expiry = { expiresAt: inFromNow(HOUR), deleteVolumes: true };
    await api("/projects", "POST", { name: "preview", expiry });
    addService("preview", "db");
    const service = "/projects/preview/pipeline/services/db";
    expect((await api(service, "PUT", { environment: "production" })).status).toBe(200);
    saveRetainedVolume(context.deps, {
      name: "preview_db_data",
      projectName: "preview",
      serviceName: "db",
      kind: "app",
      retainedAt: new Date(context.deps.now()),
    });
    // Somebody deleted it, or it is in production no more: its data was all the same.
    await api(service, "PUT", { environment: null });

    context.advance(2 * HOUR);
    await sweepUntilSettled();

    expect(findService(context.deps.db, "preview", "db")).toBeUndefined();
    expect(findRetainedVolume(context.deps.db, "preview_db_data")).toBeDefined();
    expect(expiryNow("preview")?.blocked).toBe(
      "preview_db_data holds what db left behind, which was in production: no date deletes it. Delete it yourself, or make the project stay.",
    );

    deleteRetainedVolume(context.deps.db, "preview_db_data");
    await sweepUntilSettled();
    expect(findProject(context.deps.db, "preview")).toBeUndefined();
  });

  it("stops removing once the project is made to stay", async () => {
    await api("/projects", "POST", { name: "preview", expiry: { expiresAt: inFromNow(HOUR) } });
    addService("preview", "web");
    context.advance(2 * HOUR);
    await api("/projects/preview/expiry", "DELETE");

    await sweepUntilSettled(2);

    expect(findService(context.deps.db, "preview", "web")).toBeDefined();
  });
});

describe("the capacity gate", () => {
  const pressure = (memoryPercent: number, at = context.deps.now()) =>
    noteCapacityReading(context.deps, { at, memoryPercent, cpuPercent: 10, diskPercent: 10 });

  it("holds back a new ephemeral project while the server is under pressure", async () => {
    pressure(95);

    const result = await api("/projects", "POST", { name: "preview", expiry: { expiresAt: inFromNow(DAY) } });

    expect(result.status).toBe(409);
    expect(apiErrorOf(result).code).toBe("capacity_exceeded");
    expect(apiErrorOf(result).message).toContain("memory at 95% (limit 80%)");
    expect(apiErrorOf(result).params).toEqual({
      memory: "95%",
      memoryLimit: "80%",
      cpu: "10%",
      cpuLimit: "80%",
      disk: "10%",
      diskLimit: "80%",
    });
    expect(findProject(context.deps.db, "preview")).toBeUndefined();
  });

  it("never holds back a project that stays", async () => {
    pressure(95);

    expect((await api("/projects", "POST", { name: "production" })).status).toBe(201);
  });

  it("holds back deployments in an ephemeral project only", async () => {
    await api("/projects", "POST", { name: "preview", expiry: { expiresAt: inFromNow(DAY) } });
    await api("/projects", "POST", { name: "production" });
    addService("preview", "web");
    addService("production", "web");
    pressure(95);

    expect(() =>
      enqueueDeploy(context.deps, { projectName: "preview", serviceName: "web" }, undefined),
    ).toThrow(/under pressure/);
    expect(() =>
      enqueueDeploy(context.deps, { projectName: "production", serviceName: "web" }, undefined),
    ).toThrow(/source/);
  });

  it("makes no database it would refuse to deploy, alone or with a box", async () => {
    await api("/projects", "POST", { name: "preview", expiry: { expiresAt: inFromNow(DAY) } });
    pressure(95);

    const refused = [
      await api("/projects/preview/databases", "POST", { name: "db", engine: "postgres" }),
      await api("/projects/preview/box", "POST", {
        name: "dev",
        database: { name: "db", engine: "postgres" },
      }),
    ];

    expect(refused.map((result) => apiErrorOf(result).code)).toEqual([
      "capacity_exceeded",
      "capacity_exceeded",
    ]);
    expect(listServiceRecords(context.deps.db, "preview")).toEqual([]);
    // A box on its own is only settings until someone deploys it.
    expect((await api("/projects/preview/box", "POST", { name: "dev" })).status).toBe(201);
  });

  it("holds nothing back when the figures are stale, or the gate is off", async () => {
    pressure(95, context.deps.now() - READING_FRESH_MS - 1);
    expect(
      (await api("/projects", "POST", { name: "a", expiry: { expiresAt: inFromNow(DAY) } })).status,
    ).toBe(201);

    pressure(95);
    const saved = await api<CapacityGateState>("/server/capacity-gate", "PUT", {
      enabled: false,
      memoryPercent: 80,
      cpuPercent: 80,
      diskPercent: 80,
    });
    expect(saved.body.refusal).toBeNull();
    expect(
      (await api("/projects", "POST", { name: "b", expiry: { expiresAt: inFromNow(DAY) } })).status,
    ).toBe(201);
  });

  it("reports its limits, its figures and what it would refuse", async () => {
    pressure(50);
    const before = await api<CapacityGateState>("/server/capacity-gate");
    expect(before.body).toMatchObject({
      settings: { enabled: true, memoryPercent: 80, cpuPercent: 80, diskPercent: 80 },
      readings: { memoryPercent: 50 },
      refusal: null,
    });

    const after = await api<CapacityGateState>("/server/capacity-gate", "PUT", {
      enabled: true,
      memoryPercent: 40,
      cpuPercent: 90,
      diskPercent: 90,
    });
    expect(after.body.refusal).toContain("memory at 50% (limit 40%)");
    expect(
      (
        await api("/server/capacity-gate", "PUT", {
          enabled: true,
          memoryPercent: 5,
          cpuPercent: 90,
          diskPercent: 90,
        })
      ).status,
    ).toBe(400);
  });
});
