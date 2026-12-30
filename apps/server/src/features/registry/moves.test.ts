import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ActionEntry,
  RegistryAccessWithPassword,
  RegistryCopies,
  RegistryOverview,
  ServiceDetail,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TestContext } from "../../testing/harness";
import { until } from "../../testing/nodes";
import { answerPages, Servers } from "../project-move/testing";
import { listRetainedVolumes } from "../retained-volumes/repo";
import { registryRule } from "../services/compile/registry";
import { findService } from "../services/repo";
import { copierOf } from "./copies/copier";
import { keeperOf } from "./copies/keeper";
import { simulatedZotOf } from "./fake";

const HOST = "images.example.com";
const URL = "/projects/shop/services/images/registry";

let servers: Servers;
let builder: RegistryAccessWithPassword;

const imagesOn = ({ dataDir }: TestContext, ...path: string[]) =>
  join(dataDir, "projects", "shop", "images", "volumes", "data", ...path);

/** What the registry of a server answers to the one access it was given. */
function pulls(server: string, project = "shop"): number {
  const { deps } = servers.on(server);
  const id = findService(deps.db, project, "images")?.id ?? "";
  const identity = Buffer.from(`builder:${builder.password}`).toString("base64");
  return simulatedZotOf(deps, id).answer({
    method: "GET",
    path: "/v2/",
    headers: { authorization: `Basic ${identity}` },
    body: "",
  }).status;
}

beforeEach(async () => {
  servers = await Servers.start({ south: "203.0.113.7" });
  // What a registry says to whoever comes without an access, on the one path that is asked of it.
  for (const name of ["main", "south"]) {
    answerPages(servers.on(name), { shop_images: 401 });
  }
  await servers.ask("POST", "/projects", { name: "shop" });
  const { activeAction } = await servers.ask<ServiceDetail>("POST", "/projects/shop/registries", {
    name: "images",
  });
  expect((await servers.finished(activeAction?.id ?? "")).status).toBe("succeeded");
  await servers.ask("POST", "/projects/shop/services/images/domains", { host: HOST, port: 5000 });
  builder = await servers.ask("POST", `${URL}/accesses`, {
    name: "builder",
    level: "push",
    images: ["team/*"],
  });
  mkdirSync(imagesOn(servers.context, "team", "site"), { recursive: true });
  writeFileSync(imagesOn(servers.context, "team", "site", "index.json"), "{}");
});

afterEach(async () => {
  await servers.close();
});

describe("moving a registry to another server", () => {
  it("takes its images and its accesses along, and leaves its address where it was", async () => {
    expect(pulls("main")).toBe(200);

    const action = await servers.move("south");

    expect(action.error, action.log).toBeNull();
    expect(action.log).toMatch(/^https:\S+ answers 401 on south$/m);
    expect(action.log).not.toContain(builder.password);
    expect(readFileSync(imagesOn(servers.on("south"), "team", "site", "index.json"), "utf8")).toBe("{}");
    expect(pulls("south")).toBe(200);
    expect(await servers.ask<RegistryOverview>("GET", URL)).toMatchObject({
      state: "answering",
      settings: "applied",
      accesses: { total: 1, ended: 0 },
    });
    // The copy it leaves is one of a registry, which the backup of that server goes on leaving out.
    expect(listRetainedVolumes(servers.context.deps.db)).toMatchObject([
      { name: "shop_images_data", kind: "registry" },
    ]);
    const file = (await servers.context.deps.proxy.readAll()).find((one) => one.file === "shop__images.yaml");
    expect(JSON.stringify(file)).toContain(JSON.stringify(registryRule(HOST)));
  });
});

describe("moving a registry that has a copy, or the copy", () => {
  const COPY = "/projects/shop/services/spare";
  const tags = (server: string, name: string) => {
    const { deps } = servers.on(server);
    const zot = simulatedZotOf(deps, findService(deps.db, "shop", name)?.id ?? "");
    return (zot.images.get("team/site") ?? []).map(({ tag }) => tag).sort();
  };
  const look = () => servers.ask<RegistryCopies>("GET", `${COPY}/registry/copies`);

  /** What happens every five minutes, until the copy has done what comes of it. */
  async function turn(server: string) {
    await keeperOf(servers.context.deps).run();
    const { deps } = servers.on(server);
    await copierOf(deps).settled(findService(deps.db, "shop", "spare")?.id ?? "");
  }

  beforeEach(async () => {
    const { deps } = servers.context;
    simulatedZotOf(deps, findService(deps.db, "shop", "images")?.id ?? "").push("team/site", "v1", {
      pushedAt: "2026-05-01T08:00:00Z",
    });
    await servers.ask("POST", `${URL}/copies`, { name: "spare" });
    await until(
      async () => (await servers.ask<RegistryOverview>("GET", `${COPY}/registry`)).state,
      (state) => state === "answering",
    );
    await turn("main");
    expect(tags("main", "spare")).toEqual(["v1"]);
  });

  it("leaves the copy what it needs to go on, wherever each of them is", async () => {
    // The images of a real one are in its volume. Those of the stand-in are not, so they are sent again.
    const again = (server: string, name: string, tag: string) => {
      const { deps } = servers.on(server);
      simulatedZotOf(deps, findService(deps.db, "shop", name)?.id ?? "").push("team/site", tag, {
        pushedAt: "2026-05-02T08:00:00Z",
      });
    };

    const copy = await servers.move("south", { service: "spare", confirm: "spare", privateNetwork: false });
    expect(copy.error, copy.log).toBeNull();
    const ledger = join(
      servers.on("south").dataDir,
      ...["projects", "shop", "spare", "volumes", "data", ".opsifier-copy.json"],
    );
    expect(JSON.parse(readFileSync(ledger, "utf8"))).toMatchObject({
      images: { "team/site": { v1: { sentAt: "2026-05-01T08:00:00.000Z" } } },
    });
    await turn("south");
    expect(tags("south", "spare")).toEqual(["v1"]);
    expect(await look()).toMatchObject({
      original: { service: "images", node: null, state: "answering" },
      copies: [{ service: "spare", node: "south", state: "current", sameServer: false }],
    });

    const original = await servers.move("south", {
      service: "images",
      confirm: "images",
      privateNetwork: false,
    });
    expect(original.error, original.log).toBeNull();
    again("south", "images", "v1");
    again("south", "images", "v2");
    await turn("south");
    expect(tags("south", "spare")).toEqual(["v1", "v2"]);
    expect(await look()).toMatchObject({
      original: { service: "images", node: "south", state: "answering" },
      copies: [{ node: "south", state: "current", sameServer: true }],
    });
  }, 20_000);
});

describe("moving a registry to another project", () => {
  it("keeps its accesses, since servers pull with them, and those of the project see them", async () => {
    await servers.ask("POST", "/projects", { name: "tools" });
    await servers.run("POST", "/projects/shop/services/images/stop");

    const moved = await servers.ask<{ activeAction: ActionEntry }>(
      "POST",
      "/projects/shop/services/images/rename",
      { projectName: "tools", name: "images" },
    );
    expect((await servers.finished(moved.activeAction.id)).status).toBe("succeeded");
    expect((await servers.run("POST", "/projects/tools/services/images/start")).status).toBe("succeeded");

    expect(pulls("main", "tools")).toBe(200);
    const { accesses } = await servers.ask<{ accesses: object[] }>(
      "GET",
      "/projects/tools/services/images/registry/accesses",
    );
    expect(accesses).toMatchObject([{ name: "builder", images: ["team/*"] }]);
  });
});

describe("duplicating the project of a registry", () => {
  it("makes one that is empty and closed, whose panel has a password of its own", async () => {
    const rules = [{ images: "*", tags: "*", keep: { type: "days", days: 14 } }];
    await servers.ask("PUT", "/projects/shop/services/images/registry/cleanup", { rules });
    const action = await servers.run("POST", "/projects/shop/duplicate", { name: "copy", data: "copy" });
    expect(action.status, action.log).toBe("succeeded");
    expect(action.log).toContain("its images and its accesses stay with the source");

    const overview = await servers.ask<RegistryOverview>("GET", "/projects/copy/services/images/registry");
    expect(overview).toMatchObject({ state: "answering", images: 0, accesses: { total: 0, ended: 0 } });
    expect(pulls("main", "copy")).toBe(401);
    const { db } = servers.context.deps;
    const rulesOf = (project: string) =>
      findService(db, project, "images")?.spec.registry?.cleanup.rules.length;
    expect([rulesOf("shop"), rulesOf("copy")]).toEqual([1, 0]);
    const passwordOf = (project: string) =>
      findService(db, project, "images")?.spec.registry?.panelPasswordHash;
    expect(passwordOf("copy")).toBeDefined();
    expect(passwordOf("copy")).not.toBe(passwordOf("shop"));
  });
});
