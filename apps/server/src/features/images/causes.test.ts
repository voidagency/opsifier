import type { ActionEntry, ImageBuild } from "@opsifier/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DockerDriverError } from "../../core/docker/driver";
import { until } from "../../testing/nodes";
import { BUILDER_CONTAINER, builderOf } from "./builder";
import { findImage, listOpenBuilds } from "./repo";
import { GB, type SimulatedImages } from "./simulated";
import {
  type Closing,
  hasBsdtar,
  IMAGE,
  type ImagePanel,
  openWithImage,
  openWithNode,
  PROJECT,
  REGISTRY,
  RULES,
  refusalOf,
} from "./testing";

// Each test starts a panel or two, which a busy machine takes its time over.
vi.setConfig({ testTimeout: 20_000 });

/** What several images need alike: told apart from what is wrong with one of them, and waited for. */

const closing: Closing = [];
const open = async (...args: Parameters<typeof openWithImage>) => {
  const panel = await openWithImage(...args);
  closing.push(() => panel.context.close());
  return panel;
};

afterEach(async () => {
  for (const close of closing.splice(0).reverse()) {
    await close();
  }
});

const tag = (name: string) => ({ kind: "tag", name }) as const;
const refsOf = (panel: ImagePanel, image: string) => panel.call(`projects/${PROJECT}/images/${image}/refs`);

/** How the images stand, by name: what kept their repository from being read, and what holds them. */
async function stands(panel: ImagePanel) {
  const { items } = await panel.list();
  return Object.fromEntries(
    items.map(({ name, repositoryProblem, troubles }) => [name, [repositoryProblem?.code ?? null, troubles]]),
  );
}

const troublesOf = async (panel: ImagePanel) =>
  (await panel.list()).troubles.map(({ id, name, problem, images }) => [id, name, problem.code, images]);

/** The build once it is back in line, for something that is not its own. */
const heldBack = (panel: ImagePanel, { number, imageName }: ImageBuild) =>
  until(
    () => panel.build(number, imageName),
    ({ wait }) => wait?.reason === "trouble",
  );

const attemptsOf = (panel: ImagePanel) =>
  listOpenBuilds(panel.deps.db).map(({ build }) => [build.number, build.attempts]);

describe("GitHub", () => {
  it("refusing the panel's account is one trouble, whatever the number of images", async () => {
    const panel = await open();
    panel.connectGithub();
    await panel.addImages("blog", "docs");
    panel.images.githubRefuses = true;

    for (const image of [IMAGE, "blog", "docs"]) {
      expect(await refusalOf(refsOf(panel, image))).toEqual({ status: 409, code: "github_refused" });
    }
    // Asked once: the answer is the same for every repository of the account.
    expect(panel.images.signIns).toBe(1);
    const { troubles } = await panel.list();
    expect(troubles).toEqual([
      {
        id: "host:github.com",
        kind: "host",
        name: "github.com",
        problem: {
          code: "github_refused",
          message: expect.stringContaining("Bad credentials"),
          params: { reason: "Bad credentials" },
        },
        since: expect.any(String),
        images: 3,
      },
    ]);
    const held = ["github_refused", ["host:github.com"]];
    expect(await stands(panel)).toEqual({ [IMAGE]: held, blog: held, docs: held });

    // A repository anybody can read needs no account.
    panel.images.open.add("github.com/acme/docs");
    expect((await refsOf(panel, "docs")).status).toBe(200);
    expect(await stands(panel)).toEqual({ [IMAGE]: held, blog: held, docs: [null, []] });
    expect(await troublesOf(panel)).toEqual([["host:github.com", "github.com", "github_refused", 2]]);

    await panel.minutesLater(1);
    expect(await troublesOf(panel)).toEqual([["host:github.com", "github.com", "github_refused", 2]]);
    panel.images.githubRefuses = false;
    await panel.minutesLater(2);
    expect(await troublesOf(panel)).toEqual([]);
    expect(await stands(panel)).toEqual({ [IMAGE]: [null, []], blog: [null, []], docs: [null, []] });
  });

  it("is asked again as soon as another account is connected", async () => {
    const panel = await open();
    // Without any account, that is what is missing.
    panel.images.closed.add("github.com/acme/shop");
    expect((await refusalOf(refsOf(panel, IMAGE))).code).toBe("github_missing");
    // By now, it is looked at once in ten minutes.
    for (const minutes of [1, 2, 4, 8]) {
      await panel.minutesLater(minutes);
    }
    expect(await troublesOf(panel)).toEqual([["host:github.com", "github.com", "github_missing", 1]]);

    panel.images.closed.clear();
    await panel.minutesLater(1);
    expect(await troublesOf(panel)).toHaveLength(1);
    panel.context.advance(1000);
    panel.connectGithub();
    await panel.minutesLater(0);
    expect(await troublesOf(panel)).toEqual([]);
  });

  it("taking the account, a repository it can't read is that image's own matter", async () => {
    const panel = await open();
    panel.connectGithub();
    await panel.addImages("blog");
    panel.images.closed.add("github.com/acme/blog");
    expect((await refusalOf(refsOf(panel, "blog"))).code).toBe("repository_access");
    expect((await refsOf(panel, IMAGE)).status).toBe(200);
    expect(await stands(panel)).toEqual({ [IMAGE]: [null, []], blog: ["repository_access", []] });
    expect(await troublesOf(panel)).toEqual([]);
  });

  it("not answering is told apart from refusing", async () => {
    const panel = await open();
    panel.connectGithub();
    panel.images.unreachable.add("github.com");
    expect((await refusalOf(refsOf(panel, IMAGE))).code).toBe("repository_host_unreachable");
    expect(await troublesOf(panel)).toEqual([
      ["host:github.com", "github.com", "repository_host_unreachable", 1],
    ]);
  });
});

describe("a registry that does not answer", () => {
  it("has the builds of every image that needs it wait, and start by themselves", async () => {
    const panel = await open({}, { atOnce: 2 });
    await panel.addImages("blog", "docs");
    panel.images.unreachable.add(REGISTRY);
    const first = await panel.start(tag("v1.0.0"));
    const held = await heldBack(panel, first);
    expect(held).toMatchObject({
      status: "waiting",
      problem: null,
      wait: { reason: "trouble", problem: { code: "registry_no_answer", params: { registry: REGISTRY } } },
    });
    expect(await troublesOf(panel)).toEqual([[expect.any(String), "Ours", "registry_no_answer", 3]]);
    const { items } = await panel.ask<{ items: Array<{ problem: { code: string } | null }> }>(
      "image-destinations",
    );
    expect(items[0]?.problem?.code).toBe("registry_no_answer");

    // Nobody tries again and again meanwhile, and no other image finds out for itself.
    const others = [
      await panel.start(tag("v1.0.0"), {}, "blog"),
      await panel.start(tag("v1.0.0"), {}, "docs"),
    ];
    await panel.minutesLater(1);
    for (const { number, imageName } of others) {
      expect(await panel.build(number, imageName)).toMatchObject({
        status: "waiting",
        wait: { reason: "trouble" },
      });
    }
    const actions = async () =>
      (await panel.ask<{ items: ActionEntry[] }>("actions")).items.filter(
        ({ type }) => type === "image.build",
      );
    expect(await actions()).toHaveLength(1);
    // What was found before anything was built costs no attempt.
    expect(attemptsOf(panel)).toEqual([
      [1, 0],
      [1, 0],
      [1, 0],
    ]);

    panel.images.unreachable.clear();
    await panel.minutesLater(2);
    for (const build of [first, ...others]) {
      expect(await panel.settled(build)).toMatchObject({ status: "succeeded", problem: null });
    }
    expect(await troublesOf(panel)).toEqual([]);
  });

  it("is over as soon as somebody signs in there again", async () => {
    const panel = await open();
    panel.registry().accounts = new Map([["builder", "another-password"]]);
    const build = await panel.start(tag("v1.0.0"));
    expect((await heldBack(panel, build)).wait?.problem?.code).toBe("registry_access");
    const { items } = await panel.ask<{ items: Array<{ id: string }> }>("image-destinations");
    await panel.ask(`image-destinations/${items[0]?.id}`, {
      method: "PUT",
      body: { name: "Ours", address: REGISTRY, username: "builder", password: "another-password" },
    });
    expect((await panel.settled(build)).status).toBe("succeeded");
  });

  it("gone once it has the image, is only given its names when it is back", async () => {
    const panel = await open();
    panel.registry().handler = (method) => {
      if (method !== "PUT") {
        return undefined;
      }
      panel.images.unreachable.add(REGISTRY);
      return new Response("", { status: 503 });
    };
    const build = await panel.start(tag("v1.0.0"));
    const { digest } = await heldBack(panel, build);
    expect(digest).toMatch(/^sha256:/);

    panel.registry().handler = undefined;
    panel.images.unreachable.clear();
    await panel.minutesLater(1);
    expect(await panel.settled(build)).toMatchObject({
      status: "succeeded",
      digest,
      reusedBuild: null,
      problem: null,
    });
    expect(panel.registry().tags("acme/shop")).toEqual({ "1.0.0": digest, latest: digest });
    expect(panel.images.built).toBe(1);
  });
});

/** A registry that stops answering that server in the middle of a build. */
const silent = (server: SimulatedImages, host: string) => () => {
  server.unreachable.add(host);
  return {
    exitCode: 1,
    tail: [`ERROR: failed to solve: failed to do request: Head "https://${host}/v2/": dial tcp: i/o timeout`],
  };
};

describe("the server that builds", () => {
  it("builds nothing while its disk is nearly full, and goes on once there is room", async () => {
    const panel = await open();
    builderOf(panel.deps).lookMs = 5;
    panel.images.freeBytes = 2.1 * GB;
    const build = await panel.start(tag("v1.0.0"));
    const { wait } = await heldBack(panel, build);
    expect(wait?.problem).toMatchObject({ code: "server_disk_low", params: { free: "2.1 GB" } });
    expect(await troublesOf(panel)).toEqual([["server:main", "main", "server_disk_low", 1]]);
    expect((await panel.builders())[0]?.problem?.code).toBe("server_disk_low");
    expect(attemptsOf(panel)).toEqual([[1, 0]]);

    await panel.minutesLater(1);
    expect((await panel.build(1)).status).toBe("waiting");
    panel.images.freeBytes = 40 * GB;
    await panel.minutesLater(2);
    expect((await panel.settled(build)).status).toBe("succeeded");
  });

  it("does not start for ever what fills its disk each time", async () => {
    const panel = await open();
    builderOf(panel.deps).lookMs = 5;
    panel.images.onBuild = () => {
      panel.images.freeBytes = 1 * GB;
      return {
        exitCode: 1,
        tail: ["ERROR: failed to solve: write /var/lib/x: no space left on device"],
      };
    };
    const build = await panel.start(tag("v1.0.0"));
    await heldBack(panel, build);
    expect(attemptsOf(panel)).toEqual([[1, 1]]);
    panel.images.freeBytes = 40 * GB;
    await panel.minutesLater(1);
    expect(await panel.settled(build)).toMatchObject({
      status: "failed",
      problem: { code: "server_disk_low" },
    });
  });

  it("without the disk its builder writes to builds nothing, and goes on by itself once it is back", async () => {
    const panel = await open();
    await panel.settled(await panel.start({ kind: "branch", name: "main" }));
    // It started again before that disk was there, so Docker could not start the builder.
    const { docker } = panel.context;
    await docker.stopContainer(BUILDER_CONTAINER);
    const reason =
      "error while mounting volume '/var/lib/docker/volumes/builder/_data': failed to mount local volume: mount /mnt/builds/buildkit:/var/lib/docker/volumes/builder/_data, flags: 0x1000: no such file or directory";
    const start = vi
      .spyOn(docker, "startContainer")
      .mockRejectedValue(new DockerDriverError(`start container: ${reason}`, 500));
    const build = await panel.start(tag("v1.0.0"));
    expect((await heldBack(panel, build)).wait?.problem).toMatchObject({
      code: "builder_failed",
      params: { reason },
    });
    expect(await troublesOf(panel)).toEqual([["server:main", "main", "builder_failed", 1]]);
    await panel.minutesLater(1);
    expect((await panel.build(build.number)).status).toBe("waiting");
    expect(attemptsOf(panel)).toEqual([[build.number, 0]]);

    start.mockRestore();
    await panel.minutesLater(2);
    expect(await panel.settled(build)).toMatchObject({ status: "succeeded", problem: null });
    expect(await troublesOf(panel)).toEqual([]);
  });

  it.skipIf(!hasBsdtar)(
    "cut off from what the panel reaches is what holds its images, and nothing else is",
    async () => {
      const { panel, there } = await openWithNode(closing);
      // The panel reads the repository for it, so this is nothing to that server.
      there.unreachable.add("github.com");
      there.onBuild = silent(there, REGISTRY);
      const build = await panel.start(tag("v1.0.0"));
      expect((await heldBack(panel, build)).wait?.problem).toMatchObject({
        code: "server_cut_off",
        params: { host: REGISTRY },
      });
      expect(await troublesOf(panel)).toEqual([[expect.any(String), "far", "server_cut_off", 1]]);
      // The panel speaks to that registry: neither it nor the image has anything wrong of its own.
      expect((await refsOf(panel, IMAGE)).status).toBe(200);
      expect((await stands(panel))[IMAGE]).toEqual([null, [expect.any(String)]]);

      await panel.minutesLater(1);
      expect((await panel.build(1)).status).toBe("waiting");
      there.onBuild = undefined;
      there.unreachable.delete(REGISTRY);
      await panel.minutesLater(2);
      expect(await panel.settled(build)).toMatchObject({ status: "succeeded", server: "far" });
      expect(await troublesOf(panel)).toEqual([]);
    },
  );

  it.skipIf(!hasBsdtar)(
    "has to reach its mirror when images go there too, and does without it otherwise",
    async () => {
      const { panel, there } = await openWithNode(closing);
      const { items } = await panel.ask<{ items: Array<{ id: string }> }>("image-destinations");
      await panel.letBuild("far", { mirror: items[0]?.id ?? "" });
      there.onBuild = silent(there, REGISTRY);
      const build = await panel.start(tag("v1.0.0"));
      expect((await heldBack(panel, build)).wait?.problem).toMatchObject({
        code: "server_cut_off",
        params: { host: REGISTRY },
      });
      there.onBuild = undefined;
      there.unreachable.clear();
      await panel.minutesLater(1);
      expect((await panel.settled(build)).status).toBe("succeeded");

      // Another registry is the mirror from now on, and nothing is sent to it.
      const mirror = await panel.addRegistry("Copies", "copies.example.com");
      await panel.letBuild("far", { mirror: mirror.id });
      there.onBuild = silent(there, mirror.address);
      expect(await panel.built(tag("v1.1.0"))).toMatchObject({
        status: "failed",
        problem: { code: "build_failed" },
      });
      expect(await troublesOf(panel)).toEqual([]);
    },
  );

  it("out of its registry's good graces is left alone for half an hour", async () => {
    const panel = await open();
    let limited = true;
    panel.images.onBuild = () =>
      limited
        ? {
            exitCode: 1,
            tail: [
              "ERROR: failed to solve: node:22: failed to resolve source metadata for docker.io/library/node:22: toomanyrequests: You have reached your pull rate limit",
            ],
          }
        : undefined;
    const build = await panel.start(tag("v1.0.0"));
    expect((await heldBack(panel, build)).wait?.problem?.code).toBe("registry_limited");
    // It stopped at its first step: that is no attempt.
    expect(attemptsOf(panel)).toEqual([[1, 0]]);
    limited = false;
    await panel.minutesLater(20);
    expect((await panel.build(1)).status).toBe("waiting");
    await panel.minutesLater(10);
    expect((await panel.settled(build)).status).toBe("succeeded");
  });
});

describe("a registry that takes no more requests", () => {
  const LIMITED = "limited.example.net";
  /** What BuildKit says once that registry has turned it away, and what the Dockerfile says. */
  const from = (address: string) => ({ Dockerfile: `FROM ${address}/tools/base:1\n` });
  const turnedAway = (step: string, answer: string) => ({
    exitCode: 1,
    tail: [` > ${step}:`, "------", `ERROR: failed to build: failed to solve: ${answer}`],
  });
  const NO_MORE = turnedAway(
    `[internal] load metadata for ${LIMITED}/tools/base:1`,
    `${LIMITED}/tools/base:1: failed to resolve source metadata for ${LIMITED}/tools/base:1: unexpected status from HEAD request to https://${LIMITED}/v2/tools/base/manifests/1: 429 Too Many Requests`,
  );
  const forImage = (args: readonly string[], name: string) =>
    args.some((arg) => arg.includes(`acme/${name}`));

  it("holds the images that need it, and no other", async () => {
    const panel = await open();
    const { tools } = panel;
    await panel.addImages("blog", "docs");
    tools.checkoutFiles = from(LIMITED);
    // This one is known to be built on something from there.
    expect((await panel.built(tag("v1.0.0"), {}, "docs")).status).toBe("succeeded");
    const begun: string[] = [];
    let limited = true;
    panel.images.onBuild = ({ args }) => {
      const name = ["blog", "docs"].find((each) => forImage(args, each)) ?? IMAGE;
      begun.push(name);
      return limited && name !== "blog" ? NO_MORE : undefined;
    };

    const build = await panel.start(tag("v1.0.0"));
    expect((await heldBack(panel, build)).wait?.problem).toMatchObject({
      code: "registry_limited",
      params: { registry: LIMITED },
    });
    expect(await troublesOf(panel)).toEqual([
      [expect.stringContaining(`registry:${LIMITED}@`), LIMITED, "registry_limited", 2],
    ]);
    const docs = await panel.start(tag("v1.1.0"), {}, "docs");
    expect((await heldBack(panel, docs)).wait?.problem?.code).toBe("registry_limited");
    tools.checkoutFiles = from("docker.io");
    expect((await panel.built(tag("v1.0.0"), {}, "blog")).status).toBe("succeeded");
    expect(begun).toEqual([IMAGE, "blog"]);

    limited = false;
    tools.checkoutFiles = from(LIMITED);
    await panel.minutesLater(30);
    expect((await panel.settled(build)).status).toBe("succeeded");
    expect((await panel.settled(docs)).status).toBe("succeeded");
    expect(await troublesOf(panel)).toEqual([]);
  });

  it("is waited for longer each time it turns a build away", async () => {
    const panel = await open();
    await panel.addImages("blog");
    panel.tools.checkoutFiles = from(LIMITED);
    panel.images.onBuild = () => NO_MORE;
    const builds = [await panel.start(tag("v1.0.0")), await panel.start(tag("v1.0.0"), {}, "blog")];
    const [first, second] = builds as [ImageBuild, ImageBuild];
    await heldBack(panel, first);
    await heldBack(panel, second);
    const { troubles } = await panel.list();
    await panel.minutesLater(30);
    // Both were tried again, and the same thing has gone on since the first time.
    await heldBack(panel, first);
    await heldBack(panel, second);
    expect((await panel.list()).troubles).toEqual(troubles);
    await panel.minutesLater(29);
    expect((await panel.build(first.number)).wait?.reason).toBe("trouble");
    expect(attemptsOf(panel).map(([, attempts]) => attempts)).toEqual([0, 0]);
  });

  it.skipIf(!hasBsdtar)("does so for the server it has turned away, and not for the others", async () => {
    const { panel, there } = await openWithNode(closing);
    await panel.letBuild("main");
    const [registry] = (await panel.ask<{ items: Array<{ id: string }> }>("image-destinations")).items;
    await panel.addImage({
      name: "blog",
      server: "main",
      source: { type: "github", repository: "acme/blog" },
      targets: [{ destination: registry?.id ?? "", repository: "acme/blog" }],
    });
    panel.tools.checkoutFiles = from(LIMITED);
    there.onBuild = () => NO_MORE;
    await panel.ask(`projects/${PROJECT}/images/${IMAGE}`, {
      method: "PUT",
      body: {
        source: { type: "github", repository: "acme/shop" },
        targets: [{ destination: registry?.id ?? "", repository: "acme/shop" }],
        rules: [...RULES],
        server: "far",
      },
    });
    const build = await panel.start(tag("v1.0.0"));
    await heldBack(panel, build);
    expect((await panel.built(tag("v1.0.0"), {}, "blog")).status).toBe("succeeded");
    expect((await panel.built(tag("v1.1.0"), {}, "blog")).status).toBe("succeeded");
    // The other server was let through, which says nothing of this one.
    expect(await troublesOf(panel)).toEqual([[expect.any(String), LIMITED, "registry_limited", 1]]);
  });

  it("has the name it has on the panel when images are sent there", async () => {
    const panel = await open();
    await panel.addImages("blog");
    panel.images.onBuild = () =>
      turnedAway(
        "exporting to image",
        `failed to push ${REGISTRY}/acme/shop:1.0.0: unexpected status from POST request to https://${REGISTRY}/v2/acme/shop/blobs/uploads/: 429 Too Many Requests`,
      );
    await heldBack(panel, await panel.start(tag("v1.0.0")));
    // Both go there, whatever they are built on.
    expect(await troublesOf(panel)).toEqual([[expect.any(String), "Ours", "registry_limited", 2]]);
  });

  it("is not one whose name is in a Dockerfile", async () => {
    const panel = await open();
    await panel.addImages("blog");
    panel.tools.checkoutFiles = { Dockerfile: "FROM busybox:toomanyrequests\n" };
    panel.images.onBuild = ({ args }) =>
      forImage(args, "shop")
        ? turnedAway(
            "[internal] load metadata for docker.io/library/busybox:toomanyrequests",
            "docker.io/library/busybox:toomanyrequests: not found",
          )
        : undefined;
    expect(await panel.built(tag("v1.0.0"))).toMatchObject({
      status: "failed",
      problem: { code: "base_image_missing" },
    });
    expect(await troublesOf(panel)).toEqual([]);
    expect((await panel.built(tag("v1.0.0"), {}, "blog")).status).toBe("succeeded");
  });
});

describe("what is wrong with one image", () => {
  it("fails that image alone, at once", async () => {
    const panel = await open();
    await panel.addImages("blog");
    panel.images.onBuild = ({ args }) =>
      args.some((arg) => arg.includes("acme/shop"))
        ? {
            exitCode: 1,
            tail: ['ERROR: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1'],
          }
        : undefined;
    expect(await panel.built(tag("v1.0.0"))).toMatchObject({
      status: "failed",
      problem: { code: "build_failed" },
    });
    expect((await panel.built(tag("v1.0.0"), {}, "blog")).status).toBe("succeeded");
    expect(await troublesOf(panel)).toEqual([]);
    expect(findImage(panel.deps.db, PROJECT, IMAGE)?.repositoryProblem ?? null).toBeNull();
  });
});
