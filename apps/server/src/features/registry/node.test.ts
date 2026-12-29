import type {
  ImageUsers,
  RegistryAccessList,
  RegistryAccessWithPassword,
  RegistryImagePage,
  RegistryOverview,
  ServerPurposeState,
  ServiceDetail,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { call, setupAdmin, type TestContext } from "../../testing/harness";
import { as, joinNode, startPanel, type TestEngine, until } from "../../testing/nodes";
import { nodesOf } from "../nodes/manager";
import { isRegistryRoute, registryRule } from "../services/compile/registry";
import { findService } from "../services/repo";
import { siteRelaysOf } from "../site-relay/panel";
import { putSetting } from "../system/repo";
import { SERVER_IP_KEY } from "../system/service";
import { simulatedZotOf } from "./fake";

const HERE = "192.0.2.1";
const NODE = "203.0.113.7";
const HOST = "images.example.com";
const URL = "/projects/shop/services/images/registry";

let context: TestContext;
let admin: string;
let engine: TestEngine;

const send = <T>(method: string, path: string, body?: unknown) =>
  call<T>(context.app, `/api/v1${path}`, { ...as(admin), method, ...(body === undefined ? {} : { body }) });

interface Routes {
  http?: { routers?: Record<string, { rule: string; entryPoints: string[]; middlewares?: string[] }> };
}

/** The routes of the registry on one of the two servers, as its proxy has them. */
async function routesOn({ deps }: TestContext) {
  const file = (await deps.proxy.readAll()).find((one) => one.file === "shop__images.yaml");
  const routers = (file?.config as Routes | undefined)?.http?.routers ?? {};
  return Object.entries(routers).map(([name, route]) => ({ name, ...route }));
}

const zot = () => {
  const { deps } = engine.context;
  return simulatedZotOf(deps, findService(deps.db, "shop", "images")?.id ?? "");
};

beforeEach(async () => {
  const panel = await startPanel();
  context = panel.context;
  putSetting(context.deps.db, SERVER_IP_KEY, HERE, new Date());
  siteRelaysOf(context.deps).resolve = async (host) => ({
    addresses: host === HOST ? [HERE] : host === NODE ? [NODE] : [],
    complete: true,
  });
  admin = await setupAdmin(context.app);
  engine = await joinNode(panel, admin, "front", NODE);
  await send("POST", "/projects", { name: "shop" });

  const created = await send<ServiceDetail>("POST", "/projects/shop/registries", {
    name: "images",
    node: "front",
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  await until(
    async () => (await send<RegistryOverview>("GET", URL)).body.state,
    (state) => state === "answering",
  );
});

afterEach(async () => {
  await context.close();
  await engine.close();
});

describe("a registry on a node", () => {
  it("runs there, and is looked at and opened from the panel", async () => {
    expect(findService(context.deps.db, "shop", "images")).toBeUndefined();

    const made = await send<RegistryAccessWithPassword>("POST", `${URL}/accesses`, {
      name: "builder",
      level: "push",
      images: ["team/*"],
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body).toMatchObject({ access: { name: "builder" }, settings: "applied" });
    zot().push("team/site", "v1", { pushedAt: "2026-05-01T08:00:00Z" });

    const { images } = (await send<RegistryImagePage>("GET", `${URL}/images`)).body;
    expect(images).toMatchObject([{ name: "team/site", newestTag: "v1" }]);
    const { accesses } = (await send<RegistryAccessList>("GET", `${URL}/accesses`)).body;
    expect(accesses.map(({ name }) => name)).toEqual(["builder"]);
    expect(JSON.stringify(accesses)).not.toContain(made.body.password);
  });

  it("knows the services of both servers that use one of its images", async () => {
    const image = `${HOST}/team/site`;
    for (const [name, node] of [
      ["here", undefined],
      ["there", "front"],
    ] as const) {
      await send("POST", "/projects/shop/services", { name, ...(node === undefined ? {} : { node }) });
      const saved = await send("PUT", `/projects/shop/services/${name}/source`, { image: `${image}:v1` });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    }

    const { users, missing } = (await send<ImageUsers>("GET", `/image-users?image=${image}`)).body;
    expect(missing).toEqual([]);
    expect(users.map(({ serviceName, tag, node }) => [serviceName, tag, node === null])).toEqual([
      ["here", "v1", true],
      ["there", "v1", false],
    ]);
  });

  it("lets through the panel's proxy what Docker asks it, without the server's password", async () => {
    await send("PUT", "/server-purpose", { purpose: "staging" });
    const added = await send("POST", "/projects/shop/services/images/domains", { host: HOST, port: 5000 });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    await Promise.all(
      nodesOf(context.deps)
        .connected()
        .map((remote) => remote.refresh()),
    );
    await siteRelaysOf(context.deps).refresh();

    const secure = (await routesOn(context)).filter(({ entryPoints }) => entryPoints.includes("websecure"));
    // What that server adds to every site it keeps to itself leads to the panel, not to the registry.
    const [route, ...others] = secure.filter(({ rule }) => !rule.includes("&& Path("));
    expect(route?.rule).toBe(registryRule(HOST));
    expect(isRegistryRoute(route?.name ?? "")).toBe(true);
    expect(route?.middlewares?.some((name) => name.startsWith("opsifier-protect-gate"))).toBe(false);
    expect(others).toEqual([]);
    const passedOn = (await routesOn(engine.context)).filter(({ entryPoints }) =>
      entryPoints.includes("relayed"),
    );
    expect(passedOn.length).toBeGreaterThan(0);
    expect(passedOn.every(({ rule }) => rule.includes(registryRule(HOST)))).toBe(true);
    expect(passedOn.some(({ name }) => isRegistryRoute(name))).toBe(true);

    const { domains } = (await send<ServerPurposeState>("GET", "/server-purpose")).body;
    expect(domains.filter(({ host }) => host === HOST)).toMatchObject([{ registry: true }]);
  });
});
