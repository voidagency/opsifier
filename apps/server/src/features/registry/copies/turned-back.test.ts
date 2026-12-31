import type { ActionEntry, RegistryCopies, ServiceDetail } from "@opsifier/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setupAdmin, type TestContext } from "../../../testing/harness";
import { joinNode, startPanel, type TestEngine, until } from "../../../testing/nodes";
import { Callers } from "../../pipeline/testing";
import { listServiceDomains } from "../../service-tabs/domains/repo";
import { findService } from "../../services/repo";
import { siteRelaysOf } from "../../site-relay/panel";
import { putSetting } from "../../system/repo";
import { SERVER_IP_KEY } from "../../system/service";
import { simulatedZotOf } from "../fake";
import { copierOf } from "./copier";
import { keeperOf } from "./keeper";
import { OPERATIONS } from "./operations";

// It makes a registry on each of two servers, and has one copy the other.
vi.setConfig({ testTimeout: 40_000 });

/** A registry in production that keeps its place, its copy's server having gone at the last moment. */

const HERE = "192.0.2.1";
const HOST = "images.example.com";
let context: TestContext;
let far: TestEngine;
let panel: Callers;

const at = (name: string) => `/projects/shop/services/${name}`;
const idIn = ({ deps }: Pick<TestContext, "deps">, name: string) =>
  findService(deps.db, "shop", name)?.id ?? "";
const answers = (name: string) =>
  until(
    async () => (await panel.person<{ state: string }>("GET", `${at(name)}/registry`)).body.state,
    (state) => state === "answering",
  );
const environments = async () =>
  (await panel.pipeline()).services.map(({ serviceName, environment }) => [serviceName, environment]).sort();

beforeEach(async () => {
  const started = await startPanel();
  context = started.context;
  putSetting(context.deps.db, SERVER_IP_KEY, HERE, new Date());
  siteRelaysOf(context.deps).resolve = async () => ({ addresses: [HERE], complete: true });
  panel = new Callers(context.app, await setupAdmin(context.app));
  far = await joinNode(started, panel.cookie, "front");
  await panel.serverStages();
  await panel.must("PUT", "/nodes/front/server-purpose", { purpose: "staging" });
  await panel.must("POST", "/projects", { name: "shop" });
  await panel.must<ServiceDetail>("POST", "/projects/shop/registries", { name: "images" });
  await answers("images");
  const { domains } = await panel.must<{ domains: Array<{ id: string }> }>("GET", `${at("images")}/domains`);
  for (const { id } of domains) {
    await panel.person("DELETE", `${at("images")}/domains/${id}`);
  }
  await panel.must("POST", `${at("images")}/domains`, { host: HOST, port: 5000 });
  simulatedZotOf(context.deps, idIn(context, "images")).push("team/site", "v1", {
    pushedAt: new Date(context.deps.now()).toISOString(),
  });
  await panel.must<RegistryCopies>("POST", `${at("images")}/registry/copies`, {
    name: "spare",
    node: "front",
  });
  await answers("spare");
  await until(
    async () => {
      await keeperOf(context.deps).run();
      await copierOf(far.context.deps).settled(idIn(far.context, "spare"));
      return (await panel.must<RegistryCopies>("GET", `${at("images")}/registry/copies`)).copies[0]?.state;
    },
    (state) => state === "current",
  );
  await panel.declare("images", "production");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
  await far.close();
});

it.each(["staging", null] as const)("leaves the copy what it was said to be: %s", async (said) => {
  await panel.declare("spare", said);
  const before = await environments();
  const { run } = OPERATIONS.promote;
  vi.spyOn(OPERATIONS.promote, "run").mockImplementation(async (deps, input) => {
    // By now the panel has written down that the copy has the place, and that it is in production with it.
    expect(await environments()).toContainEqual(["spare", "production"]);
    void far.stop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    return run(deps, input);
  });
  const asked = await panel.person<ActionEntry>("POST", `${at("spare")}/registry/copy/switch`, {
    confirm: "spare",
  });
  const { status, error } = await panel.ended(asked.body.id);
  expect([status, error]).toEqual(["failed", expect.stringContaining("has its place as before")]);
  expect(listServiceDomains(context.deps.db, "shop", "images").map(({ host }) => host)).toEqual([HOST]);
  expect(await environments()).toEqual(before);
});
