import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ActionEntry,
  type CleanupPreview,
  type ImageBuild,
  imageBuilderCacheItem,
} from "@opsifier/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FakeTools } from "../../core/tools";
import { until } from "../../testing/nodes";
import { BUILDER_CONTAINER, builderOf, mostMemoryMb, reclaimableBytes } from "./builder";
import { GB } from "./simulated";
import { type Closing, hasBsdtar, holdBuilds, type ImagePanel, openWithImage, openWithNode } from "./testing";

const closing: Closing = [];

afterEach(async () => {
  for (const close of closing.splice(0).reverse()) {
    await close();
  }
});

const open = async (...how: Parameters<typeof openWithImage>): Promise<ImagePanel> => {
  const panel = await openWithImage(...how);
  closing.push(() => panel.context.close());
  builderOf(panel.deps).lookMs = 5;
  return panel;
};

const version = { kind: "tag", name: "v1.0.0" } as const;
/** The build once it is back in line, for something that is not its own. */
const heldBack = (panel: ImagePanel, { number }: ImageBuild) =>
  until(
    () => panel.build(number),
    ({ wait }) => wait?.reason === "trouble",
  );

describe("the room to begin", () => {
  it("is made of what the builder keeps before a disk is called full", async () => {
    const panel = await open();
    // The first build makes the builder, and leaves something in its cache.
    await panel.settled(await panel.start({ kind: "branch", name: "main" }));
    panel.images.freeBytes = 8 * GB;
    panel.images.cacheBytes = 3 * GB;
    expect(await panel.settled(await panel.start(version))).toMatchObject({ status: "succeeded" });
    expect(panel.images.cleanings).toBe(1);

    // Whatever is there is left alone while there is room.
    panel.images.cacheBytes = 3 * GB;
    await panel.settled(await panel.start({ kind: "tag", name: "v1.1.0" }));
    expect(panel.images.cleanings).toBe(1);
  });

  it("is waited for when the cache is not enough", async () => {
    const panel = await open();
    await panel.settled(await panel.start({ kind: "branch", name: "main" }));
    panel.images.freeBytes = 6 * GB;
    panel.images.cacheBytes = 1 * GB;
    const build = await panel.start(version);
    expect((await heldBack(panel, build)).wait?.problem).toMatchObject({
      code: "server_disk_low",
      params: { free: "7.0 GB" },
    });
    panel.images.freeBytes = 10 * GB;
    await panel.minutesLater(1);
    expect((await panel.settled(build)).status).toBe("succeeded");
  });

  it("is made of the cache again at each look, once a disk is known to be full", async () => {
    const panel = await open();
    await panel.settled(await panel.start({ kind: "branch", name: "main" }));
    // Too little even for the code, and a cache in use, with nothing to give back.
    panel.images.freeBytes = 5.5 * GB;
    const build = await panel.start(version);
    expect((await heldBack(panel, build)).wait?.problem?.code).toBe("server_disk_low");
    const { cleanings } = panel.images;
    panel.images.cacheBytes = 60 * GB;
    await panel.minutesLater(1);
    expect((await panel.settled(build)).status).toBe("succeeded");
    expect(panel.images).toMatchObject({ cleanings: cleanings + 1, cacheBytes: 0 });
  });

  it("is made without a byte written: nothing can be, on a disk that is full", async () => {
    const panel = await open();
    await panel.settled(await panel.start({ kind: "branch", name: "main" }));
    // Whatever is put with the panel's temporary files fails from here on, as it would.
    const folder = join(panel.context.dataDir, "tmp");
    rmSync(folder, { recursive: true, force: true });
    writeFileSync(folder, "");
    const builder = builderOf(panel.deps);
    panel.images.freeBytes = 0;
    panel.images.cacheBytes = 60 * GB;
    expect(await builder.cacheBytes()).toBe(60 * GB);
    await builder.discard();
    expect(panel.images).toMatchObject({ freeBytes: 60 * GB, cacheBytes: 0 });
  });

  it("is asked of the disk builds write to, and of the other one only what the code takes", async () => {
    const panel = await open();
    await panel.settled(await panel.start({ kind: "branch", name: "main" }));
    // The builder has a disk of its own, and the server's is nearly full.
    panel.images.freeBytes = 500 * GB;
    panel.images.codeFreeBytes = 8 * GB;
    panel.images.cacheBytes = 3 * GB;
    expect((await panel.settled(await panel.start(version))).status).toBe("succeeded");

    panel.images.codeFreeBytes = 5.5 * GB;
    const build = await panel.start({ kind: "tag", name: "v1.1.0" });
    expect((await heldBack(panel, build)).wait?.problem).toMatchObject({
      code: "code_disk_low",
      params: { free: "5.5 GB" },
    });
    // What the builder keeps is somewhere else: throwing it away would give nothing back.
    expect(panel.images).toMatchObject({ cleanings: 0, cacheBytes: 3 * GB });
    panel.images.codeFreeBytes = 8 * GB;
    await panel.minutesLater(1);
    expect((await panel.settled(build)).status).toBe("succeeded");

    panel.images.freeBytes = 6 * GB;
    panel.images.codeFreeBytes = 400 * GB;
    panel.images.cacheBytes = 0;
    const next = await panel.start({ kind: "tag", name: "v1.1.1" });
    expect((await heldBack(panel, next)).wait?.problem).toMatchObject({
      code: "server_disk_low",
      params: { free: "6.0 GB" },
    });
  });

  it("is asked of a builder that is up: one that was stopped can't say what its own disk has", async () => {
    const panel = await open();
    await panel.settled(await panel.start({ kind: "branch", name: "main" }));
    await panel.deps.docker.stopContainer(BUILDER_CONTAINER);
    // Docker's own disk is all there is to go by meanwhile. The builder has another one.
    const { docker } = panel.deps;
    vi.spyOn(docker, "runHelper").mockResolvedValue({
      exitCode: 0,
      stdout: `/dev/vda1 976562500 971562500 5000000 99% /host\n`,
      stderr: "",
    });
    expect((await panel.settled(await panel.start(version))).status).toBe("succeeded");
  });
});

describe("the room to go on", () => {
  it("is looked at while a build runs, which stops and gives back what it took", async () => {
    const panel = await open();
    const held = holdBuilds(panel.images);
    const build = await panel.start(version);
    await expect.poll(() => held.begun.length).toBe(1);
    // It has written 26 GB since it began.
    panel.images.freeBytes = 4 * GB;
    panel.images.cacheBytes = 26 * GB;
    expect(await panel.settled(build)).toMatchObject({
      status: "failed",
      problem: { code: "build_disk_full", message: expect.stringContaining("only 4.0 GB free") },
    });
    expect(panel.images.freeBytes).toBe(30 * GB);

    // The server builds what comes next.
    held.open();
    expect((await panel.settled(await panel.start({ kind: "tag", name: "v1.1.0" }))).status).toBe(
      "succeeded",
    );
  });

  it("does not blame the build for what something else wrote", async () => {
    const panel = await open();
    const held = holdBuilds(panel.images);
    const build = await panel.start(version);
    await expect.poll(() => held.begun.length).toBe(1);
    panel.images.freeBytes = 3 * GB;
    panel.images.cacheBytes = 1 * GB;
    expect((await heldBack(panel, build)).wait?.problem).toMatchObject({
      code: "server_disk_low",
      params: { free: "4.0 GB" },
    });
    held.open();
    panel.images.freeBytes = 60 * GB;
    await panel.minutesLater(1);
    expect((await panel.settled(build)).status).toBe("succeeded");
  });

  it("is made of the cache first, under a build that goes on", async () => {
    const panel = await open();
    const held = holdBuilds(panel.images);
    const build = await panel.start(version);
    await expect.poll(() => held.begun.length).toBe(1);
    panel.images.freeBytes = 7 * GB;
    panel.images.cacheBytes = 1 * GB;
    await expect.poll(() => panel.images.freeBytes).toBe(8 * GB);
    // Not at each look.
    const { cleanings } = panel.images;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(panel.images.cleanings).toBe(cleanings);
    held.open();
    held.release();
    expect((await panel.settled(build)).status).toBe("succeeded");
  });

  it("is what a build that filled the disk between two looks is told of", async () => {
    const panel = await open();
    builderOf(panel.deps).lookMs = 20;
    panel.images.onBuild = () => {
      panel.images.freeBytes = 0;
      panel.images.cacheBytes = 30 * GB;
      return { exitCode: 1, tail: ["ERROR: failed to solve: failed to copy: something went wrong"] };
    };
    expect(await panel.settled(await panel.start(version))).toMatchObject({
      status: "failed",
      problem: { code: "build_disk_full" },
    });
    expect(panel.images.freeBytes).toBe(30 * GB);
  });

  it("is not looked for on a disk builds don't write to", async () => {
    const panel = await open();
    const held = holdBuilds(panel.images);
    const build = await panel.start(version);
    await expect.poll(() => held.begun.length).toBe(1);
    panel.images.codeFreeBytes = 2 * GB;
    await new Promise((resolve) => setTimeout(resolve, 40));
    held.open();
    held.release();
    expect((await panel.settled(build)).status).toBe("succeeded");
  });

  it.skipIf(!hasBsdtar)("is watched by the node that builds, on its own disk", async () => {
    const { panel, far, there } = await openWithNode(closing);
    builderOf(far.context.deps).lookMs = 5;
    const held = holdBuilds(there);
    const build = await panel.start(version);
    await expect.poll(() => held.begun.length).toBe(1);
    there.freeBytes = 2 * GB;
    there.cacheBytes = 40 * GB;
    expect(await panel.settled(build)).toMatchObject({
      status: "failed",
      server: "far",
      problem: { code: "build_disk_full" },
    });
    expect(there.cleanings).toBeGreaterThan(0);
    expect(panel.images.cleanings).toBe(0);
  });
});

describe("what a builder may take", () => {
  it("leaves a server memory for what it runs", () => {
    const mb = (serverMb: number) => mostMemoryMb(serverMb * 1024 ** 2);
    expect(mb(24_000)).toBe(21_600);
    expect(mb(8_192)).toBe(7_168);
    expect(mb(512)).toBe(0);
  });

  it("is limited in processes too, which its driver has no option for", async () => {
    const panel = await open();
    await panel.settled(await panel.start(version));
    const [update] = (panel.deps.tools as FakeTools)
      .callsTo("docker")
      .filter(({ args }) => args[0] === "update");
    expect(update?.args).toEqual(["update", "--pids-limit=8192", BUILDER_CONTAINER]);
  });

  it("is read off the sums BuildKit prints", async () => {
    const table = ["ID\t\tRECLAIMABLE\tSIZE", "k1x\t\ttrue\t\t12.5MB", "Shared:\t\t1.1GB"];
    expect(reclaimableBytes([...table, "Reclaimable:\t12.34GB", "Total:\t\t13.5GB"])).toBe(12_340_000_000);
    expect(reclaimableBytes(["Reclaimable:\t0B", "Total:\t\t0B"])).toBe(0);
    expect(reclaimableBytes(["Reclaimable:\t820.4kB"])).toBe(820_400);
    expect(reclaimableBytes(table)).toBeNull();

    const panel = await open();
    expect(await builderOf(panel.deps).cacheBytes()).toBe(0);
    panel.images.cacheBytes = 7.5 * GB;
    expect(await builderOf(panel.deps).cacheBytes()).toBe(7.5 * GB);
    await builderOf(panel.deps).empty();
    expect(await builderOf(panel.deps).cacheBytes()).toBe(0);
  });
});

describe("the cleanup of a server", () => {
  const PAGE = "server/docker/cleanup/builder";
  it("counts what the image builder keeps, and gives it back when somebody asks", async () => {
    const panel = await open();
    // No builder yet, and nothing to show.
    expect((await panel.ask<CleanupPreview>(PAGE)).items).toEqual([]);
    await panel.settled(await panel.start({ kind: "branch", name: "main" }));
    panel.images.cacheBytes = 3 * GB;
    expect((await panel.ask<CleanupPreview>(PAGE)).items).toEqual([
      {
        id: imageBuilderCacheItem,
        type: "build-cache",
        label: "Image builder",
        sizeBytes: 3 * GB,
        freesBytes: 3 * GB,
      },
    ]);

    const items = [imageBuilderCacheItem];
    const started = await panel.ask<ActionEntry>(PAGE, { body: { confirm: "builder", items } });
    expect(await panel.finished(started)).toMatchObject({
      status: "succeeded",
      log: expect.stringContaining("3.0 GB"),
    });
    expect(panel.images).toMatchObject({ cacheBytes: 0, cleanings: 1 });
    expect((await panel.ask<CleanupPreview>(PAGE)).items).toEqual([]);
  });

  it("leaves it alone in what runs by itself every day", async () => {
    const panel = await open();
    await panel.settled(await panel.start({ kind: "branch", name: "main" }));
    panel.images.cacheBytes = 3 * GB;
    const { items } = await panel.ask<CleanupPreview>("server/docker/cleanup/system");
    expect(items.map(({ id }) => id)).not.toContain(imageBuilderCacheItem);
  });
});
