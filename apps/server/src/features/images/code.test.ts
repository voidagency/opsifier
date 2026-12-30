import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { mkdir, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ImageBuild } from "@opsifier/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FakeTools } from "../../core/tools";
import { until } from "../../testing/nodes";
import { addKnownHost } from "../known-hosts/service";
import { LinkClient } from "../nodes/client";
import { endWork } from "../nodes/work";
import { builderOf } from "./builder";
import { receiveCode, withSentCode } from "./code";
import { listOpenBuilds, updateBuild } from "./repo";
import { GB } from "./simulated";
import { type Closing, hasBsdtar, holdBuilds, type ImagePanel, openWithNode, PROJECT } from "./testing";

// Each test starts a panel or two, which a busy machine takes its time over.
vi.setConfig({ testTimeout: 20_000 });

const closing: Closing = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closing.splice(0).reverse()) {
    await close();
  }
});

const version = { kind: "tag", name: "v1.0.0" } as const;
const toolsOf = (deps: ImagePanel["deps"]) => deps.tools as FakeTools;
const leftIn = (dataDir: string) => readdirSync(join(dataDir, "tmp"));
/** The folder of the code a build was given: its Dockerfile is at the top. */
const treeOf = (args: readonly string[]) =>
  (args.find((arg) => arg.startsWith("--file=")) ?? "").slice("--file=".length, -"/Dockerfile".length);
const heldBack = (panel: ImagePanel, { number }: ImageBuild) =>
  until(
    () => panel.build(number),
    ({ wait }) => wait?.reason === "trouble",
  );

/** What the Action of a build has said so far. */
const logOf = async (panel: ImagePanel, { number, imageName }: ImageBuild): Promise<string> => {
  const { actionId } = await panel.build(number, imageName);
  return actionId === null ? "" : (await panel.ask<{ log: string }>(`actions/${actionId}`)).log;
};
/** Has something more happen as the panel writes the files of a commit in a folder. */
const onCheckout = (panel: ImagePanel, work: (tree: string) => Promise<void> | void) => {
  const option = "--work-tree=";
  panel.tools.handler = async ({ command, args }) => {
    if (command === "git" && args.includes("checkout")) {
      await work((args.find((arg) => arg.startsWith(option)) ?? "").slice(option.length));
    }
    return undefined;
  };
};
/** 6 GB of code, as far as anybody can see: next to nothing is written. */
const grow = async (tree: string) => {
  await mkdir(tree, { recursive: true });
  await writeFile(join(tree, "large"), "");
  await truncate(join(tree, "large"), 6 * GB);
};

describe.skipIf(!hasBsdtar)("the code of an image built on another server", () => {
  it("is all of the repository that server gets: neither account nor key leaves the panel", async () => {
    const { panel, far, there } = await openWithNode(closing);
    panel.connectGithub("octo");
    addKnownHost(
      panel.deps,
      { host: "git.example.com", port: 22, publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEZha2VLZXk" },
      "admin@example.com",
    );
    const { items } = await panel.ask<{ items: Array<{ id: string }> }>("image-destinations");
    await panel.addImage({
      name: "blog",
      source: { type: "git", url: "git@git.example.com:acme/blog.git" },
      targets: [{ destination: items[0]?.id ?? "", repository: "acme/blog" }],
    });
    await panel.ask(`projects/${PROJECT}/images/blog/ssh-key`, { method: "POST" });
    const said: string[] = [];
    const real = LinkClient.prototype.send;
    vi.spyOn(LinkClient.prototype, "send").mockImplementation(function (this: LinkClient, request) {
      said.push(
        `${request.path} ${JSON.stringify(request.headers)} ${typeof request.body === "string" ? request.body : ""}`,
      );
      return real.call(this, request);
    });
    const seen: string[][] = [];
    there.onBuild = ({ args }) => {
      seen.push(readdirSync(treeOf(args)));
      return undefined;
    };

    for (const image of [undefined, "blog"]) {
      expect((await panel.settled(await panel.start(version, {}, image))).status).toBe("succeeded");
    }
    await panel.minutesLater(5);

    // Both were read with what the panel holds, and by the panel alone.
    const read = toolsOf(panel.deps)
      .callsTo("git")
      .filter(({ args }) => args.includes("fetch"));
    expect(read.map(({ args }) => args.at(-2))).toEqual([
      "https://github.com/acme/shop.git",
      "git@git.example.com:acme/blog.git",
    ]);
    expect(toolsOf(far.context.deps).callsTo("git")).toEqual([]);
    expect(seen).toEqual([["Dockerfile"], ["Dockerfile"]]);
    expect(said.filter((line) => line.includes("/images/build "))).toHaveLength(2);
    expect(said.join("\n")).not.toMatch(/ghp_octo|PRIVATE KEY/);
    const orders = said.filter((line) => line.includes("/link/images/")).join("\n");
    expect(orders).not.toMatch(/github\.com|git\.example\.com/);
    expect([...leftIn(panel.context.dataDir), ...leftIn(far.context.dataDir)]).toEqual([]);
  });

  it("is what the repository holds, links and rights included", async () => {
    const { panel, there } = await openWithNode(closing);
    const tools = toolsOf(panel.deps);
    tools.checkoutFiles = { Dockerfile: "FROM scratch\n", "bin/été.sh": "#!/bin/sh\n" };
    // A build is only ever given what is inside: where a link leads is nobody's business but its own.
    tools.checkoutLinks = { latest: "bin", elsewhere: "../../somewhere", absolute: "/etc/hostname" };
    let seen: unknown;
    there.onBuild = ({ args }) => {
      const tree = treeOf(args);
      seen = [
        readFileSync(join(tree, "bin", "été.sh"), "utf8"),
        ...["latest", "elsewhere", "absolute"].map((name) => readlinkSync(join(tree, name))),
        (statSync(join(tree, "bin")).mode & 0o777).toString(8),
      ];
      return undefined;
    };
    expect((await panel.settled(await panel.start(version))).status).toBe("succeeded");
    expect(seen).toEqual(["#!/bin/sh\n", "bin", "../../somewhere", "/etc/hostname", "755"]);
  });

  it("takes room on the panel's own disk, which is waited for", async () => {
    const { panel } = await openWithNode(closing);
    panel.images.freeBytes = 5.5 * GB;
    const build = await panel.start(version);
    expect((await heldBack(panel, build)).wait?.problem).toMatchObject({
      code: "panel_disk_low",
      params: { free: "5.5 GB" },
    });
    expect((await panel.list()).troubles).toMatchObject([{ kind: "server", name: "far", images: 1 }]);
    await panel.minutesLater(5);
    expect((await panel.build(1)).status).toBe("waiting");
    panel.images.freeBytes = 40 * GB;
    await panel.minutesLater(5);
    expect((await panel.settled(build)).status).toBe("succeeded");
  });

  it("goes before what the panel's own builder keeps there", async () => {
    const { panel } = await openWithNode(closing);
    await panel.letBuild();
    builderOf(panel.deps).lookMs = 5;
    panel.images.freeBytes = 5.5 * GB;
    panel.images.cacheBytes = 60 * GB;
    expect(await panel.settled(await panel.start(version))).toMatchObject({
      status: "succeeded",
      server: "far",
    });
    expect(panel.images).toMatchObject({ cleanings: 1, cacheBytes: 0 });
  });

  it("is only sent to a server that has room for it, which says so before anything is fetched", async () => {
    const { panel, there } = await openWithNode(closing);
    // Its builder has a disk of its own, with plenty of room.
    there.codeFreeBytes = 5.5 * GB;
    const build = await panel.start(version);
    expect((await heldBack(panel, build)).wait?.problem).toMatchObject({
      code: "code_disk_low",
      params: { free: "5.5 GB" },
    });
    const fetched = () =>
      toolsOf(panel.deps)
        .callsTo("git")
        .filter(({ args }) => args.includes("fetch"));
    expect(fetched()).toEqual([]);
    there.codeFreeBytes = 6 * GB;
    await panel.minutesLater(1);
    expect((await panel.settled(build)).status).toBe("succeeded");
    expect(fetched()).toHaveLength(1);
  });

  it("fails that image alone when it takes more than the room there is on the panel's server", async () => {
    const { panel } = await openWithNode(closing);
    await panel.addImages("blog");
    panel.images.freeBytes = 10.5 * GB;
    onCheckout(panel, grow);
    expect(await panel.built(version)).toMatchObject({
      status: "failed",
      problem: { code: "code_too_large_for_panel", params: { size: "5.5 GB" } },
    });
    expect((await panel.list()).troubles).toEqual([]);
    expect(leftIn(panel.context.dataDir)).toEqual([]);
    panel.tools.handler = undefined;
    expect((await panel.built(version, {}, "blog")).status).toBe("succeeded");
  });

  it("fails that image alone when it takes more than the room there is where it is built", async () => {
    const { panel, there } = await openWithNode(closing);
    there.codeFreeBytes = 10.5 * GB;
    onCheckout(panel, grow);
    expect(await panel.built(version)).toMatchObject({
      status: "failed",
      problem: { code: "code_too_large_for_server", params: { size: "6.0 GB", room: "5.5 GB" } },
    });
    expect((await panel.list()).troubles).toEqual([]);
    expect(panel.tools.callsTo("bsdtar")).toEqual([]);
  });

  it("is not sent to a server that has no room left since it was asked to build", async () => {
    const { panel, there } = await openWithNode(closing);
    onCheckout(panel, () => {
      there.codeFreeBytes = 5.5 * GB;
    });
    const build = await panel.start(version);
    expect((await heldBack(panel, build)).wait?.problem).toMatchObject({
      code: "code_disk_low",
      params: { free: "5.5 GB" },
    });
    expect(panel.tools.callsTo("bsdtar")).toEqual([]);
    // That server had not begun: the build has all its tries.
    expect(
      listOpenBuilds(panel.deps.db).map(({ build: { attempts, returns } }) => [attempts, returns]),
    ).toEqual([[0, 1]]);
    panel.tools.handler = undefined;
    there.codeFreeBytes = 400 * GB;
    await panel.minutesLater(1);
    expect((await panel.settled(build)).status).toBe("succeeded");
  });

  it("waits for another's that the same server is being sent when there may not be room for both", async () => {
    const { panel, far, there } = await openWithNode(closing);
    const { deps } = far.context;
    there.codeFreeBytes = 12 * GB;
    builderOf(deps).lookMs = 5;
    const others = new PassThrough();
    const receiving = receiveCode(deps, others, AbortSignal.timeout(20_000));
    await expect.poll(() => toolsOf(deps).callsTo("bsdtar").length).toBe(1);
    const build = await panel.start(version);
    await expect.poll(() => logOf(panel, build)).toContain("Waiting for the code of another image");
    expect(panel.tools.callsTo("bsdtar")).toEqual([]);
    others.end();
    await receiving.catch(() => undefined);
    expect((await panel.settled(build)).status).toBe("succeeded");
  });

  it("is on the panel only until the server that builds has it", async () => {
    const { panel, there } = await openWithNode(closing);
    const gate = holdBuilds(there);
    const build = await panel.start(version);
    await expect.poll(() => gate.begun.length).toBe(1);
    const { dataDir } = panel.context;
    expect(leftIn(dataDir).flatMap((name) => readdirSync(join(dataDir, "tmp", name)))).toEqual([]);
    gate.open();
    expect((await panel.settled(build)).status).toBe("succeeded");
  });

  it("is fetched beside another's when there is room for both, however large they are", async () => {
    const { panel } = await openWithNode(closing);
    await panel.letBuild("far", { atOnce: 2 });
    await panel.addImages("blog");
    builderOf(panel.deps).lookMs = 5;
    const fetching: Array<() => void> = [];
    panel.tools.handler = ({ command, args, signal }) =>
      command === "git" && args.includes("fetch")
        ? new Promise((resolve, reject) => {
            fetching.push(() => resolve(undefined));
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          })
        : undefined;
    const start = async (name: string) => {
      const builds = [
        await panel.start({ kind: "tag", name }),
        await panel.start({ kind: "tag", name }, {}, "blog"),
      ];
      await expect.poll(() => fetching.length).toBeGreaterThan(0);
      return builds as [ImageBuild, ImageBuild];
    };

    panel.images.freeBytes = 12 * GB;
    const [one, other] = await start("v1.0.0");
    const logs = () => Promise.all([one, other].map((build) => logOf(panel, build)));
    await expect.poll(async () => (await logs()).join("")).toContain("Waiting for the code of another image");
    expect(fetching).toHaveLength(1);
    fetching.shift()?.();
    expect((await panel.settled(one)).status).toBe("succeeded");
    await expect.poll(() => fetching.length).toBe(1);
    fetching.shift()?.();
    expect((await panel.settled(other)).status).toBe("succeeded");

    panel.images.freeBytes = 40 * GB;
    const both = await start("v1.1.0");
    await expect.poll(() => fetching.length).toBe(2);
    for (const go of fetching.splice(0)) {
      go();
    }
    for (const build of both) {
      expect((await panel.settled(build)).status).toBe("succeeded");
    }
  });

  it("is gone when nobody asks for the build it was sent for", async () => {
    const { far } = await openWithNode(closing);
    // As when that server was started again in between.
    await expect(withSentCode(far.context.deps, "gone", async () => {})).rejects.toMatchObject({
      code: "server_stopping",
    });
  });
});

describe.skipIf(!hasBsdtar)("a server that builds and is started again", () => {
  it("costs the build nothing: it keeps its place and all its tries", async () => {
    const { panel, far, there } = await openWithNode(closing);
    await panel.addImages("blog");
    const gate = holdBuilds(there);
    const build = await panel.start(version);
    panel.context.advance(1000);
    const next = await panel.start(version, {}, "blog");
    // Far more often than a build of its own may fail.
    for (let times = 1; times <= 5; times += 1) {
      await expect.poll(() => gate.begun.length).toBe(times);
      endWork(far.context.deps);
      await until(
        () => panel.build(build.number),
        ({ status }) => status === "waiting",
      );
      await panel.minutesLater(1);
    }
    await expect.poll(() => gate.begun.length).toBe(6);
    expect((await panel.build(1, "blog")).status).toBe("waiting");
    gate.open();
    expect(await panel.settled(build)).toMatchObject({ status: "succeeded", server: "far", returns: 5 });
    expect((await panel.settled(next)).status).toBe("succeeded");
    expect(leftIn(far.context.dataDir)).toEqual([]);
  });

  it("is given up when it never ends", async () => {
    const { panel, far, there } = await openWithNode(closing);
    const gate = holdBuilds(there);
    const build = await panel.start(version);
    await expect.poll(() => gate.begun.length).toBe(1);
    updateBuild(panel.deps.db, listOpenBuilds(panel.deps.db)[0]?.build.id ?? "", { returns: 11 });
    endWork(far.context.deps);
    await until(
      () => panel.build(build.number),
      ({ status }) => status === "waiting",
    );
    await panel.minutesLater(1);
    await expect.poll(() => gate.begun.length).toBe(2);
    endWork(far.context.deps);
    expect(await panel.settled(build)).toMatchObject({
      status: "failed",
      problem: {
        code: "server_stopping",
        message: expect.stringContaining("It went back in line 12 times, and is given up."),
      },
    });
  });
});
