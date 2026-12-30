import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ActionPage, CreatedApiKey, ServiceDetail, TagsToPull } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeTools } from "../../../core/tools";
import { apiErrorOf, call } from "../../../testing/harness";
import { serviceRedactor } from "../../services/masking";
import { findService } from "../../services/repo";
import { changeRegistry } from "../copies/operations";
import { REGISTRY_SERVICES_PASSWORD_CONTEXT } from "../spec";
import { PROJECT, REGISTRY, type RegistryTestContext, setupRegistryTests } from "../testing";
import { registryKeeperOf } from "./keeper";
import { fill, type SharingTests, sharing, watchPulls } from "./testing";
import { workingOn } from "./testing-apps";

const HOST = "images.example.com";
const IMAGES = `${PROJECT}/${REGISTRY}`;
const ACCOUNT = "opsifier-services";

let test: RegistryTestContext;
let admin: SharingTests;
let digests: string[];

const { send, makeApp, deploy, running, answerOn, member } = workingOn(() => test);
const now = () => test.context.deps.now();
const registryOf = () => {
  const record = findService(test.context.deps.db, PROJECT, REGISTRY);
  if (record?.spec.registry == null) {
    throw new Error("The registry is gone");
  }
  return record.spec.registry;
};
const passwordOf = () =>
  test.context.deps.secrets.unseal(
    registryOf().services?.sealedPassword ?? "",
    REGISTRY_SERVICES_PASSWORD_CONTEXT,
  );
const passwordsFile = () =>
  readFile(
    join(test.context.dataDir, "projects", PROJECT, REGISTRY, "files", "registry", "htpasswd"),
    "utf8",
  );
const asServices = (method: string, path: string) => test.as(ACCOUNT, passwordOf(), method, path).status;
const activity = async (query = "") => (await test.api<ActionPage>(`/actions?limit=100${query}`)).body.items;

beforeEach(async () => {
  test = await setupRegistryTests();
  admin = sharing(send);
  await test.deployRegistry();
  await answerOn(HOST);
  digests = fill(test.zot(), now(), "team/site", "v1", "v2");
  fill(test.zot(), now(), "other/tool", "v1");
});

afterEach(() => test.close());

const sharesUrl = `/projects/${PROJECT}/services/${REGISTRY}/registry/projects`;

describe("opening a registry to the projects of its panel", () => {
  it("starts with none of them, and without an account for their services", async () => {
    await makeApp("site/web");
    const shares = await admin.shares(IMAGES);
    expect(shares).toMatchObject({
      shares: [],
      hidden: 0,
      missing: [],
      projects: [PROJECT, "site"],
      everywhere: true,
    });
    expect(shares.addresses[0]).toEqual({ host: HOST, services: 0 });
    expect(await passwordsFile()).not.toContain(ACCOUNT);
    expect(registryOf().services).toBeNull();
    expect((await admin.imagesFor("site")).registries).toEqual([]);
  });

  it("lets their services read what is open to them together, and no more", async () => {
    await makeApp("site/web");
    await makeApp("lab/web");
    const saved = await admin.open(IMAGES, "site", "team/*");
    expect(saved).toMatchObject({ settings: "applied", shares: [{ project: "site", images: ["team/*"] }] });
    expect(asServices("GET", "/v2/team/site/manifests/v1")).toBe(200);
    expect(asServices("GET", "/v2/other/tool/manifests/v1")).toBe(403);
    expect(asServices("POST", "/v2/team/site/blobs/uploads/")).toBe(403);
    expect(asServices("DELETE", "/v2/team/site/manifests/v1")).toBe(403);

    const password = passwordOf();
    const both = await admin.open(IMAGES, "lab", "other/tool");
    expect(both.shares.map(({ project }) => project)).toEqual(["lab", "site"]);
    expect(passwordOf()).toBe(password);
    expect(asServices("GET", "/v2/other/tool/manifests/v1")).toBe(200);

    // What a project could take before is replaced, not added to.
    await admin.open(IMAGES, "site", "team/other");
    expect(asServices("GET", "/v2/team/site/manifests/v1")).toBe(403);
  });

  it("drops the account with the last of them, and draws another password after that", async () => {
    await makeApp("site/web");
    await admin.open(IMAGES, "site", "team/*");
    const password = passwordOf();
    expect((await admin.close(IMAGES, "site")).shares).toEqual([]);
    expect(await passwordsFile()).not.toContain(ACCOUNT);
    expect(test.as(ACCOUNT, password, "GET", "/v2/").status).toBe(401);

    await admin.open(IMAGES, null, "*");
    expect(passwordOf()).not.toBe(password);
    expect(test.as(ACCOUNT, password, "GET", "/v2/").status).toBe(401);
    expect(asServices("GET", "/v2/other/tool/manifests/v1")).toBe(200);
  });

  it("never shows the password, nor lets somebody take the account's name", async () => {
    await makeApp("site/web");
    const saved = await admin.open(IMAGES, "site", "team/*");
    const said = [
      saved,
      await admin.shares(IMAGES),
      (await send("GET", `/projects/${PROJECT}/services/${REGISTRY}/registry/accesses`)).body,
      (await send("GET", `/projects/${PROJECT}/services/${REGISTRY}`)).body,
      await admin.imagesFor("site"),
      await activity(),
    ];
    expect(JSON.stringify(said)).not.toContain(passwordOf());
    expect(JSON.stringify(said)).not.toContain(ACCOUNT);
    const taken = await send("POST", `/projects/${PROJECT}/services/${REGISTRY}/registry/accesses`, {
      name: ACCOUNT,
      images: ["*"],
      level: "pull",
    });
    expect(taken.status).toBe(400);
    const redact = serviceRedactor(test.context.deps, { projectName: "site", serviceName: "web" });
    expect(redact.apply(`with ${passwordOf()}.`)).not.toContain(passwordOf());
  });

  it("says in both projects what was opened, and to neither who the other is", async () => {
    await makeApp("site/web");
    await admin.open(IMAGES, "site", "team/*");
    await admin.close(IMAGES, "site");
    const titles = async (query: string) =>
      (await activity(`&type=registry.share${query}`)).map(({ title }) => title);
    expect(await titles(`&projectName=${PROJECT}`)).toEqual([
      `Close ${IMAGES} to another project`,
      `Open ${IMAGES} to another project`,
    ]);
    expect(await titles("&projectName=site")).toEqual([
      `Close ${HOST} to this project`,
      `Open team/* of ${HOST} to this project`,
    ]);
    await admin.open(IMAGES, null, "team/*");
    expect((await titles(`&projectName=${PROJECT}`))[0]).toBe(`Open ${IMAGES} to every project, for team/*`);
  });

  it("refuses what makes no sense, and more than it can hold", async () => {
    await makeApp("site/web");
    for (const body of [
      { project: "site", images: ["Team/Site"] },
      { project: "site", images: ["*/site"] },
      { project: "site" },
      { images: ["team/*"] },
    ]) {
      expect((await send("PUT", sharesUrl, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await send("PUT", sharesUrl, { project: "nowhere", images: ["team/*"] })).status).toBe(404);

    const since = new Date(now()).toISOString();
    changeRegistry(
      test.context.deps,
      findService(test.context.deps.db, PROJECT, REGISTRY)?.id ?? "",
      (one) => ({
        ...one,
        shares: Array.from({ length: 500 }, (_, index) => ({ project: `p${index}`, images: ["a/*"], since })),
      }),
    );
    const full = await send("PUT", sharesUrl, { project: "site", images: ["team/*"] });
    expect(full.status).toBe(409);
    expect(apiErrorOf(full).code).toBe("too_many_registry_shares");
  });

  it("is not for a copy, which goes by what its original has", async () => {
    await makeApp("site/web");
    const { deps } = test.context;
    changeRegistry(deps, findService(deps.db, PROJECT, REGISTRY)?.id ?? "", (registry) => ({
      ...registry,
      copyOf: {
        id: "other",
        projectName: PROJECT,
        serviceName: "first",
        sealedPassword: deps.secrets.seal("x", "registry-copy-password"),
        passwordHash: "x",
        url: null,
        currentAt: null,
        isNew: true,
        hadPlace: false,
        standby: null,
        serving: null,
      },
    }));
    const refused = await send("PUT", sharesUrl, { project: "site", images: ["team/*"] });
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused)).toMatchObject({
      code: "registry_is_copy",
      params: { service: REGISTRY, original: `${PROJECT}/first` },
    });
    expect((await admin.shares(IMAGES)).projects).toEqual([]);
  });
});

describe("who may open a registry", () => {
  beforeEach(async () => {
    await makeApp("site/web");
    await makeApp("lab/web");
    await admin.open(IMAGES, "site", "team/*");
    await admin.open(IMAGES, "lab", "team/*");
  });

  it("takes a maintainer of its project, for projects they work on", async () => {
    const ada = await member([PROJECT, "maintainer"], ["site", "operator"]);
    const seen = await ada<{ projects: string[] }>("GET", sharesUrl);
    // The other project is counted, and stays unnamed.
    expect(seen.body).toMatchObject({
      shares: [{ project: "site" }],
      hidden: 1,
      projects: [PROJECT, "site"],
      everywhere: false,
    });
    expect((await ada("PUT", sharesUrl, { project: "site", images: ["other/*"] })).status).toBe(200);
    expect((await ada("PUT", sharesUrl, { project: "site", images: [] })).status).toBe(200);
    expect((await ada("PUT", sharesUrl, { project: "lab", images: ["team/*"] })).status).toBe(404);
    expect((await ada("PUT", sharesUrl, { project: "lab", images: [] })).status).toBe(404);
    const all = await ada("PUT", sharesUrl, { project: null, images: ["team/*"] });
    expect(all.status).toBe(403);
    expect(apiErrorOf(all).code).toBe("registry_share_forbidden");
    // What an administrator opened to every project, whoever answers for the registry can close.
    await admin.open(IMAGES, null, "team/*");
    expect((await ada("PUT", sharesUrl, { project: null, images: [] })).status).toBe(200);
    expect((await admin.shares(IMAGES)).shares).toMatchObject([{ project: "lab" }]);
  });

  it("refuses somebody who only looks at the other project, or only works on the registry's", async () => {
    const looks = await member([PROJECT, "maintainer"], ["site", "viewer"]);
    const refused = await looks("PUT", sharesUrl, { project: "site", images: ["other/*"] });
    expect(refused.status).toBe(403);
    expect(apiErrorOf(refused).code).toBe("registry_share_forbidden");

    const works = await member([PROJECT, "operator"], ["site", "maintainer"]);
    expect((await works("PUT", sharesUrl, { project: "site", images: ["other/*"] })).status).toBe(403);
    const seen = await works<{ shares: unknown[]; projects: string[]; everywhere: boolean }>(
      "GET",
      sharesUrl,
    );
    expect(seen.body).toMatchObject({ projects: [], everywhere: false, hidden: 1 });

    const stranger = await member(["site", "maintainer"]);
    expect((await stranger("GET", sharesUrl)).status).toBe(404);
  });

  it("is never for an API key, which can look", async () => {
    const key = await send<CreatedApiKey>("POST", "/me/api-keys", { name: "program", level: "write" });
    const withKey = (method: string, path: string, body?: unknown) =>
      call(test.context.app, `/api/v1${path}`, {
        method,
        body,
        headers: { authorization: `Bearer ${key.body.token}` },
      });
    expect((await withKey("GET", sharesUrl)).status).toBe(200);
    expect((await withKey("GET", "/projects/site/images-to-pull")).status).toBe(200);
    expect((await withKey("PUT", sharesUrl, { project: "site", images: ["other/*"] })).status).toBe(403);
    expect((await withKey("PUT", sharesUrl, { project: "site", images: [] })).status).toBe(403);
  });
});

describe("a service whose image is in a registry of its panel", () => {
  it("is deployed with no password given for it", async () => {
    await makeApp("site/web");
    await admin.open(IMAGES, "site", "team/*");
    const pulls = watchPulls(test.context.docker);
    const saved = await admin.setImage("site/web", `${HOST}/team/site:v2`);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const deployed = await deploy("site/web");
    expect(deployed.status, deployed.log).toBe("succeeded");

    expect(pulls).toEqual([{ image: `${HOST}/team/site:v2`, as: ACCOUNT }]);
    expect(deployed.log).not.toContain(passwordOf());
    const record = findService(test.context.deps.db, "site", "web");
    expect(record?.deployed?.digest).toBe(`${HOST}/team/site@${digests[1]}`);
    expect(record?.spec.source).toMatchObject({ username: null, sealedPassword: null });
  });

  it("is refused where its project has no right, with the way to give it one", async () => {
    await makeApp("site/web");
    await makeApp("lab/web");
    await admin.open(IMAGES, "lab", "*");
    const refused = await admin.setImage("site/web", `${HOST}/team/site:v2`);
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused)).toMatchObject({
      code: "image_not_shared",
      fields: { image: "Not open to this project" },
      params: { registry: `${IMAGES} (${HOST})`, image: "team/site", project: "site" },
    });
    expect(findService(test.context.deps.db, "site", "web")?.spec.source).toBeNull();

    // Somebody with no part in the registry's project hears its address, which they typed, and no more.
    const guest = await member(["site", "maintainer"]);
    const unseen = await sharing(guest).setImage("site/web", `${HOST}/team/site:v2`);
    expect(apiErrorOf(unseen).params).toEqual({ registry: HOST, image: "team/site", project: "site" });
    expect(JSON.stringify(unseen.body)).not.toContain(IMAGES);
  });

  it("goes by the password it was given, before anything else", async () => {
    await makeApp("site/web");
    const ci = await test.createAccess("ci", { images: ["other/*"], level: "pull", expiresAt: null });
    const pulls = watchPulls(test.context.docker);
    const typed = { username: "ci", password: ci.password };
    const saved = await admin.setImage("site/web", `${HOST}/other/tool:v1`, typed);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await deploy("site/web")).status).toBe("succeeded");

    // Even where it opens less than what the project can take.
    await admin.open(IMAGES, "site", "team/*");
    expect((await admin.setImage("site/web", `${HOST}/team/site:v1`, typed)).status).toBe(200);
    const failed = await deploy("site/web");
    expect(failed.status).toBe("failed");
    expect(failed.error).not.toContain("not open to the project");
    expect(pulls.map(({ as }) => as)).toEqual(["ci", "ci"]);
  });

  it("does not take the name of an address for a refusal, when what answers there lets anybody in", async () => {
    await makeApp("site/web");
    test.context.docker.askRegistry = () => undefined;
    expect((await admin.setImage("site/web", `${HOST}/team/site:v1`)).status).toBe(200);
    expect((await deploy("site/web")).status).toBe("succeeded");
  });

  it("runs on when its project loses its right, and is not deployed again", async () => {
    await makeApp("site/web");
    await admin.open(IMAGES, "site", "team/*");
    await running("site/api", `${HOST}/team/site:v1`);
    const closed = await admin.close(IMAGES, "site");
    expect(closed.shares).toEqual([]);

    expect(await send("GET", "/projects/site/services/api")).toMatchObject({ body: { status: "running" } });
    const refused = await deploy("site/api");
    expect(refused.status).toBe("failed");
    expect(refused.error).toContain("not open to the project site");
    expect(refused.error).toContain("Accesses tab");
    expect(refused.error).not.toContain(IMAGES);

    // Nothing is taken from a registry to stop, start or restart what is there.
    for (const what of ["restart", "stop", "start"]) {
      const done = await test.run(`/projects/site/services/api/${what}`);
      expect(done.status, `${what}: ${done.log}`).toBe("succeeded");
    }
  });

  it("does not follow a name to a project made later", async () => {
    await makeApp("site/web");
    await admin.open(IMAGES, "site", "team/*");
    expect((await admin.setImage("site/web", `${HOST}/team/site:v1`)).status).toBe(200);
    await test.run("/projects/site/services/web", "DELETE", { confirm: "web" });
    const gone = await test.run("/projects/site", "DELETE", { confirm: "site" });
    expect(gone.status, gone.log).toBe("succeeded");
    test.context.advance(60_000);

    await makeApp("site/web");
    expect((await admin.shares(IMAGES)).shares).toEqual([]);
    expect(apiErrorOf(await admin.setImage("site/web", `${HOST}/team/site:v1`)).code).toBe(
      "image_not_shared",
    );
    expect(registryOf().shares).toHaveLength(1);
    await registryKeeperOf(test.context.deps).run();
    expect(registryOf()).toMatchObject({ shares: [], services: null });
  });

  it("takes its image in a copy of its project too, which is opened what was open to it", async () => {
    await makeApp("site/web");
    await admin.open(IMAGES, "site", "team/*");
    await running("site/api", `${HOST}/team/site:v1`);
    const copied = await test.run("/projects/site/duplicate", "POST", { name: "site-copy" });
    expect(copied.status, copied.log).toBe("succeeded");
    expect(copied.log).toContain(`team/* of ${HOST} is open to the copy as well`);
    expect((await admin.shares(IMAGES)).shares).toMatchObject([
      { project: "site", images: ["team/*"], relying: 1 },
      { project: "site-copy", images: ["team/*"], relying: 1 },
    ]);
    const said = (await activity()).filter(({ type }) => type === "registry.share");
    expect(said.filter(({ projectName }) => projectName === "site-copy")).toHaveLength(1);

    // It is a share of its own, which is taken back by itself.
    await admin.close(IMAGES, "site-copy");
    expect((await deploy("site-copy/api")).error).toContain("not open to the project site-copy");
    expect((await deploy("site/api")).status).toBe("succeeded");
  });
});

describe("a registry that does not answer", () => {
  const stop = async () => {
    const stopped = await test.run(`/projects/${PROJECT}/services/${REGISTRY}/stop`);
    expect(stopped.status, stopped.log).toBe("succeeded");
  };

  it("keeps nobody from deploying again an image this server has, written with its digest", async () => {
    await makeApp("site/web");
    await admin.open(IMAGES, "site", "team/*");
    const pinned = `${HOST}/team/site:v1@${digests[0]}`;
    await running("site/api", pinned);
    await running("site/tagged", `${HOST}/team/site:v1`);
    await stop();

    const pulls = watchPulls(test.context.docker);
    const again = await deploy("site/api");
    expect(again.status, again.log).toBe("succeeded");
    expect(again.log).toContain("is on this server already");
    // Another service of a project it is open to can have it too.
    await makeApp("site/twin");
    expect((await admin.setImage("site/twin", pinned)).status).toBe(200);
    expect((await deploy("site/twin")).status).toBe("succeeded");
    expect(pulls).toEqual([]);

    // Only the registry knows what a tag means now.
    const tagged = await deploy("site/tagged");
    expect(tagged.status).toBe("failed");
    expect(tagged.error).toContain("connection refused");
  });

  it("does not give a project an image another one brought to this server", async () => {
    const pinned = `${HOST}/team/site@${digests[0]}`;
    const ci = await test.createAccess("ci", { images: ["team/*"], level: "pull", expiresAt: null });
    await running("lab/web", pinned, { username: "ci", password: ci.password });
    await makeApp("site/web");
    test.context.docker.failNext("publishedPlatforms");
    expect(apiErrorOf(await admin.setImage("site/web", pinned)).code).toBe("image_not_shared");
    // Saved while it was open to it, and closed since.
    await admin.open(IMAGES, "site", "team/*");
    expect((await admin.setImage("site/web", pinned)).status).toBe(200);
    await admin.close(IMAGES, "site");
    const refused = await deploy("site/web");
    expect(refused.status).toBe("failed");
    expect(refused.error).toContain("not open to the project site");
  });

  it("is the same with any other registry, for a service that ran the image before", async () => {
    const { docker } = test.context;
    await running("site/web", "nginx:1.27");
    const digest = findService(test.context.deps.db, "site", "web")?.deployed?.digest ?? "";
    expect(digest).toMatch(/^nginx@sha256:/);
    expect((await admin.setImage("site/web", digest)).status).toBe(200);
    const pulls = watchPulls(docker);
    expect((await deploy("site/web")).status).toBe("succeeded");
    expect(pulls).toEqual([]);

    // One that never did has the registry asked, whoever brought the image here.
    await makeApp("lab/web");
    expect((await admin.setImage("lab/web", digest)).status).toBe(200);
    expect((await deploy("lab/web")).status).toBe("succeeded");
    expect(pulls).toEqual([{ image: digest, as: null }]);
  });

  it("brings nothing new under another address, as long as the digest is the same", async () => {
    await answerOn(HOST, "mirror.example.com");
    await makeApp("site/web");
    await admin.open(IMAGES, "site", "team/*");
    await running("site/api", `${HOST}/team/site@${digests[0]}`);
    const before = findService(test.context.deps.db, "site", "api")?.deployed;
    expect((await admin.setImage("site/api", `mirror.example.com/team/site@${digests[0]}`)).status).toBe(200);
    expect((await deploy("site/api")).status).toBe("succeeded");
    const after = findService(test.context.deps.db, "site", "api")?.deployed;
    expect(after?.imageId).toBe(before?.imageId);
    expect(after?.digest).toBe(`mirror.example.com/team/site@${digests[0]}`);
  });
});

describe("the images a project can take", () => {
  beforeEach(async () => {
    await makeApp("site/web");
    await makeApp("lab/web");
    fill(test.zot(), now() + 1000, "team/api", "v7");
    await admin.open(IMAGES, "site", "team/*");
  });

  it("are listed with their address, the last sent first, and only those", async () => {
    expect(await admin.imagesFor("site")).toMatchObject({
      images: [
        { image: `${HOST}/team/api`, newestTag: "v7" },
        { image: `${HOST}/team/site`, newestTag: "v2" },
      ],
      found: 2,
      total: 2,
      partial: false,
      registries: [{ address: HOST, state: "answering", project: PROJECT, service: REGISTRY }],
    });
    expect((await admin.imagesFor("site", "?search=SITE")).images).toHaveLength(1);
    expect(await admin.imagesFor("lab")).toMatchObject({ images: [], registries: [] });

    const guest = sharing(await member(["site", "viewer"]));
    expect((await guest.imagesFor("site")).registries).toEqual([
      { address: HOST, state: "answering", project: null, service: null },
    ]);
  });

  it("have their versions, the last sent first", async () => {
    const tags = (project: string, image: string) =>
      send<TagsToPull>("GET", `/projects/${project}/images-to-pull/tags?image=${encodeURIComponent(image)}`);
    const read = await tags("site", `${HOST}/team/site`);
    expect(read.body, JSON.stringify(read.body)).toMatchObject({
      image: `${HOST}/team/site`,
      found: 2,
      tags: [
        { tag: "v2", digest: digests[1] },
        { tag: "v1", digest: digests[0] },
      ],
    });
    expect(Object.keys(read.body.tags[0] ?? {}).sort()).toEqual([
      "bytes",
      "digest",
      "platforms",
      "pushedAt",
      "tag",
    ]);
    // One it can't take, one that isn't there and one of any other registry are all the same to it.
    for (const [project, image] of [
      ["site", `${HOST}/other/tool`],
      ["site", `${HOST}/team/none`],
      ["site", "ghcr.io/team/site"],
      ["site", "nginx"],
      ["lab", `${HOST}/team/site`],
    ] as const) {
      expect((await tags(project, image)).status, `${project} ${image}`).toBe(404);
    }
    await test.run(`/projects/${PROJECT}/services/${REGISTRY}/stop`);
    const silent = await tags("site", `${HOST}/team/site`);
    expect(silent.status).toBe(503);
    expect(apiErrorOf(silent).code).toBe("registry_unreachable");
  });

  it("are fewer when a registry says nothing, which is told and holds up nothing", async () => {
    await test.run(`/projects/${PROJECT}/services/${REGISTRY}/stop`);
    expect(await admin.imagesFor("site")).toMatchObject({
      images: [],
      registries: [{ address: HOST, state: "stopped" }],
    });
    await answerOn();
    expect((await admin.imagesFor("site")).registries).toMatchObject([
      { address: null, state: "no-address" },
    ]);
  });
});

describe("how many services count on a share", () => {
  it("leaves out those with a password of their own, and says which would be left without", async () => {
    const ci = await test.createAccess("ci", { images: ["*"], level: "pull", expiresAt: null });
    await makeApp("site/web");
    await admin.open(IMAGES, "site", "team/*");
    await running("site/api", `${HOST}/team/site:v1`);
    await running("site/own", `${HOST}/team/site:v1`, { username: "ci", password: ci.password });
    await running("lab/web", "nginx:1.27");
    const [own] = (await admin.shares(IMAGES)).shares;
    expect(own).toEqual({ project: "site", images: ["team/*"], services: 1, relying: 1 });

    // Opened to everybody as well, nothing hangs on it any more.
    const both = await admin.open(IMAGES, null, "team/site");
    expect(both.shares).toEqual([
      { project: null, images: ["team/site"], services: 1, relying: 0 },
      { project: "site", images: ["team/*"], services: 1, relying: 0 },
    ]);
    // Without its address, those with a password don't find their image either.
    expect(both.addresses[0]).toEqual({ host: HOST, services: 2 });
  });
});

describe("a stack with images of a registry of its panel", () => {
  const url = "/projects/site/services/stack";
  const stack = (...lines: string[]) => `services:\n${lines.map((line) => `  ${line}\n`).join("")}`;
  const override = () =>
    readFile(join(test.context.dataDir, "projects", "site", "stack", "docker-compose.override.yml"), "utf8");

  const save = (content: string) => send("PUT", `${url}/compose/source`, { type: "inline", content });

  beforeEach(async () => {
    await send("POST", "/projects", { name: "site" });
    const made = await send<ServiceDetail>("POST", "/projects/site/compose", { name: "stack" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
  });

  it("is refused as it is saved, by the images that are not open to its project", async () => {
    const refused = await save(stack("web:", "  image: nginx:1.27", "api:", `  image: ${HOST}/team/site:v1`));
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused)).toMatchObject({
      code: "image_not_shared",
      fields: { content: "Not open to this project" },
      params: { image: "team/site", project: "site" },
    });
    await admin.open(IMAGES, "site", "team/*");
    expect((await save(stack("api:", `  image: ${HOST}/team/site:v1`))).status).toBe(200);
  });

  it("has them pulled by the panel, which Compose is told nothing of", async () => {
    await admin.open(IMAGES, "site", "team/*");
    const content = stack("web:", "  image: nginx:1.27", "api:", `  image: ${HOST}/team/site:v1`);
    expect((await save(content)).status).toBe(200);
    const pulls = watchPulls(test.context.docker);
    const { calls } = test.context.deps.tools as FakeTools;
    const deployed = await deploy("site/stack");
    expect(deployed.status, deployed.log).toBe("succeeded");
    expect(pulls).toEqual([{ image: `${HOST}/team/site:v1`, as: ACCOUNT }]);
    const written = await override();
    expect(written.match(/pull_policy: \w+/g)).toEqual(["pull_policy: always", "pull_policy: never"]);
    const told = JSON.stringify(calls) + written + deployed.log;
    expect(told).not.toContain(passwordOf());

    const forced = await deploy("site/stack", { force: true });
    expect(forced.status, forced.log).toBe("succeeded");
    const up = calls.filter(({ args }) => args.includes("up")).at(-1)?.args ?? [];
    expect(up).toContain("--force-recreate");
    expect(up).not.toContain("--pull");
  });

  it("is deployed again while the registry is stopped, as long as its file gives the digest", async () => {
    await admin.open(IMAGES, "site", "team/*");
    const image = `${HOST}/team/site:v1`;
    expect((await save(stack("api:", `  image: ${image}@${digests[0]}`))).status).toBe(200);
    expect((await deploy("site/stack")).status).toBe("succeeded");
    const stopped = await test.run(`/projects/${PROJECT}/services/${REGISTRY}/stop`);
    expect(stopped.status, stopped.log).toBe("succeeded");

    const pulls = watchPulls(test.context.docker);
    const again = await deploy("site/stack", { force: true });
    expect(again.status, again.log).toBe("succeeded");
    expect(pulls).toEqual([]);
    expect(await override()).toContain("pull_policy: never");

    expect((await save(stack("api:", `  image: ${image}`))).status).toBe(200);
    const tagged = await deploy("site/stack");
    expect(tagged.status).toBe("failed");
    expect(tagged.error).toContain("connection refused");
  });

  it("gets the build of an image that its file asks for, under each name of it", async () => {
    await admin.open(IMAGES, "site", "team/*");
    const image = `${HOST}/team/site:v1`;
    const files = ["linux/amd64", null].map((platform, index) => [
      `app${index}:`,
      `  image: ${image}`,
      ...(platform === null ? [] : [`  platform: ${platform}`]),
    ]);
    expect((await save(stack(...files.flat()))).status).toBe(200);
    const pull = vi.spyOn(test.context.docker, "pullImage");
    const deployed = await deploy("site/stack");
    expect(deployed.status, deployed.log).toBe("succeeded");
    expect(pull.mock.calls.map(([name, options]) => [name, options?.platform])).toEqual([
      [image, "linux/amd64"],
      [image, undefined],
    ]);
  });

  it("is refused at its deployment when they were closed since, and says which", async () => {
    await admin.open(IMAGES, "site", "team/*");
    expect((await save(stack("api:", `  image: ${HOST}/team/site:v1`))).status).toBe(200);
    expect((await deploy("site/stack")).status).toBe("succeeded");
    await admin.close(IMAGES, "site");
    const refused = await deploy("site/stack");
    expect(refused.status).toBe("failed");
    expect(refused.error).toContain("team/site is not open to the project site");
  });
});
