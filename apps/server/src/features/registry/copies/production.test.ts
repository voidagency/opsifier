import type { ActionEntry, RegistryCopies, ServiceDetail } from "@opsifier/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setupAdmin, type TestContext } from "../../../testing/harness";
import { startPanel, until } from "../../../testing/nodes";
import { Callers, refusalOf } from "../../pipeline/testing";
import { listServiceDomains } from "../../service-tabs/domains/repo";
import { findService } from "../../services/repo";
import { siteRelaysOf } from "../../site-relay/panel";
import { putSetting } from "../../system/repo";
import { SERVER_IP_KEY } from "../../system/service";
import { simulatedZotOf } from "../fake";
import { copierOf } from "./copier";
import { keeperOf } from "./keeper";

// Each of these makes registries, and has one copy another.
vi.setConfig({ testTimeout: 30_000 });

/** A registry that production pulls from, beside a copy somebody declared in staging. */

const HERE = "192.0.2.1";
const HOST = "images.example.com";
let context: TestContext;
let panel: Callers;

const at = (name: string) => `/projects/shop/services/${name}`;
const answers = (name: string) =>
  until(
    async () => (await panel.person<{ state: string }>("GET", `${at(name)}/registry`)).body.state,
    (state) => state === "answering",
  );
const addressesOf = (name: string) =>
  listServiceDomains(context.deps.db, "shop", name).map(({ host }) => host);
const idOf = (name: string) => findService(context.deps.db, "shop", name)?.id ?? "";
const isCopy = (name: string) => findService(context.deps.db, "shop", name)?.spec.registry?.copyOf !== null;

beforeEach(async () => {
  ({ context } = await startPanel());
  putSetting(context.deps.db, SERVER_IP_KEY, HERE, new Date());
  siteRelaysOf(context.deps).resolve = async () => ({ addresses: [HERE], complete: true });
  panel = new Callers(context.app, await setupAdmin(context.app));
  await panel.serverStages();
  await panel.must("POST", "/projects", { name: "shop" });
  await panel.must<ServiceDetail>("POST", "/projects/shop/registries", { name: "images" });
  await answers("images");
  const { domains } = await panel.must<{ domains: Array<{ id: string }> }>("GET", `${at("images")}/domains`);
  for (const { id } of domains) {
    await panel.person("DELETE", `${at("images")}/domains/${id}`);
  }
  await panel.must("POST", `${at("images")}/domains`, { host: HOST, port: 5000 });
  simulatedZotOf(context.deps, idOf("images")).push("team/site", "v1", {
    pushedAt: new Date(context.deps.now()).toISOString(),
  });
  await panel.must<RegistryCopies>("POST", `${at("images")}/registry/copies`, {
    name: "spare",
    node: "main",
  });
  await answers("spare");
  await keeperOf(context.deps).run();
  await copierOf(context.deps).settled(idOf("spare"));
  await panel.declare("images", "production");
  await panel.declare("spare", "staging");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
});

it("keeps its place from a copy that the command line asks to put there", async () => {
  const terminal = await panel.commandLine();
  const asked = terminal("POST", `${at("spare")}/registry/copy/switch`, { confirm: "spare" });
  expect(await refusalOf(asked)).toEqual([403, "browser_required"]);
  expect([addressesOf("images"), addressesOf("spare"), isCopy("images")]).toEqual([[HOST], [], false]);
});

it("hands over with its place that it is in production", async () => {
  const asked = await panel.person<ActionEntry>("POST", `${at("spare")}/registry/copy/switch`, {
    confirm: "spare",
  });
  expect(asked.status).toBe(202);
  expect((await panel.ended(asked.body.id)).status).toBe("succeeded");
  expect([addressesOf("images"), addressesOf("spare"), isCopy("images")]).toEqual([[], [HOST], true]);
  const { services } = await panel.pipeline();
  expect(services.map(({ serviceName, environment }) => [serviceName, environment]).sort()).toEqual([
    ["images", "production"],
    ["spare", "production"],
  ]);
  const key = await panel.newKey();
  expect(await refusalOf(key("POST", `${at("spare")}/restart`))).toEqual([403, "production"]);
});

it("gets no other registry beside it because the command line asks one in staging for a copy", async () => {
  await panel.must<ServiceDetail>("POST", "/projects/shop/registries", { name: "drafts" });
  await answers("drafts");
  await panel.declare("drafts", "staging");
  const terminal = await panel.commandLine();
  for (const asked of [
    terminal("POST", "/projects/shop/registries", { name: "another" }),
    terminal("POST", `${at("drafts")}/registry/copies`, { name: "another", node: "main" }),
  ]) {
    expect(await refusalOf(asked)).toEqual([403, "browser_required"]);
  }
  expect(idOf("another")).toBe("");
});
