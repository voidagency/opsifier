import { mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ActionPage,
  CreatedApiKey,
  ImageUsers,
  RegistryAccessList,
  RegistryAccessWithPassword,
  RegistryImageDetail,
  RegistryImagePage,
  SavedRegistryAccess,
  ServiceDetail,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiErrorOf, call, signInMember, TEST_EMAIL, TEST_ORIGIN } from "../../testing/harness";
import { insertReleaseRow } from "../releases/repo";
import { effectiveOf, recordApplied } from "../services/applied";
import { REGISTRY_IMAGE, REGISTRY_PANEL_USER, REGISTRY_START_MARK } from "../services/compile/registry";
import { serviceRedactor } from "../services/masking";
import { findService, saveServiceSpec } from "../services/repo";
import { sweepRegistries } from "./apply";
import { followRegistryImage } from "./service";
import { REGISTRY_PANEL_PASSWORD_CONTEXT } from "./spec";
import { PROJECT, REGISTRY, REGISTRY_URL, type RegistryTestContext, setupRegistryTests } from "./testing";

const HOUR = 3_600_000;
const STACK = `${PROJECT}_${REGISTRY}`;

let test: RegistryTestContext;

beforeEach(async () => {
  test = await setupRegistryTests();
});

afterEach(() => test.close());

const serviceUrl = `/projects/${PROJECT}/services/${REGISTRY}`;
const folder = (...parts: string[]) => join(test.context.dataDir, "projects", PROJECT, REGISTRY, ...parts);
const settingsFile = (name: string) => readFile(folder("files", "registry", name), "utf8");
const recordOf = (name = REGISTRY) => {
  const record = findService(test.context.deps.db, PROJECT, name);
  if (record === undefined) {
    throw new Error(`There is no service named ${name}`);
  }
  return record;
};
const inHours = (hours: number) => new Date(test.context.deps.now() + hours * HOUR).toISOString();
const activity = async () => (await test.api<ActionPage>("/actions?limit=100")).body.items;

/** Signs in as somebody with this role in the project, and asks as them. */
async function asMember(role: "viewer" | "operator" | "maintainer") {
  const cookie = await signInMember(test.context.app, test.cookie, `${role}@example.com`, [
    { project: PROJECT, role },
  ]);
  return <T = unknown>(path: string, method = "GET", body?: unknown) =>
    call<T>(test.context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });
}

describe("creating a registry", () => {
  it("runs one task of the pinned image, on a volume of its own, and answers on a domain", async () => {
    const detail = await test.deployRegistry();

    expect(detail).toMatchObject({
      type: "registry",
      status: "running",
      replicas: { running: 1, desired: 1 },
    });
    expect(recordOf().spec.source).toMatchObject({ type: "image", image: REGISTRY_IMAGE });
    const swarm = await test.context.docker.inspectService(STACK);
    expect(swarm?.spec.TaskTemplate.ContainerSpec.Mounts).toEqual([
      expect.objectContaining({ Type: "volume", Source: `${STACK}_data`, Target: "/var/lib/registry" }),
      { Type: "bind", Source: folder("files", "registry"), Target: "/etc/zot", ReadOnly: true },
    ]);
    expect((await test.overview()).address).toMatch(/^shop-images\./);
  });

  it("starts closed to everyone but the panel, whose password is nowhere to be read", async () => {
    await test.deployRegistry();

    const passwords = (await settingsFile("htpasswd")).trim().split("\n");
    expect(passwords.map((line) => line.split(":")[0])).toEqual([
      REGISTRY_PANEL_USER,
      expect.stringMatching(/^opsifier-check-[0-9a-f]{16}$/),
    ]);
    expect((await stat(folder("files", "registry", "htpasswd"))).mode & 0o777).toBe(0o600);
    const { registry } = recordOf().spec;
    expect(JSON.stringify((await test.api(serviceUrl)).body)).not.toContain(registry?.panelPasswordHash);
    expect(JSON.stringify((await test.api(REGISTRY_URL)).body)).not.toContain(registry?.sealedPanelPassword);
  });

  it("takes neither a name in use, nor a project that is not there", async () => {
    await test.deployRegistry();

    const again = await test.api(`/projects/${PROJECT}/registries`, "POST", { name: REGISTRY });
    expect([again.status, apiErrorOf(again).code]).toEqual([409, "service_exists"]);
    expect((await test.api("/projects/none/registries", "POST", { name: "images" })).status).toBe(404);
    expect((await test.api(`/projects/${PROJECT}/registries`, "POST", { name: "Images" })).status).toBe(400);
  });

  it("leaves what an earlier registry of that name kept where it is, and starts empty beside it", async () => {
    await test.deployRegistry();
    await writeFile(folder("volumes", "data", "kept"), "an image");
    await test.run(serviceUrl, "DELETE", { confirm: REGISTRY });

    await test.deployRegistry();

    expect(recordOf().spec.mounts).toEqual([
      { type: "volume", name: "data-2", mountPath: "/var/lib/registry" },
    ]);
    expect((await readdir(folder("volumes"))).sort()).toEqual(["data", "data-2"]);
    expect(await readFile(folder("volumes", "data", "kept"), "utf8")).toBe("an image");
  });

  it("takes the image of a newer panel, and says that it waits to be deployed", async () => {
    await test.deployRegistry();
    const { spec } = recordOf();
    const older = {
      type: "image" as const,
      image: "registry.example.com/older:1",
      username: null,
      sealedPassword: null,
    };
    saveServiceSpec(test.context.deps.db, PROJECT, REGISTRY, { ...spec, source: older }, new Date());
    await test.run(`${serviceUrl}/deploy`);

    followRegistryImage(test.context.deps);

    expect(recordOf().spec.source).toMatchObject({ image: REGISTRY_IMAGE });
    const swarm = await test.context.docker.inspectService(STACK);
    expect(swarm?.spec.TaskTemplate.ContainerSpec.Image).toContain("older");
    expect((await test.api<ServiceDetail>(serviceUrl)).body.pendingChanges).not.toEqual([]);
  });
});

describe("what a registry only reads when it starts", () => {
  interface Pending {
    known: boolean;
    changes: Array<{ area: string; name: string; before: string | null; after: string | null }>;
  }
  const pending = async () => (await test.api<Pending>(`${serviceUrl}/deployments/pending`)).body;

  it("waits for a deployment once a version of the panel says it otherwise", async () => {
    await test.deployRegistry();
    await test.createAccess("web", { images: ["team/*"], level: "pull", expiresAt: null });
    expect(await pending()).toMatchObject({ known: true, changes: [] });

    // As the version before left it.
    const { deps } = test.context;
    const target = { projectName: PROJECT, serviceName: REGISTRY };
    const now = JSON.stringify(effectiveOf(deps, target, recordOf()));
    expect(now).toContain(REGISTRY_START_MARK);
    recordApplied(deps, target, JSON.parse(now.replace(REGISTRY_START_MARK, "0".repeat(16))));

    expect((await test.api<ServiceDetail>(serviceUrl)).body.pendingChanges).toBe(true);
    expect((await pending()).changes).toEqual([
      { area: "advanced", name: "start-settings", kind: "changed", before: null, after: null },
    ]);

    await test.run(`${serviceUrl}/deploy`);
    expect((await pending()).changes).toEqual([]);
  });
});

describe("the disk of its images", () => {
  async function rename(name: string) {
    const renamed = await test.api<ServiceDetail>(`${serviceUrl}/rename`, "POST", {
      projectName: PROJECT,
      name,
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    return test.waitFor(renamed.body.activeAction?.id ?? "");
  }

  it("does not start on an empty folder when the one its images were in has gone", async () => {
    await test.deployRegistry();
    await rm(folder("volumes", "data"), { recursive: true });

    const deployment = await test.run(`${serviceUrl}/deploy`);

    expect(deployment.status).toBe("failed");
    expect(deployment.log).toContain(folder("volumes", "data"));
    expect(await readdir(folder("volumes"))).toEqual([]);
    expect(await test.overview()).toMatchObject({ disk: "missing", usedBytes: null, freeBytes: null });

    await mkdir(folder("volumes", "data"));
    expect((await test.run(`${serviceUrl}/deploy`)).status).toBe("succeeded");
  });

  it("goes on a disk that was put there before the registry was made", async () => {
    const disk = join(test.context.dataDir, "projects", PROJECT, "early", "volumes");
    await mkdir(join(disk, "lost+found"), { recursive: true });

    await test.deployRegistry("early");

    expect((await readdir(disk)).sort()).toEqual(["data", "lost+found"]);
  });

  it("takes what a disk of its own has beside the images for nothing of its own", async () => {
    await test.deployRegistry();
    await mkdir(folder("volumes", "lost+found"));

    expect((await test.run(`${serviceUrl}/deploy`)).status).toBe("succeeded");
    await test.run(`${serviceUrl}/stop`);
    const move = await rename("depot");
    expect(move.status, move.log).toBe("succeeded");
    const moved = join(test.context.dataDir, "projects", PROJECT, "depot", "volumes");
    expect((await readdir(moved)).sort()).toEqual(["data", "lost+found"]);

    await test.run(`/projects/${PROJECT}/services/depot`, "DELETE", { confirm: "depot" });
    expect((await readdir(moved)).sort()).toEqual(["data", "lost+found"]);
    const { volumes } = (await test.api<{ volumes: Array<{ name: string }> }>("/retained-volumes")).body;
    expect(volumes.map(({ name }) => name).filter((name) => name.includes("lost"))).toEqual([]);
  });

  it("follows a disk of its own through a new name, and says what the server has to be told", async () => {
    await test.deployRegistry();
    await test.run(`${serviceUrl}/stop`);
    // Another filesystem on every system the tests run on: nothing here can mount one.
    await rm(folder("volumes"), { recursive: true });
    await symlink("/dev", folder("volumes"));

    const move = await rename("depot");

    expect(move.status, move.log).toBe("succeeded");
    expect(move.log).toContain("/etc/fstab");
    expect(move.log).toContain(join(test.context.dataDir, "projects", PROJECT, "depot", "volumes"));
  });

  it("leaves the folder a disk goes on where it is when the registry is destroyed", async () => {
    await test.deployRegistry();
    // What this panel sees when that disk was mounted since it started.
    await rm(folder("volumes", "data"), { recursive: true });

    await test.run(serviceUrl, "DELETE", { confirm: REGISTRY });
    expect(await readdir(folder())).toEqual(["volumes"]);

    const volume = `${STACK}_data`;
    const kept = await test.run(`/retained-volumes/${volume}`, "DELETE", { confirm: volume });
    expect(kept.status, kept.log).toBe("succeeded");
    expect(kept.log).toContain("Its folder was not there");
    expect(await readdir(folder())).toEqual(["volumes"]);
  });

  it("gives the room its images take, and what is left on the disk they are on", async () => {
    await test.close();
    test = await setupRegistryTests({ env: { OPSIFIER_HELPER_IMAGE: "helper:1" } });
    await test.deployRegistry();
    await writeFile(folder("volumes", "data", "layer"), "x".repeat(5000));
    test.context.docker.helperResult = ({ command }) => ({
      exitCode: 0,
      stdout: `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sdb1 1000 400 600 40% ${command.at(-1)}\n`,
      stderr: "",
    });

    expect(await test.overview()).toMatchObject({ usedBytes: 5000, freeBytes: 600 * 1024, disk: "server" });
    expect(test.context.docker.helpers.at(-1)?.command.at(-1)).toBe(`/host${folder("volumes", "data")}`);

    // The room is remembered for a minute, and never outlives the disk.
    await rm(folder("volumes", "data"), { recursive: true });
    expect(await test.overview()).toMatchObject({ usedBytes: null, freeBytes: null, disk: "missing" });
  });
});

describe("the overview", () => {
  it("says how many images there are and when the last one came", async () => {
    await test.deployRegistry();
    test.zot().push("team/site", "1.0", { pushedAt: "2026-05-02T08:00:00.123456789Z" });
    test.zot().push("team/api", "1.0", { pushedAt: "2026-05-01T08:00:00Z" });

    expect(await test.overview()).toMatchObject({
      state: "answering",
      settings: "applied",
      images: 2,
      lastPushedAt: "2026-05-02T08:00:00.123Z",
      https: true,
      accesses: { total: 0, ended: 0 },
    });
  });

  it("says that a stopped one is stopped, and asks it nothing", async () => {
    await test.deployRegistry();
    await test.run(`${serviceUrl}/stop`);

    expect(await test.overview()).toMatchObject({ state: "stopped", settings: "stopped", images: null });
  });

  it("tells one that is starting from one that should answer and does not", async () => {
    await test.deployRegistry();
    vi.spyOn(test.context.docker, "isServiceRunning").mockReturnValue(false);

    expect(await test.overview()).toMatchObject({ state: "starting", settings: "pending", images: null });
    test.context.advance(5 * 60_000);
    expect(await test.overview()).toMatchObject({ state: "unreachable", images: null });
  });

  it("is nothing of a service that is no registry", async () => {
    await test.deployed({ engine: "redis" });

    expect((await test.api(`/projects/${PROJECT}/services/db/registry`)).status).toBe(404);
    expect((await test.api(`/projects/${PROJECT}/services/none/registry`)).status).toBe(404);
  });
});

describe("the images", () => {
  beforeEach(async () => {
    await test.deployRegistry();
    test.zot().push("team/site", "1.0", { pushedAt: "2026-05-01T08:00:00Z", bytes: 100, downloads: 3 });
    test.zot().push("team/site", "2.0", { pushedAt: "2026-05-03T08:00:00Z", bytes: 100, downloads: 4 });
    test.zot().push("team/api", "1.0", { pushedAt: "2026-05-04T08:00:00Z", bytes: 900, downloads: 1 });
    test.zot().push("base/php", "8.4", { pushedAt: "2026-05-02T08:00:00Z", bytes: 500, downloads: 90 });
  });

  const names = async (query = "") => {
    const read = await test.api<RegistryImagePage>(`${REGISTRY_URL}/images${query}`);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    return read.body.images.map(({ name }) => name);
  };

  it("are listed by their last push, or as they are asked for", async () => {
    expect(await names()).toEqual(["team/api", "team/site", "base/php"]);
    expect(await names("?sort=name")).toEqual(["base/php", "team/api", "team/site"]);
    expect(await names("?sort=size")).toEqual(["team/api", "base/php", "team/site"]);
    expect(await names("?sort=downloads")).toEqual(["base/php", "team/site", "team/api"]);
    expect(await names("?search=SITE")).toEqual(["team/site"]);
    expect(await names("?search=none")).toEqual([]);
    expect((await test.api(`${REGISTRY_URL}/images?sort=color`)).status).toBe(400);
  });

  it("say what there is of each", async () => {
    const { body } = await test.api<RegistryImagePage>(`${REGISTRY_URL}/images?search=site`);

    expect(body).toEqual({
      images: [
        {
          name: "team/site",
          tags: 2,
          newestTag: "2.0",
          bytes: 135,
          pushedAt: "2026-05-03T08:00:00.000Z",
          downloads: 7,
        },
      ],
      page: 1,
      found: 1,
      total: 3,
      partial: false,
    });
  });

  it("come fifty at a time, and one that was read a moment ago is not asked for again", async () => {
    for (let index = 0; index < 120; index += 1) {
      test
        .zot()
        .push(`many/image-${String(index).padStart(3, "0")}`, "1", { pushedAt: "2026-01-01T00:00:00Z" });
    }
    const answer = vi.spyOn(test.zot(), "answer");

    const first = await test.api<RegistryImagePage>(`${REGISTRY_URL}/images?search=many&sort=name`);
    expect(first.body).toMatchObject({ found: 120, total: 123, page: 1 });
    expect(first.body.images).toHaveLength(50);
    const last = await test.api<RegistryImagePage>(`${REGISTRY_URL}/images?search=many&sort=name&page=3`);
    expect(last.body.images.map(({ name }) => name)).toHaveLength(20);
    expect(last.body.images[0]?.tags).toBe(1);

    const searches = answer.mock.calls.filter(([{ path }]) => path.endsWith("/search"));
    expect(searches).toHaveLength(1);
  });

  it("show their tags, the latest first", async () => {
    const { body } = await test.api<RegistryImageDetail>(`${REGISTRY_URL}/image?name=team/site`);

    expect(body).toMatchObject({ name: "team/site", total: 2 });
    expect(body.tags.map(({ tag }) => tag)).toEqual(["2.0", "1.0"]);
    expect(body.tags[0]).toMatchObject({
      digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      bytes: 100,
      downloads: 4,
      platforms: ["linux/amd64"],
    });
    expect((await test.api(`${REGISTRY_URL}/image?name=team/none`)).status).toBe(404);
    expect((await test.api(`${REGISTRY_URL}/image?name=../x`)).status).toBe(400);
  });

  it("lose a tag once it is typed again, and leave a line that says who took it away", async () => {
    const remove = (confirm: string) =>
      test.api(`${REGISTRY_URL}/tags`, "DELETE", { image: "team/site", tag: "1.0", confirm });

    const mistaken = await remove("2.0");
    expect([mistaken.status, apiErrorOf(mistaken).code]).toEqual([409, "confirmation_mismatch"]);
    expect((await remove("1.0")).body).toEqual({ image: "team/site", tag: "1.0" });
    expect((await remove("1.0")).status).toBe(404);

    const { body } = await test.api<RegistryImageDetail>(`${REGISTRY_URL}/image?name=team/site`);
    expect(body.tags.map(({ tag }) => tag)).toEqual(["2.0"]);
    expect(await activity()).toContainEqual(
      expect.objectContaining({
        type: "registry.tag-delete",
        title: `Delete team/site:1.0 from ${PROJECT}/${REGISTRY}`,
        actorEmail: TEST_EMAIL,
      }),
    );
  });

  it("are said to be out of reach when the registry does not answer", async () => {
    await test.run(`${serviceUrl}/stop`);

    const read = await test.api(`${REGISTRY_URL}/images`);
    expect([read.status, apiErrorOf(read).code]).toEqual([503, "registry_unreachable"]);
  });
});

describe("the accesses", () => {
  beforeEach(async () => {
    await test.deployRegistry();
    test.zot().push("team/site", "1.0", { pushedAt: "2026-05-01T08:00:00Z" });
    test.zot().push("other/site", "1.0", { pushedAt: "2026-05-01T08:00:00Z" });
  });

  const accesses = async () => (await test.api<RegistryAccessList>(`${REGISTRY_URL}/accesses`)).body.accesses;

  it("open what they name and nothing else, at once, with a password that is shown the one time", async () => {
    const made = await test.createAccess("server-1", { images: ["team/*"], level: "pull" });

    expect(made).toMatchObject({
      settings: "applied",
      access: {
        name: "server-1",
        images: ["team/*"],
        level: "pull",
        createdBy: TEST_EMAIL,
        expiresAt: null,
        ended: false,
      },
    });
    const as = (method: string, path: string) => test.as("server-1", made.password, method, path).status;
    expect(as("GET", "/v2/")).toBe(200);
    expect(as("GET", "/v2/team/site/manifests/1.0")).toBe(200);
    expect(as("GET", "/v2/other/site/manifests/1.0")).toBe(403);
    expect(as("POST", "/v2/team/site/blobs/uploads/")).toBe(403);
    expect(as("DELETE", "/v2/team/site/manifests/1.0")).toBe(403);
    expect(test.as("server-1", "another", "GET", "/v2/").status).toBe(401);

    const kept = JSON.stringify([
      recordOf(),
      await settingsFile("htpasswd"),
      await accesses(),
      await activity(),
    ]);
    expect(kept).not.toContain(made.password);
    expect(JSON.stringify(await accesses())).not.toContain("$2");
  });

  it("push without being able to delete", async () => {
    const { password } = await test.createAccess("builder", { images: ["team/site"], level: "push" });

    expect(test.as("builder", password, "POST", "/v2/team/site/blobs/uploads/").status).toBe(202);
    expect(test.as("builder", password, "DELETE", "/v2/team/site/manifests/1.0").status).toBe(403);
  });

  it("change what they open without another password", async () => {
    const { access, password } = await test.createAccess("server-1", { images: ["team/*"], level: "pull" });

    const changed = await test.api<SavedRegistryAccess>(`${REGISTRY_URL}/accesses/${access.id}`, "PUT", {
      images: ["other/site"],
      level: "pull",
    });

    expect(changed.body).toMatchObject({ settings: "applied", access: { images: ["other/site"] } });
    expect(test.as("server-1", password, "GET", "/v2/team/site/manifests/1.0").status).toBe(403);
    expect(test.as("server-1", password, "GET", "/v2/other/site/manifests/1.0").status).toBe(200);
  });

  it("get another password in place of the one they had", async () => {
    const { access, password } = await test.createAccess("server-1", { images: ["team/*"], level: "pull" });
    test.context.advance(HOUR);

    const renewed = await test.api<RegistryAccessWithPassword>(
      `${REGISTRY_URL}/accesses/${access.id}/password`,
      "POST",
    );

    expect(renewed.body.password).not.toBe(password);
    expect(Date.parse(renewed.body.access.passwordSince) - Date.parse(access.passwordSince)).toBe(HOUR);
    expect(renewed.body.access.createdAt).toBe(access.createdAt);
    expect(test.as("server-1", password, "GET", "/v2/").status).toBe(401);
    expect(test.as("server-1", renewed.body.password, "GET", "/v2/").status).toBe(200);
  });

  it("are turned away as soon as they are removed, once their name is typed", async () => {
    const { access, password } = await test.createAccess("server-1", { images: ["team/*"], level: "pull" });
    const remove = (confirm: string) =>
      test.api(`${REGISTRY_URL}/accesses/${access.id}`, "DELETE", { confirm });

    const mistaken = await remove("server-2");
    expect([mistaken.status, apiErrorOf(mistaken).code]).toEqual([409, "confirmation_mismatch"]);
    expect((await remove("server-1")).body).toEqual({ id: access.id, settings: "applied" });
    expect((await remove("server-1")).status).toBe(404);

    expect(test.as("server-1", password, "GET", "/v2/").status).toBe(401);
    expect(await accesses()).toEqual([]);
  });

  it("end by themselves on their date, which can be put off", async () => {
    const { access, password } = await test.createAccess("server-1", {
      images: ["team/*"],
      level: "pull",
      expiresAt: inHours(2),
    });
    await test.createAccess("server-2", { images: ["team/*"], level: "pull" });

    test.context.advance(HOUR);
    await sweepRegistries(test.context.deps);
    expect(test.as("server-1", password, "GET", "/v2/").status).toBe(200);

    test.context.advance(HOUR);
    await sweepRegistries(test.context.deps);
    await sweepRegistries(test.context.deps);
    expect(test.as("server-1", password, "GET", "/v2/").status).toBe(401);
    expect((await accesses()).map(({ name, ended }) => [name, ended])).toEqual([
      ["server-1", true],
      ["server-2", false],
    ]);
    expect(await test.overview()).toMatchObject({ settings: "applied", accesses: { total: 2, ended: 1 } });
    const ended = (await activity()).filter(({ type }) => type === "registry.access-ended");
    expect(ended.map(({ title }) => title)).toEqual([
      `The access server-1 of ${PROJECT}/${REGISTRY} has ended`,
    ]);

    await test.api(`${REGISTRY_URL}/accesses/${access.id}`, "PUT", {
      images: ["team/*"],
      level: "pull",
      expiresAt: inHours(1),
    });
    expect(test.as("server-1", password, "GET", "/v2/").status).toBe(200);
  });

  it("refuse a name taken or kept for the panel, a date gone by and an image that can't be", async () => {
    await test.createAccess("server-1", { images: ["team/*"], level: "pull" });
    const refusal = async (body: object) => {
      const answer = await test.api(`${REGISTRY_URL}/accesses`, "POST", {
        name: "server-2",
        images: ["team/*"],
        level: "pull",
        ...body,
      });
      return [answer.status, Object.keys(apiErrorOf(answer).fields ?? {})];
    };

    expect(await refusal({ name: "server-1" })).toEqual([409, ["name"]]);
    expect(await refusal({ name: "opsifier-check-1" })).toEqual([400, ["name"]]);
    expect(await refusal({ expiresAt: inHours(-1) })).toEqual([400, ["expiresAt"]]);
    expect(await refusal({ images: [] })).toEqual([400, ["images"]]);
    expect(await refusal({ images: ["Team/Site"] })).toEqual([400, ["images.0"]]);
    expect(await accesses()).toHaveLength(1);
  });

  it("are kept while it is stopped, and are in force once it starts", async () => {
    await test.run(`${serviceUrl}/stop`);

    const made = await test.createAccess("server-1", { images: ["team/*"], level: "pull" });
    expect(made.settings).toBe("stopped");

    await test.run(`${serviceUrl}/start`);
    expect(await test.overview()).toMatchObject({ settings: "applied" });
    expect(test.as("server-1", made.password, "GET", "/v2/").status).toBe(200);
  });

  it("are saved even when the registry has not taken them yet, and taken by the next pass", async () => {
    const files = folder("files", "registry");
    const config = await settingsFile("config.json");
    await rm(files, { recursive: true });
    await writeFile(files, "in the way");

    const made = await test.createAccess("server-1", { images: ["team/*"], level: "pull" });
    expect(made.settings).toBe("pending");

    await rm(files);
    await sweepRegistries(test.context.deps);
    expect(await settingsFile("config.json")).not.toBe(config);
    expect(test.as("server-1", made.password, "GET", "/v2/").status).toBe(200);
  });

  it("say nothing of a service that has been destroyed, whose folder stays gone", async () => {
    await test.run(serviceUrl, "DELETE", { confirm: REGISTRY });
    await sweepRegistries(test.context.deps);

    expect(await readdir(folder())).toEqual(["volumes"]);
  });
});

describe("who may do what", () => {
  beforeEach(async () => {
    await test.deployRegistry();
    test.zot().push("team/site", "1.0", { pushedAt: "2026-05-01T08:00:00Z" });
  });

  it("lets a viewer see the images, and neither delete one nor see the accesses", async () => {
    const viewer = await asMember("viewer");

    expect((await viewer(REGISTRY_URL)).status).toBe(200);
    expect((await viewer(`${REGISTRY_URL}/images`)).status).toBe(200);
    expect((await viewer(`${REGISTRY_URL}/image?name=team/site`)).status).toBe(200);
    expect((await viewer(`${REGISTRY_URL}/accesses`)).status).toBe(403);
    const deletion = { image: "team/site", tag: "1.0", confirm: "1.0" };
    expect((await viewer(`${REGISTRY_URL}/tags`, "DELETE", deletion)).status).toBe(403);
    expect((await viewer(`/projects/${PROJECT}/registries`, "POST", { name: "more" })).status).toBe(403);
  });

  it("lets an operator delete a tag, and hand out no access", async () => {
    const operator = await asMember("operator");
    const access = { name: "server-1", images: ["*"], level: "pull" };

    expect((await operator(`${REGISTRY_URL}/accesses`)).status).toBe(403);
    expect((await operator(`${REGISTRY_URL}/accesses`, "POST", access)).status).toBe(403);
    const deletion = { image: "team/site", tag: "1.0", confirm: "1.0" };
    expect((await operator(`${REGISTRY_URL}/tags`, "DELETE", deletion)).status).toBe(200);
  });

  it("lets a maintainer hand out accesses, at a browser and not with a key", async () => {
    const maintainer = await asMember("maintainer");
    const made = await maintainer(`${REGISTRY_URL}/accesses`, "POST", {
      name: "server-1",
      images: ["*"],
      level: "pull",
    });
    expect(made.status).toBe(201);

    const key = await test.api<CreatedApiKey>("/me/api-keys", "POST", { name: "program", level: "write" });
    const withKey = (method: string, body?: unknown) =>
      call(test.context.app, `/api/v1${REGISTRY_URL}/accesses`, {
        method,
        body,
        headers: { authorization: `Bearer ${key.body.token}` },
      });
    expect((await withKey("GET")).status).toBe(200);
    expect((await withKey("POST", { name: "server-2", images: ["*"], level: "pull" })).status).toBe(403);
  });
});

describe("what a registry does not take", () => {
  const refusal = async (method: string, path: string, body: unknown) => {
    const answer = await test.api(`${serviceUrl}${path}`, method, body);
    const { code, fields } = apiErrorOf(answer);
    return [answer.status, code, ...Object.keys(fields ?? {})];
  };

  beforeEach(async () => {
    await test.deployRegistry();
  });

  it("is anything that would come between Docker and it, or replace what it runs", async () => {
    const managed = [409, "registry_managed"];
    const deploy = { ...recordOf().spec.deploy, replicas: 2 };

    expect(await refusal("PUT", "/source", { type: "image", image: "nginx:1.29" })).toEqual(managed);
    expect(await refusal("PUT", "/advanced/deploy", deploy)).toEqual(managed);
    expect(
      await refusal("POST", "/advanced/ports", { published: 5000, target: 5000, protocol: "tcp" }),
    ).toEqual(managed);
    expect(
      await refusal("POST", "/storage/mounts", { type: "volume", name: "more", mountPath: "/more" }),
    ).toEqual(managed);
    expect(await refusal("DELETE", "/storage/mounts/0", undefined)).toEqual(managed);
    expect(await refusal("POST", "/basic-auth", { username: "someone", password: "a-password-1" })).toEqual(
      managed,
    );
    expect(
      await refusal("POST", "/redirects", {
        regex: "^https://a/(.*)",
        replacement: "https://b/$1",
        permanent: true,
      }),
    ).toEqual(managed);
    expect(await refusal("PUT", "/maintenance", { enabled: true })).toEqual(managed);
    expect(recordOf().spec).toMatchObject({
      redirects: [],
      basicAuth: [],
      ports: [],
      deploy: { replicas: 1 },
    });
  });

  it("is a domain Docker would not find it on", async () => {
    const domain = { host: "registry.example.com", port: 5000 };
    const at = (fields: object) => refusal("POST", "/domains", { ...domain, ...fields });

    expect(await at({ port: 80 })).toEqual([400, "registry_domain", "port"]);
    expect(await at({ path: "/images", stripPath: true })).toEqual([
      400,
      "registry_domain",
      "path",
      "stripPath",
    ]);
    expect(await at({ destinationPath: "/v2", destinationProtocol: "https" })).toEqual([
      400,
      "registry_domain",
      "destinationPath",
      "destinationProtocol",
    ]);
    expect(await at({ wildcard: true, certificateResolver: "dns" })).toEqual([
      400,
      "registry_domain",
      "wildcard",
    ]);
    expect(await at({ redirectTo: "other.example.com" })).toEqual([400, "registry_domain", "redirectTo"]);

    const added = await test.api<{ id: string }>(`${serviceUrl}/domains`, "POST", domain);
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(await refusal("PUT", `/domains/${added.body.id}`, { ...domain, path: "/images" })).toEqual([
      400,
      "registry_domain",
      "path",
    ]);
    expect(await test.overview()).toMatchObject({ otherAddresses: ["registry.example.com"] });
  });

  it("offers its images neither to be backed up nor to have files put among them", async () => {
    const backups = await test.api<{ volumes: string[] }>(`${serviceUrl}/backups`);
    expect(backups.body.volumes).toEqual([]);
    const sources = await test.api<{ volumes: unknown[] }>(`${serviceUrl}/file-sources`);
    expect(sources.body.volumes).toEqual([]);
  });

  it("hides the panel's own password from what is shown of it", async () => {
    const { registry } = recordOf().spec;
    const password = test.context.deps.secrets.unseal(
      registry?.sealedPanelPassword ?? "",
      REGISTRY_PANEL_PASSWORD_CONTEXT,
    );
    const redactor = serviceRedactor(test.context.deps, { projectName: PROJECT, serviceName: REGISTRY });

    expect(redactor.apply(`the password is ${password}.`)).not.toContain(password);
  });
});

describe("the services that use an image", () => {
  it("are found by what they are set to run and by what they were deployed with", async () => {
    const source = (image: string) => ({ type: "image", image });
    for (const [name, image] of [
      ["one", "registry.example.com/team/site:1.0"],
      ["two", "registry.example.com/team/site"],
      ["three", `registry.example.com/team/site@sha256:${"a".repeat(64)}`],
      ["four", "registry.example.com/team/site-admin:1.0"],
      ["five", "elsewhere.example.com/team/site:1.0"],
    ] as const) {
      await test.api(`/projects/${PROJECT}/services`, "POST", { type: "app", name });
      const saved = await test.api(`/projects/${PROJECT}/services/${name}/source`, "PUT", source(image));
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    }
    const ask = (image: string) => `/image-users?image=${encodeURIComponent(image)}`;

    const { body } = await test.api<ImageUsers>(ask("registry.example.com/team/site"));
    expect(body).toEqual({
      users: [
        { projectName: PROJECT, serviceName: "one", tag: "1.0", digest: null, node: null, kept: false },
        {
          projectName: PROJECT,
          serviceName: "three",
          tag: null,
          digest: `sha256:${"a".repeat(64)}`,
          node: null,
          kept: false,
        },
        { projectName: PROJECT, serviceName: "two", tag: "latest", digest: null, node: null, kept: false },
      ],
      hidden: 0,
      missing: [],
      unasked: false,
    });
    const both = await test.api<ImageUsers>(
      ask("registry.example.com/team/site,elsewhere.example.com/team/site"),
    );
    expect(both.body.users.map(({ serviceName }) => serviceName).sort()).toEqual([
      "five",
      "one",
      "three",
      "two",
    ]);
    expect((await test.api("/image-users?image=site")).status).toBe(400);

    // The versions a service keeps to go back to are pulled from there again, on a server that has none left.
    const serviceId = findService(test.context.deps.db, PROJECT, "four")?.id ?? "";
    insertReleaseRow(test.context.deps.db, {
      serviceId,
      number: 1,
      image: "registry.example.com/team/site:0.9",
      imageId: "sha256:local",
      digest: `registry.example.com/team/site@sha256:${"b".repeat(64)}`,
      sizeBytes: null,
      requestedRef: null,
      builtCommit: null,
      ociRevision: null,
      rollbackOf: null,
      actorEmail: null,
      actionId: null,
      snapshot: "",
      createdAt: new Date(),
    });
    const { users } = (await test.api<ImageUsers>(ask("registry.example.com/team/site"))).body;
    expect(users.filter(({ kept }) => kept)).toEqual([
      {
        projectName: PROJECT,
        serviceName: "four",
        tag: "0.9",
        digest: `sha256:${"b".repeat(64)}`,
        node: null,
        kept: true,
      },
    ]);

    await test.api("/projects", "POST", { name: "elsewhere" });
    const outsider = await signInMember(test.context.app, test.cookie, "outsider@example.com", [
      { project: "elsewhere", role: "operator" },
    ]);
    const seen = await call<ImageUsers>(test.context.app, `/api/v1${ask("registry.example.com/team/site")}`, {
      cookie: outsider,
    });
    expect(seen.body).toEqual({ users: [], hidden: 4, missing: [], unasked: false });
  });
});
