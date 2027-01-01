import type { ActionEntry, CleanupPreview } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContainerInfo, ImageInfo } from "../../core/docker";
import { call, createTestContext, setupAdmin, TEST_ORIGIN, type TestContext } from "../../testing/harness";
import { type UpdateJournal, writeJournal } from "../panel-update/journal";
import { getSetting } from "../system/repo";
import { createDailyCleanupRunner } from "./runtime";

let context: TestContext;
let cookie: string;

beforeEach(async () => {
  context = await createTestContext();
  cookie = await setupAdmin(context.app);
});

afterEach(async () => {
  await context.close();
});

const api = <T = unknown>(method: string, path: string, body?: unknown) =>
  call<T>(context.app, `/api/v1${path}`, { method, cookie, body, origin: TEST_ORIGIN });

/** An image this server has, fetched from the registry its first name says unless told otherwise. */
function image(name: string, tags: string[], changes: Partial<ImageInfo> & { origins?: string[] } = {}) {
  const { origins, ...info } = changes;
  const id = `sha256:${name}`;
  context.docker.images.push({ id, tags, sizeBytes: 1024, labels: {}, createdAt: null, ...info });
  const [first = ""] = [...tags, ...(info.digests ?? [])];
  const repository = (first.split("@")[0] ?? "").replace(/:[^:/]*$/, "");
  context.docker.origins.set(id, origins ?? [`docker.io/${repository}`]);
}

const container = (name: string, from: string, labels: Record<string, string>): ContainerInfo => ({
  id: name,
  name,
  image: from,
  imageId: "sha256:running",
  state: "running",
  labels,
  sizeBytes: 1,
});

async function service(from: string): Promise<void> {
  await api("POST", "/projects", { name: "shop" });
  await api("POST", "/projects/shop/services", { name: "web" });
  await api("PUT", "/projects/shop/services/web/source", { type: "image", image: from });
}

const preview = async () => (await api<CleanupPreview>("GET", "/server/docker/cleanup/images")).body;
const labels = async () => (await preview()).items.map(({ label }) => label);

/** Runs what this request starts, and gives back its log. */
async function run(method: string, path: string, body: unknown): Promise<string> {
  const { id } = (await api<ActionEntry>(method, path, body)).body;
  for (;;) {
    const { body } = await api<ActionEntry & { log: string }>("GET", `/actions/${id}`);
    if (body.status !== "queued" && body.status !== "running") {
      return body.log;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function clean(): Promise<string> {
  const items = (await preview()).items.map(({ id }) => id);
  return run("POST", "/server/docker/cleanup/images", { confirm: "images", items });
}

describe("the images a cleanup finds among those that were fetched", () => {
  it("are the earlier versions of what services, stacks and the panel run", async () => {
    await service("example/site:3");
    context.docker.containers.push(
      container("shop_stack-api-1", "registry.example.com:5000/team/api:9", { "opsifier.project": "shop" }),
      container("opsifier.1", `ghcr.io/example/opsifier:2@sha256:${"2".repeat(64)}`, {
        "com.docker.swarm.service.name": "opsifier",
      }),
      container("somebody-else", "example/other:2", {}),
    );
    image("site-2", ["example/site:2"]);
    image("site-3", ["example/site:3"]);
    image("api-8", ["registry.example.com:5000/team/api:8"], {
      origins: ["registry.example.com:5000/team/api"],
    });
    const digest = `ghcr.io/example/opsifier@sha256:${"1".repeat(64)}`;
    image("panel-1", [], { digests: [digest], origins: ["ghcr.io/example/opsifier"] });
    image("other-1", ["example/other:1"]);

    expect(await labels()).toEqual([
      "example/site:2",
      "registry.example.com:5000/team/api:8",
      "ghcr.io/example/opsifier 111111111111",
    ]);
    expect(await preview()).toMatchObject({
      retained: [{ label: "example/site:3", reason: "rollback" }],
      foreignCount: 1,
    });
    await clean();
    expect(context.docker.removedImageReferences).toEqual([
      "example/site:2",
      "registry.example.com:5000/team/api:8",
      digest,
    ]);
  });

  it("leave alone one that was built or loaded here under the same name", async () => {
    await service("example/site:3");
    image("local", ["example/site:mine"], { origins: [] });
    image("elsewhere", ["example/site:copy"], { origins: ["docker.io/example/base"] });
    expect(await preview()).toMatchObject({ items: [], foreignCount: 2 });
  });

  it("are not one a service of somebody else would start from, though it is scaled to none", async () => {
    await service("example/site:3");
    image("theirs", ["example/site:2"]);
    image("nobody's", ["example/site:1"]);
    await context.docker.createService({
      Name: "theirs",
      Mode: { Replicated: { Replicas: 0 } },
      TaskTemplate: { ContainerSpec: { Image: "example/site:2" } },
    });
    expect(await preview()).toMatchObject({
      items: [{ label: "example/site:1" }],
      retained: [{ label: "example/site:2", reason: "rollback" }],
    });
  });

  it("lose only the names that came from there", async () => {
    await service("example/site:3");
    image("twice", ["example/site:2", "example/other:2"], {
      origins: ["docker.io/example/site", "docker.io/example/other"],
    });
    await clean();
    expect(context.docker.removedImageReferences).toEqual(["example/site:2"]);
  });

  it("are not the two versions the panel's last update was between", async () => {
    context.docker.containers.push(
      container("opsifier.1", "ghcr.io/example/opsifier:3", { "opsifier.managed": "true" }),
    );
    const version = (number: number) => `sha256:${String(number).repeat(64)}`;
    for (const number of [1, 2, 3]) {
      image(`panel-${number}`, [`ghcr.io/example/opsifier@${version(number)}`], {
        origins: ["ghcr.io/example/opsifier"],
      });
    }
    writeJournal(context.deps.config, {
      fromImage: `ghcr.io/example/opsifier:0.2@${version(2)}`,
      toImage: `ghcr.io/example/opsifier:0.3@${version(3)}`,
    } as UpdateJournal);
    expect(await labels()).toEqual(["ghcr.io/example/opsifier 111111111111"]);
  });

  it("are not what the panel starts by itself, in the version it starts", async () => {
    const proxy = { "opsifier.role": "proxy" };
    context.docker.containers.push(container("opsifier-traefik", "traefik:3", proxy));
    context.docker.containers.push(container("db-phpmyadmin", "phpmyadmin:5-apache", { "opsifier.id": "1" }));
    image("proxy-before", [], {
      digests: [`traefik@sha256:${"1".repeat(64)}`],
      origins: ["docker.io/library/traefik"],
    });
    image("proxy", ["traefik:3"], { origins: ["docker.io/library/traefik"] });
    image("tool-before", ["phpmyadmin:4-apache"], { origins: ["docker.io/library/phpmyadmin"] });
    image("tool", ["phpmyadmin:5-apache"], { origins: ["docker.io/library/phpmyadmin"] });
    expect(await labels()).toEqual(["traefik 111111111111", "phpmyadmin:4-apache"]);
  });

  it.each(["docker.io/example/site:3", "example/site", `example/site:4@sha256:${"4".repeat(64)}`])(
    "are not the image of a stopped service whose settings call it %s",
    async (name) => {
      await service(name);
      image("site-3", ["example/site:3"]);
      image("site-latest", ["example/site:latest"]);
      image("site-4", [], { digests: [`example/site@sha256:${"4".repeat(64)}`] });
      const all = ["example/site:3", "example/site:latest", "example/site 444444444444"];
      const kept = { "docker.io/example/site:3": all[0], "example/site": all[1] }[name] ?? all[2];
      expect(await labels()).toEqual(all.filter((label) => label !== kept));
    },
  );

  it("are still known once the service that ran them is gone", async () => {
    await service("example/site:3");
    image("site-3", ["example/site:3"]);
    expect(await labels()).toEqual([]);
    await run("DELETE", "/projects/shop/services/web", { confirm: "web" });
    expect(await labels()).toEqual(["example/site:3"]);
  });

  it.each([
    ["before the panel started", 0],
    ["since it started", 60 * 60_000],
  ])(
    "are still known once a service deployed %s fetches from another registry, though nobody ever looked at the disk",
    async (_, later) => {
      const runner = createDailyCleanupRunner(context.deps);
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      if (later > 0) {
        runner.start();
      }
      await service("example/site:3");
      if (later === 0) {
        runner.start();
      }
      await vi.advanceTimersByTimeAsync(later);
      const noted = () => getSetting(context.deps.db, "fetched_repositories");
      await expect.poll(noted).toEqual(expect.arrayContaining(["example/site"]));
      runner.stop();
      vi.useRealTimers();
      await service("registry.example.com:5000/team/site:3");
      image("old", ["example/site:3"]);
      expect(await labels()).toEqual(["example/site:3"]);
    },
  );

  it("go at once with the stopped containers that held them, in the cleanup that takes both", async () => {
    await service("example/site:3");
    image("site-2", ["example/site:2"]);
    context.docker.containers.push({
      ...container("shop_web.1.old", "example/site:2", { "com.docker.swarm.service.name": "shop_web" }),
      imageId: "sha256:site-2",
      state: "exited",
    });
    expect(await labels()).toEqual([]);
    const { items } = (await api<CleanupPreview>("GET", "/server/docker/cleanup/system")).body;
    expect(items.map(({ label }) => label)).toEqual(["shop_web.1.old", "example/site:2"]);
  });

  it("stay while a deployment is under way, which may be about to start from one", async () => {
    await service("example/site:3");
    image("site-2", ["example/site:2"]);
    let end = () => {};
    context.deps.actions.enqueue({
      type: "service.deploy",
      title: "Deploy shop/web",
      projectName: "shop",
      serviceName: "web",
      run: () =>
        new Promise<void>((resolve) => {
          end = resolve;
        }),
    });
    expect(await clean()).toContain("Left example/site:2 in place: a deployment is under way");
    end();
    expect(context.docker.removedImageReferences).toEqual([]);
  });
});
