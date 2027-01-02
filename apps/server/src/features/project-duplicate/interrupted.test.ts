import { type ActionEntry, duplicateActionType } from "@opsifier/contract";
import { and, desc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { actions } from "../../core/db/schema";
import type { ServiceInfo } from "../../core/docker";
import { call, TEST_ORIGIN } from "../../testing/harness";
import { type FakeEngine, fakeEngine } from "../backups/testing";
import { type DatabaseTestContext, PROJECT, setupDatabaseTests } from "../databases/testing";
import { findProject } from "../projects/repo";
import { withReplicas } from "../services/lifecycle";
import { findService, saveServiceSpec } from "../services/repo";

/** A panel that stops while it copies a project, without a word or when it is asked to. */

let suite: DatabaseTestContext;
let engine: FakeEngine;

beforeEach(async () => {
  suite = await setupDatabaseTests();
  await suite.deployed({ engine: "postgres", databaseName: "app", user: "owner" });
  engine = fakeEngine(suite.context, { dump: "CREATE TABLE orders ();\n" });
  expect((await suite.run(`${suite.service()}/stop`)).status).toBe("succeeded");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await suite.close();
});

const db = () => suite.context.deps.db;
const specOf = (name = "db") => {
  const spec = findService(db(), PROJECT, name)?.spec;
  if (spec === undefined || spec.database === null) {
    throw new Error(`No database ${name}`);
  }
  return { ...spec, database: spec.database };
};
const runs = async (name = "shop_db") =>
  (await suite.context.docker.listTasks({ service: name })).some(
    ({ state, desiredState }) => state === "running" && desiredState === "running",
  );
/** The newest Action on the database, and what it says. */
const lastOnDatabase = (): ActionRow | undefined =>
  db()
    .select()
    .from(actions)
    .where(and(eq(actions.projectName, PROJECT), eq(actions.serviceName, "db")))
    .orderBy(desc(actions.seq))
    .limit(1)
    .get();
const rowOf = (id: string) => db().select().from(actions).where(eq(actions.id, id)).get() as ActionRow;
const logOf = async (deps: AppDeps, row: ActionRow | undefined) =>
  row === undefined ? "" : (await deps.actions.readLog(row)).log;

/** Asks for a copy, and waits until the database it woke up is being read. */
async function copyBeingRead(copy = "stage"): Promise<string> {
  engine.holdDumps = true;
  const accepted = await suite.api<ActionEntry>(`/projects/${PROJECT}/duplicate`, "POST", { name: copy });
  expect(accepted.status).toBe(202);
  await expect.poll(() => engine.held()).toBe(1);
  expect(await runs()).toBe(true);
  return accepted.body.id;
}

/** The panel again after a hard stop, once it has done what its start asks for. */
async function startedAgain(): Promise<AppDeps> {
  const { deps } = await suite.context.restart();
  await expect.poll(() => deps.actions.isIdle()).toBe(true);
  return deps;
}

describe("a database that a copy had run to read it, when the panel stops", () => {
  it("is stopped again at the next start, and its Activity says so", async () => {
    await copyBeingRead();

    const deps = await startedAgain();

    expect(await runs()).toBe(false);
    expect(specOf()).toMatchObject({ stopped: true, database: { awake: null } });
    const last = lastOnDatabase();
    expect(last).toMatchObject({
      type: "service.stop",
      title: "Stop again shop/db",
      status: "succeeded",
      origin: "system",
    });
    expect(await logOf(deps, last)).toContain("only for its data to be read");
  });

  it("is stopped when the panel went between its start and the note of it", async () => {
    await copyBeingRead();
    saveServiceSpec(db(), PROJECT, "db", { ...specOf(), stopped: true }, new Date());

    await startedAgain();

    expect(await runs()).toBe(false);
  });

  it("is left running once somebody asked for it, and its people are told", async () => {
    await copyBeingRead();
    // Waits behind the reading, and goes with the panel that had it in its queue.
    expect((await suite.api(`${suite.service()}/restart`, "POST")).status).toBe(202);

    await startedAgain();

    expect(await runs()).toBe(true);
    expect(specOf()).toMatchObject({ stopped: false, database: { awake: null } });
    expect(lastOnDatabase()).toMatchObject({
      title: "Stop again shop/db",
      status: "failed",
      error: expect.stringContaining("Restart shop/db"),
    });

    // From then on it is a database like any other, which no start of the panel stops.
    await startedAgain();
    expect(await runs()).toBe(true);
  });

  it("is left running for who asked to start it while it was read", async () => {
    await copyBeingRead();
    expect((await suite.api(`${suite.service()}/start`, "POST")).status).toBe(202);

    await startedAgain();

    expect(await runs()).toBe(true);
    expect(lastOnDatabase()?.error).toContain("Start shop/db");
  });

  it("is stopped when a stop is what was asked for last", async () => {
    await copyBeingRead();
    expect((await suite.api(`${suite.service()}/restart`, "POST")).status).toBe(202);
    expect((await suite.api(`${suite.service()}/stop`, "POST")).status).toBe(202);

    await startedAgain();

    expect(await runs()).toBe(false);
  });

  it("is left running when nobody can tell any more what it was started for", async () => {
    expect((await suite.run(`${suite.service()}/start`)).status).toBe("succeeded");
    const spec = specOf();
    saveServiceSpec(
      db(),
      PROJECT,
      "db",
      { ...spec, database: { ...spec.database, awake: { actionId: "forgotten" } } },
      new Date(),
    );

    await startedAgain();

    expect(await runs()).toBe(true);
    expect(specOf().database.awake).toBeNull();
    expect(lastOnDatabase()).toMatchObject({ title: "Stop again shop/db", status: "failed" });
  });

  it("needs nothing when it is down by then", async () => {
    await copyBeingRead();
    const { docker } = suite.context;
    const swarm = (await docker.inspectService("shop_db")) as ServiceInfo;
    await docker.updateService("shop_db", withReplicas(swarm.spec, 0));
    saveServiceSpec(db(), PROJECT, "db", { ...specOf(), stopped: true }, new Date());

    await startedAgain();

    expect(specOf().database.awake).toBeNull();
    expect(lastOnDatabase()?.type).toBe(duplicateActionType);
  });

  it("is read by a copy asked for at once, after it was stopped and not in the middle of it", async () => {
    await copyBeingRead();
    const next = await suite.context.restart();
    engine.holdDumps = false;

    const accepted = await call<ActionEntry>(next.app, `/api/v1/projects/${PROJECT}/duplicate`, {
      method: "POST",
      body: { name: "second" },
      cookie: suite.cookie,
      origin: TEST_ORIGIN,
    });
    expect(accepted.status).toBe(202);
    await expect.poll(() => next.deps.actions.isIdle()).toBe(true);

    expect(rowOf(accepted.body.id)).toMatchObject({ status: "succeeded", error: null });
    expect(await runs()).toBe(false);
  });

  it("is stopped by the panel itself when it is asked to end", async () => {
    const id = await copyBeingRead();
    const { actions: work } = suite.context.deps;

    await work.stop();

    expect(await runs()).toBe(false);
    expect(specOf()).toMatchObject({ stopped: true, database: { awake: null } });
    expect(rowOf(id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("stage is not complete"),
    });
  });
});

describe("a copy that the panel stopped in the middle of", () => {
  it("stays, and its Action says that it is not complete", async () => {
    const id = await copyBeingRead();

    const deps = await startedAgain();

    const row = rowOf(id);
    expect(row).toMatchObject({ status: "failed", phase: "copy-databases" });
    expect(row.error).toBe(
      "The panel restarted while this action was running. stage is not complete, and nothing in it was started. Delete it, then make the copy again.",
    );
    expect(await logOf(deps, row)).toContain("stage is not complete");
    expect(findProject(db(), "stage")).toBeDefined();
    expect(findService(db(), "stage", "db")).toBeDefined();
  });

  it("leaves no temporary server behind, on the volume it was filling", async () => {
    engine.holdImports = true;
    const accepted = await suite.api<ActionEntry>(`/projects/${PROJECT}/duplicate`, "POST", {
      name: "stage",
    });
    expect(accepted.status).toBe(202);
    await expect.poll(() => engine.held()).toBe(1);
    const temporary = async () =>
      (await suite.context.docker.listServices()).filter(({ spec }) =>
        spec.Name.startsWith("opsifier-restore-"),
      );
    expect(await temporary()).toHaveLength(1);

    await startedAgain();

    expect(await temporary()).toEqual([]);
    expect(rowOf(accepted.body.id).error).toContain("stage is not complete");
  });

  it("is not called incomplete once all of its data is in", async () => {
    const { body } = await suite.api<ActionEntry>(`/projects/${PROJECT}/duplicate`, "POST", {
      name: "stage",
    });
    expect((await suite.waitFor(body.id)).status).toBe("succeeded");
    db()
      .update(actions)
      .set({ status: "running", phase: "deploy-copy", finishedAt: null })
      .where(eq(actions.id, body.id))
      .run();

    await startedAgain();

    expect(rowOf(body.id).error).toBe(
      "The panel restarted while this action was running. stage is made, but may not all run: deploy what doesn't.",
    );
  });
});
