import type { ServiceDetail } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerPages, Servers } from "../../project-move/testing";
import { findService } from "../../services/repo";
import { settingsOf, widest } from "../apply";
import { simulatedZotOf } from "../fake";
import { requireRegistry } from "../record";
import { REGISTRY_SERVICES_PASSWORD_CONTEXT } from "../spec";
import { openedTo, servicesAccount } from "./account";
import { registryKeeperOf } from "./keeper";
import { fill, type SharingTests, sharing, watchPulls } from "./testing";

const HOST = "images.example.com";
const IMAGE = `${HOST}/team/site`;
const ACCOUNT = "opsifier-services";

let servers: Servers;
let admin: SharingTests;

/** The registry is in the project that is moved in one half of these, and the app in the other. */
async function makeRegistry(project: string) {
  await servers.send("POST", "/projects", { name: project });
  const url = `/projects/${project}/services/images`;
  const { activeAction } = await servers.ask<ServiceDetail>("POST", `/projects/${project}/registries`, {
    name: "images",
  });
  expect((await servers.finished(activeAction?.id ?? "")).status).toBe("succeeded");
  const { domains } = await servers.ask<{ domains: Array<{ id: string }> }>("GET", `${url}/domains`);
  for (const { id } of domains) {
    await servers.ask("DELETE", `${url}/domains/${id}`);
  }
  await servers.ask("POST", `${url}/domains`, { host: HOST, port: 5000 });
  send("main", project);
}

/** The images of a real one are in its volume. Those of the stand-in are not, so they are sent again. */
function send(server: string, project: string) {
  const { deps } = servers.on(server);
  const id = findService(deps.db, project, "images")?.id ?? "";
  fill(simulatedZotOf(deps, id), Date.parse("2026-05-02T08:00:00Z"), "team/site", "v1");
}

async function makeApp(project: string) {
  await servers.send("POST", "/projects", { name: project });
  await servers.ask("POST", `/projects/${project}/services`, { name: "web" });
}

const passwordOn = (server: string, project: string) => {
  const { deps } = servers.on(server);
  const sealed = findService(deps.db, project, "images")?.spec.registry?.services?.sealedPassword ?? "";
  return deps.secrets.unseal(sealed, REGISTRY_SERVICES_PASSWORD_CONTEXT);
};
const deploy = (project: string) => servers.run("POST", `/projects/${project}/services/web/deploy`);

beforeEach(async () => {
  servers = await Servers.start({ south: "203.0.113.7" });
  for (const name of ["main", "south"]) {
    answerPages(servers.on(name), { shop_images: 401 });
  }
  admin = sharing((method, path, body) => servers.send(method, path, body));
});

afterEach(() => servers.close());

describe("moving a registry the projects of its panel take images from", () => {
  it("has them take the next ones from its new server, with the password they had", async () => {
    await makeRegistry("shop");
    await makeApp("site");
    await admin.open("shop/images", "site", "team/*");
    const password = passwordOn("main", "shop");
    expect((await admin.setImage("site/web", `${IMAGE}:v1`)).status).toBe(200);
    expect((await deploy("site")).status).toBe("succeeded");

    const moved = await servers.move("south");
    expect(moved.error, moved.log).toBeNull();
    expect(moved.log).not.toContain(password);
    send("south", "shop");
    await registryKeeperOf(servers.context.deps).run();
    expect(passwordOn("south", "shop")).toBe(password);
    expect((await admin.shares("shop/images")).shares).toMatchObject([
      { project: "site", images: ["team/*"], services: 1, relying: 1 },
    ]);
    const pulls = watchPulls(servers.context.docker);
    const again = await deploy("site");
    expect(again.status, again.log).toBe("succeeded");
    expect(pulls).toEqual([{ image: `${IMAGE}:v1`, as: ACCOUNT }]);
  });
});

describe("moving a project whose image is in a registry of its panel", () => {
  beforeEach(async () => {
    await makeRegistry("tools");
    await makeApp("shop");
    await admin.open("tools/images", "shop", "team/*");
    expect((await admin.setImage("shop/web", `${IMAGE}:v1`)).status).toBe(200);
    expect((await deploy("shop")).status).toBe("succeeded");
  });

  it("has the other server take the image the same way", async () => {
    const pulls = watchPulls(servers.on("south").docker);
    const moved = await servers.move("south");
    expect(moved.error, moved.log).toBeNull();
    expect(pulls.map(({ as }) => as)).toEqual([ACCOUNT]);
    expect(pulls[0]?.image).toMatch(new RegExp(`^${IMAGE}@sha256:`));
    expect(findService(servers.on("south").deps.db, "shop", "web")?.spec.stopped).toBe(false);
    expect((await deploy("shop")).status).toBe("succeeded");
  });

  it("leaves it where it runs when it is not open to it any more, and says so", async () => {
    await admin.close("tools/images", "shop");
    const moved = await servers.move("south");
    expect(moved.status).toBe("failed");
    expect(moved.error ?? "").toContain("not open to the project shop");
    const { body } = await servers.send<ServiceDetail>("GET", "/projects/shop/services/web");
    expect(body.status).toBe("running");
  });
});

describe("a copy that takes the place of its registry", () => {
  it("lets in the services its original did, with an account of its own", async () => {
    await makeRegistry("shop");
    const { deps } = servers.context;
    const since = new Date(0).toISOString();
    const shares = [
      { project: null, images: ["team/*", "team/site", "base/php"], since },
      { project: "site", images: ["team/a*"], since },
    ];
    const account = await servicesAccount(deps);
    expect(openedTo([], account)).toEqual({ shares: [], services: null });
    const record = requireRegistry(deps, { projectName: "shop", serviceName: "images" });
    const settings = (registry: object) =>
      settingsOf(deps, {
        ...record,
        spec: { ...record.spec, registry: { ...record.spec.registry, ...registry } },
      });
    const without = settings({});
    expect(settings(openedTo(shares, account))).not.toEqual(without);

    // As it tries its place, it goes by what its original opens, once it has an account to open it with.
    const { sealedPassword, passwordHash } = account;
    const copyOf = {
      id: "first",
      projectName: "shop",
      serviceName: "first",
      sealedPassword,
      passwordHash,
      url: null,
      problem: null,
      currentAt: null,
      serving: { tryHash: passwordHash },
      standby: { accesses: [], cleanup: record.spec.registry.cleanup, addresses: [], shares },
    };
    const trying = JSON.stringify(settings({ copyOf, services: account }));
    expect(trying).toContain(ACCOUNT);
    expect(trying).toContain("team/");
    expect(
      JSON.stringify(settings({ copyOf: { ...copyOf, serving: null }, services: account })),
    ).not.toContain(ACCOUNT);
  });
});

describe("what the shares of a registry open together", () => {
  it.each([
    [["team/*", "team/site", "team/a*", "team/*"], ["team/*"]],
    [["a/b", "a/b*"], ["a/b*"]],
    [
      ["a/b", "a/c"],
      ["a/b", "a/c"],
    ],
    [["a/b", "*", "c/*"], ["*"]],
    [[], []],
  ])("%j is %j", (patterns, together) => expect(widest(patterns)).toEqual(together));
});

describe("the plan of a move to another processor", () => {
  it("tells no other registry who the services of this panel are", async () => {
    const { docker } = servers.on("south");
    docker.engine = { ...docker.engine, architecture: "aarch64" };
    await makeRegistry("tools");
    await makeApp("shop");
    await admin.open("tools/images", "shop", "team/*");
    // What runs comes from somewhere else, and what is saved from the registry of the panel.
    expect((await admin.setImage("shop/web", "registry.somebody.example/x/web:1")).status).toBe(200);
    expect((await deploy("shop")).status).toBe("succeeded");
    expect((await admin.setImage("shop/web", `${IMAGE}:v1`)).status).toBe(200);

    const asked = vi.spyOn(servers.context.docker, "publishedPlatforms");
    await servers.ask("GET", "/projects/shop/move?to=south");
    expect(
      asked.mock.calls.map(([image, options]) => [
        image.split("@")[0],
        options?.registryAuth?.username ?? null,
      ]),
    ).toEqual([["registry.somebody.example/x/web", null]]);
  });
});
