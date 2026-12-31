import type { ActionEntry } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestContext, setupAdmin, type TestContext } from "../../testing/harness";
import { busy, Callers, type Send, versionOf } from "./testing";

const WEB = "/projects/shop/services/web";
const OLD = "nginx:1.26";
const NEW = "nginx:1.27";

let context: TestContext;
let panel: Callers;

const running = () => versionOf(context, "shop_web", [OLD, NEW]);

beforeEach(async () => {
  context = await createTestContext();
  panel = new Callers(context.app, await setupAdmin(context.app));
  await panel.serverStages();
  await panel.must("POST", "/projects", { name: "shop" });
  await panel.deployed("web", OLD);
  await panel.must("PUT", `${WEB}/source`, { image: NEW });
});

afterEach(() => context.close());

describe("what a program asked for before a service was declared in production", () => {
  it.each([
    ["a deployment by a key", () => panel.newKey(), "deploy"],
    ["a checked deployment by a key", () => panel.newKey(), "checked-deploys"],
    ["a stop by a key", () => panel.newKey(), "stop"],
    ["a restart by a key", () => panel.newKey(), "restart"],
    ["a deployment from the command line", () => panel.commandLine(), "deploy"],
    ["a deployment by the address of a trigger", () => panel.trigger(), null],
  ] as const)("is not done any more when its turn comes: %s", async (_, caller, act) => {
    const send = (await caller()) as Send;
    const release = busy(context);
    const asked = await send<ActionEntry>(
      "POST",
      `${WEB}/${act}`,
      act === "checked-deploys" ? {} : undefined,
    );
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    await panel.declare("web", "production");
    release();
    const { status, error } = await panel.ended(asked.body.id);
    expect([status, error]).toEqual(["failed", expect.stringContaining("shop/web is in production")]);
    expect(await running()).toBe(OLD);
    expect((await context.docker.inspectService("shop_web"))?.spec.Mode).toEqual({
      Replicated: { Replicas: 1 },
    });
  });

  it("is done all the same for the person who asked for it as well", async () => {
    const key = await panel.newKey();
    const release = busy(context);
    const asked = await key<ActionEntry>("POST", `${WEB}/deploy`);
    const joined = await panel.person<ActionEntry>("POST", `${WEB}/deploy`);
    expect(joined.body.id).toBe(asked.body.id);
    await panel.declare("web", "production");
    release();
    expect((await panel.ended(asked.body.id)).status).toBe("succeeded");
    expect(await running()).toBe(NEW);
  });

  it("is done for a person who asked alone, and for whatever leaves the service as it is", async () => {
    const key = await panel.newKey();
    const release = busy(context);
    const person = await panel.person<ActionEntry>("POST", `${WEB}/deploy`);
    const scan = context.deps.actions.enqueue({
      type: "service.scan",
      title: "Scan it",
      projectName: "shop",
      serviceName: "web",
      run: () => {},
    });
    expect((await key("GET", WEB)).status).toBe(200);
    await panel.declare("web", "production");
    release();
    expect((await panel.ended(person.body.id)).status).toBe("succeeded");
    expect((await panel.ended(scan.id)).status).toBe("succeeded");
    expect(await running()).toBe(NEW);
  });

  it("is done when only its neighbour is in production and somebody said what it is for itself", async () => {
    await panel.deployed("api", OLD);
    await panel.declare("web", "staging");
    const key = await panel.newKey();
    const release = busy(context);
    const asked = await key<ActionEntry>("POST", `${WEB}/deploy`);
    await panel.declare("api", "production");
    release();
    expect((await panel.ended(asked.body.id)).status).toBe("succeeded");
    expect(await running()).toBe(NEW);
  });

  it("is not done beside something in production when nobody has said what it is for", async () => {
    await panel.deployed("api", OLD);
    const key = await panel.newKey();
    const release = busy(context);
    const asked = await key<ActionEntry>("POST", `${WEB}/deploy`);
    await panel.declare("api", "production");
    release();
    const { status, error } = await panel.ended(asked.body.id);
    expect([status, error]).toEqual([
      "failed",
      expect.stringContaining("Nobody has said what shop/web is for, and something else of shop"),
    ]);
    expect(await running()).toBe(OLD);
  });
});
