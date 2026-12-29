import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ActionEntry,
  RegistryAccessWithPassword,
  RegistryOverview,
  ServiceDetail,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TestContext } from "../../testing/harness";
import { answerPages, Servers } from "../project-move/testing";
import { listRetainedVolumes } from "../retained-volumes/repo";
import { registryRule } from "../services/compile/registry";
import { findService } from "../services/repo";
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
    const action = await servers.run("POST", "/projects/shop/duplicate", { name: "copy", data: "copy" });
    expect(action.status, action.log).toBe("succeeded");
    expect(action.log).toContain("its images and its accesses stay with the source");

    const overview = await servers.ask<RegistryOverview>("GET", "/projects/copy/services/images/registry");
    expect(overview).toMatchObject({ state: "answering", images: 0, accesses: { total: 0, ended: 0 } });
    expect(pulls("main", "copy")).toBe(401);
    const { db } = servers.context.deps;
    const passwordOf = (project: string) =>
      findService(db, project, "images")?.spec.registry?.panelPasswordHash;
    expect(passwordOf("copy")).toBeDefined();
    expect(passwordOf("copy")).not.toBe(passwordOf("shop"));
  });
});
