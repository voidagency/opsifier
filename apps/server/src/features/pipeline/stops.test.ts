import type {
  ActionEntry,
  CheckedDeploysDocument,
  DryRunAnswer,
  ProjectPipeline,
  ServiceDetail,
} from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pipelineRequests } from "../../core/db/schema";
import { DockerDriverError, type ExecOptions, FakeDriver } from "../../core/docker";
import {
  apiErrorOf,
  call,
  createTestContext,
  setupAdmin,
  TEST_ORIGIN,
  type TestContext,
} from "../../testing/harness";
import { fakeEngine } from "../backups/testing";
import * as notifications from "../notifications/service";
import { savePanelDomain } from "../server/settings";
import { busy, Callers, heldInPlace, hoursAround, refusalOf, type Send } from "./testing";

const WEB = "/projects/shop/services/web";
const CHECKED = `${WEB}/checked-deploys`;
const OLD = "nginx:1.26";
const NEW = "nginx:1.27";
/** The simulation shows an error on every page of a site that runs it. */
const BROKEN = "nginx:broken";

let context: TestContext;
let panel: Callers;
let courier: Send;

const setImage = (image: string, service = "web") =>
  panel.must("PUT", `/projects/shop/services/${service}/source`, { image });
const deployBy = (send: Send) => send<ActionEntry>("POST", CHECKED, {});
const revertBy = (send: Send, id: string) =>
  send<ActionEntry>("POST", `${CHECKED}/${id}/revert`, { confirm: "web" });
const newest = async () => (await panel.must<CheckedDeploysDocument>("GET", CHECKED)).items[0];
const stop = async () => (await panel.pipeline()).stop;

beforeEach(async () => {
  context = await createTestContext();
  panel = new Callers(context.app, await setupAdmin(context.app));
  await panel.serverStages();
  await panel.must("POST", "/projects", { name: "shop" });
  await panel.deployed("web", OLD);
  await panel.turn(true);
  await panel.turnProject(true);
  await panel.declare("web", "staging");
  courier = await panel.pipelineKey();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
});

describe("a version that is taken back", () => {
  it("stops the pipelines of the project when one of them had put it in place", async () => {
    const told = vi.spyOn(notifications, "emitEvent");
    const news = () =>
      told.mock.calls.flatMap(([, event]) => (event.name === "pipelineStopped" ? [event] : []));
    await savePanelDomain(context.deps, { customDomain: "panel.example.com", serveOnIp: true }, undefined);
    await setImage(BROKEN);
    const { id, status } = await panel.done(CHECKED, {}, courier);
    expect([status, (await newest())?.status]).toEqual(["failed", "reverted"]);

    expect(await stop()).toEqual({
      reason: "reverted",
      serviceName: "web",
      actionId: id,
      at: expect.any(String),
    });
    expect(await panel.pipeline()).toMatchObject({ on: true, services: [{ refusals: ["automation_off"] }] });
    const refused = await deployBy(courier);
    expect([refused.status, apiErrorOf(refused).code]).toEqual([409, "automation_off"]);
    expect(apiErrorOf(refused).message).toContain("stopped in shop since a version was taken back there");
    expect(await panel.activity("pipeline.stop")).toMatchObject([
      { origin: "system", projectName: "shop", serviceName: "web", status: "succeeded" },
    ]);

    await vi.waitFor(() => expect(news()).toHaveLength(1));
    expect(news()[0]).toMatchObject({
      title: "Delivery pipelines are stopped in shop",
      body: expect.stringMatching(
        /^web: a version it had put in place did not hold and was taken back\.\n.+ https:\/\/panel\.example\.com\/projects\/shop\/settings$/,
      ),
    });

    // Building goes the same way: nothing goes on until somebody has looked.
    await panel.turnProject(true);
    expect(await stop()).toBeNull();
    await setImage(NEW);
    expect((await panel.done(CHECKED, {}, courier)).status).toBe("succeeded");
    expect(await stop()).toBeNull();
  });

  it("stops them too when it could not be taken back to the end", async () => {
    await setImage(BROKEN);
    const update = context.docker.updateService.bind(context.docker);
    const old = await context.docker.inspectImage(OLD);
    vi.spyOn(context.docker, "updateService").mockImplementation(async (name, spec, options) => {
      if (spec.TaskTemplate.ContainerSpec.Image === old?.id) {
        throw new DockerDriverError("no space left on device", 500);
      }
      return update(name, spec, options);
    });
    const { id } = await panel.done(CHECKED, {}, courier);
    expect((await newest())?.status).toBe("stuck");
    expect(await stop()).toMatchObject({ reason: "stuck", actionId: id });
  });

  it("lets a pipeline go on when nothing was put in place at all", async () => {
    // Its only page is broken from the start: there is nothing to compare with.
    await setImage(BROKEN);
    await panel.done(`${WEB}/deploy`);
    await setImage(NEW);
    const { status } = await panel.done(CHECKED, {}, courier);
    expect([status, (await newest())?.status]).toEqual(["failed", "failed"]);
    expect(await stop()).toBeNull();
    expect(await panel.refusals("web")).toEqual([]);
  });

  it("stops them as soon as a pipeline asks for it, and is taken back all the same", async () => {
    await setImage(NEW);
    const { id } = await panel.done(CHECKED, {}, courier);
    const asked = await revertBy(courier, id);
    expect(asked.status).toBe(202);
    expect(await stop()).toMatchObject({ reason: "asked", serviceName: "web", actionId: asked.body.id });
    expect((await panel.ended(asked.body.id)).status).toBe("succeeded");
    expect((await newest())?.status).toBe("reverted");
    expect(await refusalOf(deployBy(courier))).toEqual([409, "automation_off"]);
    expect(await refusalOf(revertBy(courier, id))).toEqual([409, "automation_off"]);
  });

  /** A pipeline has a version taken back, and somebody who has read that turns them on again before the end. */
  async function turnedOnMeanwhile({ fails = false } = {}) {
    await setImage(NEW);
    const { id } = await panel.done(CHECKED, {}, courier);
    let goOn = () => {};
    const gate = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    let isHeld = false;
    const update = context.docker.updateService.bind(context.docker);
    vi.spyOn(context.docker, "updateService").mockImplementation(async (...args) => {
      isHeld = true;
      await gate;
      if (fails) {
        throw new DockerDriverError("no space left on device", 500);
      }
      return update(...args);
    });
    const back = await revertBy(courier, id);
    expect(await stop()).toMatchObject({ reason: "asked" });
    await vi.waitFor(() => expect(isHeld).toBe(true));
    context.advance(1000);
    await panel.turnProject(true);
    expect(await stop()).toBeNull();
    return { id: back.body.id, goOn };
  }

  it("stops them again when it does not go to the end, whoever turned them on meanwhile", async () => {
    const { id, goOn } = await turnedOnMeanwhile({ fails: true });
    goOn();
    expect((await panel.ended(id)).status).toBe("failed");
    await vi.waitFor(async () => expect(await stop()).toMatchObject({ reason: "stuck", actionId: id }));
    expect(await refusalOf(deployBy(courier))).toEqual([409, "automation_off"]);
  });

  it("stops them again when the panel stops in the middle, whoever turned them on meanwhile", async () => {
    const { id, goOn } = await turnedOnMeanwhile();
    const next = await context.restart();
    goOn();
    const { body } = await call<ProjectPipeline>(next.app, "/api/v1/projects/shop/pipeline", {
      cookie: panel.cookie,
      origin: TEST_ORIGIN,
    });
    expect(body.stop).toMatchObject({ actionId: id });
  });

  it("leaves them on when somebody who knew of it turned them on again before the end", async () => {
    const { id, goOn } = await turnedOnMeanwhile();
    goOn();
    expect((await panel.ended(id)).status).toBe("succeeded");
    const outcomes = () =>
      context.deps.db
        .select({ kind: pipelineRequests.kind, outcome: pipelineRequests.outcome })
        .from(pipelineRequests)
        .all();
    await vi.waitFor(() => expect(outcomes()).toContainEqual({ kind: "revert", outcome: "reverted" }));
    expect(await stop()).toBeNull();
    expect((await deployBy(courier)).status).toBe(202);
  });

  it("stops them when a person asks for it, whichever way they go back", async () => {
    await setImage(NEW);
    const { id } = await panel.done(CHECKED, {}, courier);
    const undone = await revertBy(panel.person, id);
    await panel.ended(undone.body.id);
    expect(await stop()).toMatchObject({ reason: "asked", actionId: undone.body.id });

    await panel.turnProject(true);
    const back = await panel.done(`${WEB}/releases/2/rollback`, { confirm: "web" });
    expect(back.status).toBe("succeeded");
    expect(await stop()).toMatchObject({ reason: "asked", actionId: back.id });
  });

  it("stops nothing where no pipeline acts, nor on a service that is not theirs", async () => {
    await panel.declare("web", null);
    await setImage(NEW);
    await panel.done(`${WEB}/deploy`);
    expect((await panel.done(`${WEB}/releases/1/rollback`, { confirm: "web" })).status).toBe("succeeded");
    expect(await stop()).toBeNull();

    await panel.declare("web", "staging");
    await panel.turnProject(false);
    expect((await panel.done(`${WEB}/releases/2/rollback`, { confirm: "web" })).status).toBe("succeeded");
    await panel.turnProject(true);
    expect(await stop()).toBeNull();
  });

  it.each([
    ["is turned on once more", [true]],
    ["is turned off, then on again", [false, true]],
  ])("stops them all the same when their switch %s meanwhile", async (_, switches) => {
    const held = heldInPlace(context);
    await setImage(BROKEN);
    const asked = await deployBy(courier);
    await held.inPlace();
    for (const on of switches) {
      await panel.turnProject(on);
    }
    held.release();
    await panel.ended(asked.body.id);
    expect(await stop()).toMatchObject({ reason: "reverted", actionId: asked.body.id });
  });

  it("is told to whoever comes to turn them on again, when they were off by then", async () => {
    const held = heldInPlace(context);
    await setImage(BROKEN);
    const asked = await deployBy(courier);
    await held.inPlace();
    await panel.turnProject(false);
    held.release();
    await panel.ended(asked.body.id);
    expect(await panel.pipeline()).toMatchObject({ on: false, stop: { reason: "reverted" } });
    // Turned off again, that stays there: nobody has said that they looked.
    await panel.turnProject(false);
    expect(await stop()).toMatchObject({ reason: "reverted" });
    await panel.turnProject(true);
    expect(await stop()).toBeNull();
  });

  it("stops them however long the panel took to accept it", async () => {
    const held = heldInPlace(context);
    await setImage(BROKEN);
    const inspect = context.docker.inspectImage.bind(context.docker);
    let isSlow = true;
    vi.spyOn(context.docker, "inspectImage").mockImplementation(async (name) => {
      if (isSlow && context.deps.db.select().from(pipelineRequests).all().length > 0) {
        isSlow = false;
        context.advance(61_000);
        // Somebody looks at the page of the project meanwhile.
        expect(await panel.pipeline()).toMatchObject({ stop: null });
      }
      return inspect(name);
    });
    const asked = await deployBy(courier);
    expect([asked.status, isSlow]).toEqual([202, false]);
    await held.inPlace();
    held.release();
    await panel.ended(asked.body.id);
    expect(await stop()).toMatchObject({ reason: "reverted", actionId: asked.body.id });
  });

  it("stops them when a person went to take one back and could not, not when they thought better of it", async () => {
    await setImage(NEW);
    const { id } = await panel.done(CHECKED, {}, courier);
    const release = busy(context);
    const { body: waiting } = await revertBy(panel.person, id);
    await panel.must("POST", `/actions/${waiting.id}/cancel`);
    release();
    expect((await panel.ended(waiting.id)).status).toBe("cancelled");
    expect(await stop()).toBeNull();

    vi.spyOn(context.docker, "updateService").mockRejectedValue(
      new DockerDriverError("no space left on device", 500),
    );
    const { body: asked } = await revertBy(panel.person, id);
    expect((await panel.ended(asked.id)).status).toBe("failed");
    expect(await stop()).toMatchObject({ reason: "asked", actionId: asked.id });
  });

  it("does not stop what is asked while people are at work: it waits for them to be gone", async () => {
    await setImage(NEW);
    const { id } = await panel.done(CHECKED, {}, courier);
    await panel.turn(true, hoursAround(context.deps.now()));
    expect(await refusalOf(revertBy(courier, id))).toEqual([409, "quiet_hours"]);
    expect(await stop()).toBeNull();
    expect((await panel.ended((await revertBy(panel.person, id)).body.id)).status).toBe("succeeded");
  });
});

describe("several deployments in one project", () => {
  const WORKER = "/projects/shop/services/worker";
  const deployWorker = (send: Send) => send<ActionEntry>("POST", `${WORKER}/checked-deploys`, {});

  beforeEach(async () => {
    await panel.deployed("worker", OLD);
    await panel.declare("worker", "staging");
    await setImage(NEW, "worker");
  });

  it("are done one at a time by pipelines, so that the end of one is known before the next", async () => {
    const held = heldInPlace(context);
    await setImage(BROKEN);
    const asked = await deployBy(courier);
    await held.inPlace();
    const second = await deployWorker(courier);
    expect([second.status, apiErrorOf(second)]).toEqual([
      409,
      expect.objectContaining({
        code: "deployment_under_way",
        message: expect.stringContaining("shop/web is being deployed"),
        params: { service: "shop/web", action: asked.body.id },
      }),
    ]);
    expect(await panel.refusals("worker")).toEqual(["deployment_under_way"]);
    // People see to it themselves.
    expect((await panel.done(`${WORKER}/deploy`)).status).toBe("succeeded");

    held.release();
    await panel.ended(asked.body.id);
    expect(await stop()).toMatchObject({ reason: "reverted", serviceName: "web" });
    expect(await refusalOf(deployWorker(courier))).toEqual([409, "automation_off"]);
  });

  it("are not both begun when they are asked for in the same instant", async () => {
    const answers = await Promise.all([deployBy(courier), deployWorker(courier), deployBy(courier)]);
    expect(answers.map(({ status }) => status).sort()).toEqual([202, 409, 409]);
    const refused = answers.filter(({ status }) => status === 409);
    expect(new Set(refused.map((answer) => apiErrorOf(answer).code))).toEqual(
      new Set(["deployment_under_way"]),
    );
    const [first] = answers.filter(({ status }) => status === 202);
    expect((await panel.ended(first?.body.id ?? "")).status).toBe("succeeded");
    expect((await panel.done(`${WORKER}/checked-deploys`, {}, courier)).status).toBe("succeeded");
  });

  it("wait for those of people too, but for what is in production", async () => {
    const release = busy(context, "worker", "service.deploy");
    expect(await refusalOf(deployBy(courier))).toEqual([409, "deployment_under_way"]);
    await panel.declare("worker", "production");
    expect((await panel.done(CHECKED, {}, courier)).status).toBe("succeeded");
    release();
  });
});

describe("a panel that stops in the middle", () => {
  it("does not let a pipeline go on from what nobody knows the worth of", async () => {
    const held = heldInPlace(context);
    await setImage(NEW);
    const asked = await deployBy(courier);
    expect(asked.status).toBe(202);
    await held.inPlace();

    const next = await context.restart();
    held.release();
    const { body } = await call<ProjectPipeline>(next.app, "/api/v1/projects/shop/pipeline", {
      cookie: panel.cookie,
      origin: TEST_ORIGIN,
    });
    expect(body.stop).toMatchObject({ reason: "interrupted", actionId: asked.body.id });
    expect(next.deps.db.select().from(pipelineRequests).all()).toMatchObject([
      { actionId: asked.body.id, outcome: "interrupted", tokenName: "courier", kind: "deploy" },
    ]);
  });

  it("finds what it had begun without having been able to say so", async () => {
    await setImage(BROKEN);
    const { id } = await panel.done(CHECKED, {}, courier);
    // As if it had stopped between the two: the request is there, and not what became of it.
    await panel.turnProject(true);
    const { db } = context.deps;
    db.update(pipelineRequests)
      .set({ actionId: null, outcome: null, endedAt: null })
      .where(eq(pipelineRequests.actionId, id))
      .run();
    expect(await stop()).toMatchObject({ reason: "reverted", actionId: id });
  });
});

it("deploys what is judged by other sites beside one in production, which goes on meanwhile", async () => {
  await panel.deployed("front", OLD);
  await panel.deployed("live", OLD);
  await panel.must("PUT", `${CHECKED}/settings`, { databases: null, fronts: ["front"] });
  await panel.declare("front", "staging");
  await panel.declare("live", "production");
  await setImage(NEW);
  // The page, what is only tried and what is done for real say the same.
  expect(await panel.refusals("web")).toEqual([]);
  const tried = await courier<DryRunAnswer>("POST", CHECKED, { dryRun: true });
  expect([tried.status, tried.body.wouldRun, tried.body.reasons]).toEqual([200, true, []]);
  const held = heldInPlace(context);
  const asked = await deployBy(courier);
  expect(asked.status, JSON.stringify(asked.body)).toBe(202);
  await held.inPlace();
  // Nobody is kept from what is in production for the sake of a deployment in staging.
  const live = await panel.person<ActionEntry>("POST", "/projects/shop/services/live/restart");
  expect((await panel.ended(live.body.id)).status).toBe("succeeded");
  held.release();
  expect((await panel.ended(asked.body.id)).status).toBe("succeeded");
});

describe("a service that is deployed with one in production", () => {
  const env = "DATABASE_URL=postgres://app:secret@shop_db:5432/app";

  beforeEach(async () => {
    const { activeAction } = await panel.must<ServiceDetail>("POST", "/projects/shop/databases", {
      name: "db",
      engine: "postgres",
      databaseName: "app",
    });
    await panel.ended(activeAction?.id as string);
    fakeEngine(context, { databases: ["postgres", "app"], dump: "-- before the update\n" });
    const exec = vi.mocked(context.docker.execAttach);
    const database = exec.getMockImplementation() as (
      options: ExecOptions,
    ) => ReturnType<FakeDriver["execAttach"]>;
    exec.mockImplementation((asked) =>
      asked.service.startsWith("shop_db")
        ? database(asked)
        : FakeDriver.prototype.execAttach.call(context.docker, asked),
    );
    await panel.must("PUT", `${WEB}/environment`, { env });
    expect((await panel.done(`${WEB}/deploy`)).status).toBe("succeeded");
    await setImage(NEW);
  });

  it("is refused to a pipeline, and to any other key, when its database is", async () => {
    expect(await panel.refusals("web")).toEqual([]);
    await panel.declare("db", "production");
    expect(await panel.refusals("web")).toEqual(["tied_to_production"]);
    expect(await refusalOf(deployBy(courier))).toEqual([403, "tied_to_production"]);
    expect(await panel.activity("pipeline.refused")).toMatchObject([
      { title: "Refuse to deploy shop/web", origin: "api_key", originDetail: "courier" },
    ]);
    const key = await panel.newKey();
    expect(await refusalOf(deployBy(key))).toEqual([403, "tied_to_production"]);
    expect((await context.docker.inspectService("shop_db"))?.spec.Name).toBe("shop_db");
    // A person sees what goes with it, on the page where they ask for it.
    expect((await panel.done(CHECKED, {})).status).toBe("succeeded");
  });

  it("is refused when another service in production works in the same database", async () => {
    await panel.deployed("worker", OLD);
    await panel.must("PUT", "/projects/shop/services/worker/environment", { env });
    await panel.done("/projects/shop/services/worker/deploy");
    expect((await panel.done(CHECKED, {}, await panel.newKey())).status).toBe("succeeded");

    await panel.declare("worker", "production");
    expect(await panel.refusals("web")).toEqual(["tied_to_production"]);
    expect(await refusalOf(deployBy(courier))).toEqual([403, "tied_to_production"]);
  });

  it("is refused when nobody has said what its database is for, beside something in production", async () => {
    await panel.deployed("worker", OLD);
    const terminal = await panel.commandLine();
    expect((await panel.done(CHECKED, {}, terminal)).status).toBe("succeeded");

    await panel.declare("worker", "production");
    expect(await panel.refusals("web")).toEqual(["tied_to_production"]);
    expect(await refusalOf(deployBy(courier))).toEqual([403, "tied_to_production"]);
    expect(await refusalOf(deployBy(await panel.newKey()))).toEqual([403, "tied_to_production"]);
    expect(await refusalOf(deployBy(terminal))).toEqual([403, "browser_required"]);

    await panel.declare("db", "staging");
    expect(await panel.refusals("web")).toEqual([]);
    expect((await panel.done(CHECKED, {}, courier)).status).toBe("succeeded");
    expect((await panel.done(CHECKED, {}, terminal)).status).toBe("succeeded");
  });

  it("is refused when its turn comes, if that was said while it waited", async () => {
    const release = busy(context);
    const asked = await deployBy(courier);
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    await panel.declare("db", "production");
    release();
    const { status, error } = await panel.ended(asked.body.id);
    expect([status, error]).toEqual(["failed", expect.stringContaining("shop/db is in production")]);
    // Refused before it touched anything: the pipelines of the project are not stopped for that.
    expect(await stop()).toBeNull();
  });
});
