import type {
  ActionEntry,
  CheckedDeploysDocument,
  DeliveryEnvironment,
  PipelineSettings,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiErrorOf, createTestContext, setupAdmin, type TestContext } from "../../testing/harness";
import { seedProtection } from "../server-purpose/repo";
import { busy as busyOn, Callers, hoursAround, liveAt, refusalOf, type Send, versionOf } from "./testing";

const WEB = "/projects/shop/services/web";
const CHECKED = `${WEB}/checked-deploys`;
const OLD = "nginx:1.26";
const NEW = "nginx:1.27";
/** The simulation shows an error on every page of a site that runs it. */
const BROKEN = "nginx:broken";

let context: TestContext;
let panel: Callers;
/** The key of a delivery pipeline that may work in `shop`. */
let courier: Send;

const setImage = (image: string) => panel.must("PUT", `${WEB}/source`, { image });
const deployBy = (send: Send) => send<ActionEntry>("POST", CHECKED, {});
const running = () => versionOf(context, "shop_web", [OLD, NEW, BROKEN]);
const busy = (serviceName: string) => busyOn(context, serviceName);
const checkedCount = async () => (await panel.activity("service.checked-deploy")).length;

/** Lets pipelines act on this panel and in `shop`, where nothing says yet what `web` is for. */
async function allow(environment: DeliveryEnvironment | null = null): Promise<void> {
  await panel.turn(true);
  await panel.turnProject(true);
  await panel.declare("web", environment);
}

beforeEach(async () => {
  context = await createTestContext();
  panel = new Callers(context.app, await setupAdmin(context.app));
  await panel.serverStages();
  await panel.must("POST", "/projects", { name: "shop" });
  await panel.deployed("web", OLD);
  courier = await panel.pipelineKey();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
});

describe("a panel nobody has told anything about delivery pipelines", () => {
  it("lets none of them act, and says so", async () => {
    expect(await panel.must<PipelineSettings>("GET", "/pipeline")).toEqual({
      on: false,
      quietHours: null,
      quietNow: false,
      changedBy: null,
      changedAt: null,
      projects: [],
    });
    expect(await panel.pipeline()).toMatchObject({
      panelOn: false,
      on: false,
      stop: null,
      services: [
        { serviceName: "web", environment: null, refusals: ["environment_not_set", "automation_off"] },
      ],
    });
    expect(await refusalOf(deployBy(courier))).toEqual([403, "environment_not_set"]);
    expect(await checkedCount()).toBe(0);
  });

  it("changes nothing for people, nor for the keys there were", async () => {
    const key = await panel.newKey();
    await setImage(NEW);
    expect((await panel.done(CHECKED, {}, key)).status).toBe("succeeded");
    expect((await panel.done(`${WEB}/deploy`, undefined, key)).status).toBe("succeeded");
    expect((await panel.done(CHECKED, {})).status).toBe("succeeded");
    expect(await running()).toBe(NEW);
    expect(await panel.activity("pipeline.refused")).toEqual([]);
  });
});

describe("the key of a delivery pipeline and a service in production", () => {
  it("is refused when it asks, whatever is turned on", async () => {
    await allow("production");
    await setImage(NEW);
    const answer = await deployBy(courier);
    expect(answer.status).toBe(403);
    expect(apiErrorOf(answer)).toMatchObject({
      code: "production",
      message: expect.stringContaining("shop/web is in production"),
      params: { service: "shop/web" },
    });
    expect(await refusalOf(courier("POST", `${CHECKED}/anything/revert`, { confirm: "web" }))).toEqual([
      403,
      "production",
    ]);
    expect([await checkedCount(), await running()]).toEqual([0, OLD]);
    expect(await panel.refusals("web")).toEqual(["production"]);
  });

  it("is refused when its turn comes, if the service was put in production meanwhile", async () => {
    await allow("staging");
    await setImage(NEW);
    const release = busy("web");
    const asked = await deployBy(courier);
    expect(asked.status).toBe(202);
    await panel.declare("web", "production");
    release();
    const { status, error } = await panel.ended(asked.body.id);
    expect(status).toBe("failed");
    expect(error).toContain("shop/web is in production");
    expect(await running()).toBe(OLD);
    expect((await panel.must<CheckedDeploysDocument>("GET", CHECKED)).items).toEqual([]);
  });

  it("does not take a version back there either, one of its own included", async () => {
    await allow("staging");
    await setImage(NEW);
    const { id, status } = await panel.done(CHECKED, {}, courier);
    expect(status).toBe("succeeded");
    await panel.declare("web", "production");
    expect(await refusalOf(courier("POST", `${CHECKED}/${id}/revert`, { confirm: "web" }))).toEqual([
      403,
      "production",
    ]);
    expect(await running()).toBe(NEW);
  });
});

describe("the key of a delivery pipeline and a service nobody has spoken of", () => {
  it("is refused when it asks, whatever is turned on", async () => {
    await allow(null);
    await setImage(NEW);
    const answer = await deployBy(courier);
    expect(answer.status).toBe(403);
    expect(apiErrorOf(answer)).toMatchObject({
      code: "environment_not_set",
      message: expect.stringContaining("Nobody has said what shop/web is for"),
    });
    expect([await checkedCount(), await running()]).toEqual([0, OLD]);
    expect(await panel.refusals("web")).toEqual(["environment_not_set"]);
  });

  it("is refused when its turn comes, if what was said of it was taken back meanwhile", async () => {
    await allow("staging");
    await setImage(NEW);
    const release = busy("web");
    const asked = await deployBy(courier);
    await panel.declare("web", null);
    release();
    const { status, error } = await panel.ended(asked.body.id);
    expect([status, error]).toEqual(["failed", expect.stringContaining("Nobody has said")]);
    expect(await running()).toBe(OLD);
  });

  it("finds nothing said of a service made since under the same name, nor of a copy", async () => {
    await allow("staging");
    await panel.must("DELETE", WEB, { confirm: "web" });
    await vi.waitFor(async () => expect((await panel.person("GET", WEB)).status).toBe(404));
    await panel.deployed("web", OLD);
    expect(await refusalOf(deployBy(courier))).toEqual([403, "environment_not_set"]);

    await panel.declare("web", "staging");
    const copied = await panel.done("/projects/shop/duplicate", { name: "copy" });
    expect(copied.status).toBe("succeeded");
    expect(await panel.pipeline("copy")).toMatchObject({ on: false, services: [{ environment: null }] });
  });
});

describe("the key of a delivery pipeline and a staging service", () => {
  it("puts in place what the service is set to, checked, once everything allows it", async () => {
    await setImage(NEW);
    await panel.declare("web", "staging");
    expect(await refusalOf(deployBy(courier))).toEqual([409, "automation_off"]);
    await panel.turnProject(true);
    expect(await refusalOf(deployBy(courier))).toEqual([409, "automation_off"]);
    expect(await panel.refusals("web")).toEqual(["automation_off"]);
    await panel.turn(true);
    expect(await panel.refusals("web")).toEqual([]);

    const { status, origin, originDetail } = await panel.done(CHECKED, {}, courier);
    expect({ status, origin, originDetail }).toEqual({
      status: "succeeded",
      origin: "api_key",
      originDetail: "courier",
    });
    expect(await running()).toBe(NEW);
    expect((await panel.pipeline()).stop).toBeNull();
    expect(await panel.must<PipelineSettings>("GET", "/pipeline")).toMatchObject({
      on: true,
      changedBy: "admin@example.com",
      projects: [{ projectName: "shop", on: true, stop: null, staging: ["web"], production: [] }],
    });
  });

  it("is answered like anybody else about a service that isn't there, and fills nothing with it", async () => {
    await allow("staging");
    for (const [name, status] of [
      ["none", 404],
      ["w%65b2", 404],
      ["Everything%20is%20fine", 400],
    ] as const) {
      const answer = await courier("POST", `/projects/shop/services/${name}/checked-deploys`, {});
      expect(answer.status, name).toBe(status);
    }
    expect(await panel.activity("pipeline.refused")).toEqual([]);
    expect(await panel.refusals("web")).toEqual([]);
  });

  it("does not choose which version runs", async () => {
    await allow("staging");
    for (const [field, value] of [
      ["tag", "1.27"],
      ["force", true],
    ] as const) {
      const answer = await courier("POST", CHECKED, { [field]: value });
      expect([answer.status, apiErrorOf(answer).code]).toEqual([403, "pipeline_key"]);
      expect(apiErrorOf(answer).params).toEqual({ field });
    }
    expect(await checkedCount()).toBe(0);
  });

  it("is refused what waits once somebody turned pipelines off", async () => {
    await allow("staging");
    await setImage(NEW);
    const release = busy("web");
    const asked = await deployBy(courier);
    await panel.turn(false);
    release();
    const { status, error } = await panel.ended(asked.body.id);
    expect([status, error]).toEqual(["failed", expect.stringContaining("Delivery pipelines are off")]);
    expect(await running()).toBe(OLD);
  });

  it("is held back by what was last said of each thing, whoever said the other", async () => {
    const hours = hoursAround(context.deps.now());
    const settings = async () => {
      const { on, quietHours } = await panel.must<PipelineSettings>("GET", "/pipeline");
      return { on, quietHours };
    };
    await panel.save({ on: true });
    // Someone else turns them off while a page that was read before that is still open.
    await panel.save({ on: false });
    await panel.save({ quietHours: hours });
    expect(await settings()).toEqual({ on: false, quietHours: hours });
    await panel.save({ on: true });
    expect(await settings()).toEqual({ on: true, quietHours: hours });
    await panel.save({ quietHours: null });
    expect(await settings()).toEqual({ on: true, quietHours: null });
    expect((await panel.person("PUT", "/pipeline", {})).status).toBe(400);
    expect((await panel.activity("pipeline.settings")).map(({ title }) => title)).toEqual([
      "Let delivery pipelines act at any time",
      "Turn delivery pipelines on on this panel",
      `Keep delivery pipelines from acting from ${hours.from} to ${hours.to} (UTC)`,
      "Turn delivery pipelines off on this panel",
      "Turn delivery pipelines on on this panel",
    ]);
  });

  it("waits for the hours when nobody is at work", async () => {
    await allow("staging");
    const hours = hoursAround(context.deps.now());
    await panel.turn(true, hours);
    expect(await panel.pipeline()).toMatchObject({
      quietNow: true,
      services: [{ refusals: ["quiet_hours"] }],
    });
    const answer = await deployBy(courier);
    expect([answer.status, apiErrorOf(answer).code]).toEqual([409, "quiet_hours"]);
    expect(apiErrorOf(answer).params).toEqual({
      service: "shop/web",
      from: hours.from,
      to: hours.to,
      timeZone: "UTC",
    });
    // People and ordinary keys go by their own hours.
    expect((await panel.done(CHECKED, {})).status).toBe("succeeded");

    // Asked for in time, it is refused all the same when its turn comes too late.
    await panel.turn(true);
    const release = busy("web");
    const asked = await deployBy(courier);
    expect(asked.status).toBe(202);
    await panel.turn(true, hours);
    release();
    expect((await panel.ended(asked.body.id)).error).toContain("People may be at work on shop/web now");
  });

  it("stays away from a server that is in production, and from an address that is", async () => {
    await allow("staging");
    seedProtection(context.deps.db, "production", new Date(context.deps.now()));
    expect(await panel.refusals("web")).toEqual(["server_in_production"]);
    expect(await refusalOf(deployBy(courier))).toEqual([403, "server_in_production"]);
    await panel.serverStages();

    await panel.must("POST", `${WEB}/domains`, { host: "www.example.com", port: 80 });
    liveAt(context, "https://www.example.com");
    expect(await panel.refusals("web")).toEqual(["production_address"]);
    expect(await refusalOf(deployBy(courier))).toEqual([403, "production_address"]);
  });
});
