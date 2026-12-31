import type { ActionEntry } from "@opsifier/contract";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { SwarmServiceSpec } from "../../core/docker";
import { call, createTestContext, setupAdmin, TEST_ORIGIN, type TestContext } from "../../testing/harness";
import { isShutOff, letBackIn, shutOff } from "./seclude";

const TARGET = { projectName: "shop", serviceName: "db" };
const SERVICE = "/projects/shop/services/db";
const ctx = { log: () => undefined, signal: new AbortController().signal };

let context: TestContext;
let cookie: string;

const api = <T = unknown>(path: string, method = "GET", body?: unknown) =>
  call<T>(context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });

async function deployed(image: string, mountPath: string): Promise<SwarmServiceSpec> {
  await api("/projects/shop/services", "POST", { name: "db" });
  expect((await api(`${SERVICE}/source`, "PUT", { image })).status).toBe(200);
  const mount = { type: "volume", name: "data", mountPath };
  expect((await api(`${SERVICE}/storage/mounts`, "POST", mount)).status).toBe(201);
  const { body } = await api<ActionEntry>(`${SERVICE}/deploy`, "POST");
  await expect
    .poll(async () => (await api<ActionEntry>(`/actions/${body.id}`)).body.status, { interval: 5 })
    .toBe("succeeded");
  return spec();
}

async function spec(): Promise<SwarmServiceSpec> {
  const service = await context.docker.inspectService("shop_db");
  if (service === null) {
    throw new Error("Not deployed.");
  }
  return service.spec;
}

beforeEach(async () => {
  context = await createTestContext();
  cookie = await setupAdmin(context.app);
  await api("/projects", "POST", { name: "shop" });
});

afterEach(() => context.close());

it.each([
  ["mysql:8.4", "/var/lib/mysql"],
  // Only its name says what it is, and it runs here under its id.
  ["redis:7.4", "/data"],
])("shuts %s off and lets it back in with one server at a time on its files", async (image, folder) => {
  const before = await deployed(image, folder);
  const { TaskTemplate } = before;
  const ContainerSpec = { ...TaskTemplate.ContainerSpec, Image: `sha256:${"a".repeat(64)}` };
  // As a version of the panel that didn't know better deployed it.
  await context.docker.updateService("shop_db", {
    ...before,
    TaskTemplate: { ...TaskTemplate, ContainerSpec },
    UpdateConfig: { ...before.UpdateConfig, Order: "start-first" },
  });

  await shutOff(context.deps, TARGET, ctx);
  expect(await isShutOff(context.deps, TARGET)).toBe(true);
  const away = await spec();
  expect(away.TaskTemplate.Networks).toEqual([]);
  expect(away.UpdateConfig?.Order).toBe("stop-first");

  await context.docker.updateService("shop_db", {
    ...away,
    UpdateConfig: { ...away.UpdateConfig, Order: "start-first" },
  });
  await letBackIn(context.deps, TARGET, ctx);
  expect(await isShutOff(context.deps, TARGET)).toBe(false);
  const back = await spec();
  expect(back.TaskTemplate.Networks).toEqual(before.TaskTemplate.Networks);
  expect(back.UpdateConfig?.Order).toBe("stop-first");
});

it("leaves any other app as it was deployed", async () => {
  const { UpdateConfig } = await deployed("nginx:1.29", "/srv");
  await shutOff(context.deps, TARGET, ctx);
  await letBackIn(context.deps, TARGET, ctx);
  expect((await spec()).UpdateConfig).toEqual(UpdateConfig);
  expect(UpdateConfig?.Order).toBe("start-first");
});
