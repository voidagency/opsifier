import { defaultNotificationEvents, type ImageBuild, type NotificationEvents } from "@opsifier/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setupAdmin } from "../../testing/harness";
import { joinNode, startPanel, waitForNode } from "../../testing/nodes";
import { AlertBook } from "../alerts/book";
import { watch } from "../alerts/service";
import { insertChannel, listDeliveries } from "../notifications/repo";
import { requestBuild } from "./builds";
import { planBuild } from "./plan";
import { findImage } from "./repo";
import { simulatedCommit } from "./simulated";
import { IMAGE, ImagePanel, openWithImage, openWithNode, PROJECT, RULES } from "./testing";

// Each test starts a panel or two, which a busy machine takes its time over.
vi.setConfig({ testTimeout: 20_000 });

/** Who hears of images that can't be built, how often, and in how many messages. */

const closing: Array<() => Promise<void>> = [];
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

interface Told {
  name: string;
  title: string;
  body: string;
  channelId?: string;
}

/** Looks once a minute, as the panel does, and gathers what it would have said of images and of servers. */
class Watcher {
  readonly told: Told[] = [];
  private readonly book: AlertBook;

  constructor(private readonly panel: ImagePanel) {
    this.book = new AlertBook(panel.deps);
  }

  async look(minutes: number): Promise<Told[]> {
    const before = this.told.length;
    for (let minute = 0; minute < minutes; minute += 1) {
      this.panel.context.advance(60_000);
      await watch(this.panel.deps, this.book, ({ name, title, body }, to) => {
        if (name === "imageBuildFailed" || name === "serverUnreachable") {
          this.told.push({ name, title, body, ...to });
        }
      });
    }
    return this.told.slice(before);
  }
}

const refsOf = (panel: ImagePanel, image: string) => panel.call(`projects/${PROJECT}/images/${image}/refs`);

function addChannel(panel: ImagePanel, id: string, events: Partial<NotificationEvents> = {}): void {
  const now = new Date(panel.deps.now());
  insertChannel(panel.deps.db, {
    id,
    name: id,
    type: "webhook",
    config: { type: "webhook" },
    events: { ...defaultNotificationEvents, ...events },
    createdAt: now,
    updatedAt: now,
  } as Parameters<typeof insertChannel>[1]);
}

describe("a cause that several images share", () => {
  it("is told once with their number, and once when it is over", async () => {
    const panel = await open();
    panel.connectGithub();
    await panel.addImages("blog", "docs");
    const watcher = new Watcher(panel);
    panel.images.githubRefuses = true;
    // The images are read one after the other, and each finds the same thing.
    await refsOf(panel, IMAGE);
    expect(await watcher.look(2)).toEqual([]);
    await refsOf(panel, "blog");
    expect(await watcher.look(2)).toEqual([]);
    await refsOf(panel, "docs");
    expect(await watcher.look(60)).toEqual([
      {
        name: "imageBuildFailed",
        title: "GitHub refuses the panel's account: 3 images can't be built",
        body: expect.stringMatching(
          /Bad credentials[\s\S]*Waiting for it: shop\/app, shop\/blog, shop\/docs\. Their builds start by themselves/,
        ),
      },
    ]);

    panel.images.githubRefuses = false;
    await panel.minutesLater(1);
    expect(await watcher.look(60)).toEqual([
      {
        name: "imageBuildFailed",
        title: "Images from github.com can be built again",
        body: "This lasted 65 minutes.",
      },
    ]);
  });

  it("is told of no more once nothing depends on it", async () => {
    const panel = await open();
    panel.connectGithub();
    panel.images.githubRefuses = true;
    await refsOf(panel, IMAGE);
    const watcher = new Watcher(panel);
    expect(await watcher.look(10)).toHaveLength(1);
    await panel.ask(`projects/${PROJECT}/images/${IMAGE}`, { method: "DELETE", body: { confirm: IMAGE } });
    expect(await watcher.look(60)).toEqual([]);
  });

  it("that lasts a moment is told to nobody", async () => {
    const panel = await open();
    panel.images.unreachable.add("github.com");
    await refsOf(panel, IMAGE);
    const watcher = new Watcher(panel);
    expect(await watcher.look(2)).toEqual([]);
    panel.images.unreachable.clear();
    await panel.minutesLater(1);
    expect(await watcher.look(60)).toEqual([]);
  });
});

describe("a registry that takes no more requests", () => {
  const told = (watcher: Watcher, minutes: number) =>
    watcher.look(minutes).then((all) => all.map(({ title }) => title));

  it("is told of once with the server it turns away, for as long as no build goes by it", async () => {
    const panel = await open();
    panel.tools.checkoutFiles = { Dockerfile: "FROM node:22\n" };
    let limited = true;
    panel.images.onBuild = () =>
      limited
        ? {
            exitCode: 1,
            tail: [
              " > [internal] load metadata for docker.io/library/node:22:",
              "ERROR: failed to solve: node:22: failed to resolve source metadata for docker.io/library/node:22: 429 Too Many Requests",
            ],
          }
        : undefined;
    const watcher = new Watcher(panel);
    const build = await panel.start({ kind: "tag", name: "v1.0.0" });
    const heldAgain = () =>
      expect.poll(async () => (await panel.build(build.number)).wait?.reason).toBe("trouble");
    await heldAgain();
    const [first, ...others] = await told(watcher, 20);
    expect(first).toMatch(
      /^The registry docker\.io takes no more requests from .+ for now: 1 image can't be built$/,
    );
    expect(others).toEqual([]);
    // Its half-hour is over, and it is as before.
    for (let times = 0; times < 3; times += 1) {
      await panel.minutesLater(30);
      await heldAgain();
      expect(await told(watcher, 5)).toEqual([]);
    }
    limited = false;
    await panel.minutesLater(30);
    expect((await panel.settled(build)).status).toBe("succeeded");
    expect(await told(watcher, 60)).toEqual([
      expect.stringMatching(/^Builds on .+ go to the registry docker\.io again$/),
    ]);
  });

  it("is forgotten once nothing has gone there for an hour", async () => {
    const panel = await open();
    panel.images.onBuild = () => ({
      exitCode: 1,
      tail: [
        "ERROR: failed to solve: node:22: failed to resolve source metadata for docker.io/library/node:22: 429 Too Many Requests",
      ],
    });
    const watcher = new Watcher(panel);
    const build = await panel.start({ kind: "tag", name: "v1.0.0" });
    await expect.poll(async () => (await panel.build(build.number)).wait?.reason).toBe("trouble");
    expect(await told(watcher, 20)).toHaveLength(1);
    await panel.ask(`projects/${PROJECT}/images/${IMAGE}/builds/${build.number}/cancel`, { method: "POST" });
    await panel.minutesLater(20);
    expect(await told(watcher, 5)).toEqual([]);
    await panel.minutesLater(30);
    expect(await told(watcher, 60)).toEqual([expect.stringMatching(/ go to the registry docker\.io again$/)]);
  });
});

describe("a repository that can't be read for a reason of its own", () => {
  it("is told once after a while, with the images it was for", async () => {
    const panel = await open();
    panel.connectGithub();
    await panel.addImages("blog");
    const { items } = await panel.ask<{ items: Array<{ id: string }> }>("image-destinations");
    // Two images of the same code.
    await panel.addImage({
      name: "worker",
      source: { type: "github", repository: "acme/blog" },
      targets: [{ destination: items[0]?.id ?? "", repository: "acme/worker" }],
    });
    panel.images.closed.add("github.com/acme/blog");
    await refsOf(panel, "blog");
    await refsOf(panel, "worker");
    const watcher = new Watcher(panel);
    expect(await watcher.look(10)).toEqual([]);
    expect(await watcher.look(60)).toEqual([
      {
        name: "imageBuildFailed",
        title: "The repository acme/blog can't be read: 2 images can't be built",
        body: expect.stringContaining("What is pushed there is not built any more: shop/blog, shop/worker."),
      },
    ]);
    panel.images.closed.clear();
    await refsOf(panel, "blog");
    await refsOf(panel, "worker");
    expect((await watcher.look(60)).map(({ title }) => title)).toEqual([
      "The repository acme/blog can be read again",
    ]);
  });
});

describe("a server that builds and can't be reached", () => {
  it("is told of once, with what waits for it, whichever of the two a channel wants", async () => {
    const started = await startPanel();
    closing.push(() => started.context.close());
    const admin = await setupAdmin(started.context.app);
    const panel = new ImagePanel(started.context, admin);
    await panel.ask("projects", { body: { name: PROJECT } });
    const far = await joinNode(started, admin, "far");
    closing.push(() => far.close());
    await panel.addRegistry();
    await panel.letBuild("far");
    await panel.addImage();
    await panel.addImages("blog");
    addChannel(panel, "everything");
    addChannel(panel, "images-only", { serverUnreachable: false });

    const watcher = new Watcher(panel);
    await watcher.look(1);
    await far.stop();
    started.ssh.cut("203.0.113.7");
    await waitForNode(panel.context, admin, "far", "unreachable");
    const told = await watcher.look(20);
    expect(told).toEqual([
      {
        name: "serverUnreachable",
        title: "The server far can't be reached",
        body: expect.stringContaining("2 images can't be built meanwhile: shop/app, shop/blog."),
      },
      {
        name: "imageBuildFailed",
        title: "far can't be reached: 2 images can't be built",
        body: expect.stringContaining("Waiting for it: shop/app, shop/blog."),
        channelId: "images-only",
      },
    ]);
  });
});

describe("a server that is removed while images are built there and nowhere else", () => {
  it("is told of once something waits for another one, and not once it is chosen", async () => {
    const { panel } = await openWithNode(closing);
    const [registry] = (await panel.ask<{ items: Array<{ id: string }> }>("image-destinations")).items;
    const blog = {
      source: { type: "github" as const, repository: "acme/blog" },
      targets: [{ destination: registry?.id ?? "", repository: "acme/blog" }],
      rules: [...RULES],
    };
    await panel.addImage({ name: "blog", server: "far", ...blog });
    await panel.ask("projects/shop/images/blog/look", { method: "POST" });
    await panel.letBuild("main");
    const watcher = new Watcher(panel);

    await panel.ask("nodes/far", { method: "DELETE", body: { confirm: "far" } });
    expect(await watcher.look(20)).toEqual([]);

    panel.push("tag", "v9.0.0", { repository: "github.com/acme/blog" });
    await panel.ask("projects/shop/images/blog/look", { method: "POST" });
    expect(await watcher.look(20)).toEqual([
      {
        name: "imageBuildFailed",
        title: "far is no longer one of the panel's servers: 1 image can't be built",
        body: "Waiting for another server: shop/blog. Choose one in the settings of each.",
      },
    ]);

    await panel.ask("projects/shop/images/blog", { method: "PUT", body: { ...blog, server: "main" } });
    expect(await watcher.look(20)).toEqual([]);
  });
});

describe("builds that fail alike for a reason nobody foresaw", () => {
  it("are told one by one, then all together, once in an hour", async () => {
    const panel = await open();
    const names = ["blog", "docs", "news", "wiki"];
    await panel.addImages(...names);
    addChannel(panel, "ops");
    panel.images.onBuild = () => ({ exitCode: 1, tail: ["ERROR: something every one of them runs into"] });
    const fail = async (name: string) => {
      const image = findImage(panel.deps.db, PROJECT, name);
      const ref = { kind: "tag", name: "v1.1.0" } as const;
      const commit = simulatedCommit(`${name} v1.1.0`);
      const plan = image === undefined ? null : planBuild(panel.deps, image, { ref, commit, chosen: null });
      if (image === undefined || plan === null) {
        throw new Error("Nothing to build");
      }
      const { number } = requestBuild(panel.deps, image, {
        ref,
        commit,
        plan,
        chosen: false,
        trigger: "watch",
      });
      return panel.settled({ number, imageName: name } as ImageBuild);
    };
    // The middle of an hour, so that they all fall within one.
    panel.context.advance(90 * 60_000 - (panel.deps.now() % (60 * 60_000)));
    for (const name of [IMAGE, ...names]) {
      expect((await fail(name)).status).toBe("failed");
    }
    expect(listDeliveries(panel.deps.db).map(({ title }) => title)).toEqual([
      "Several images could not be built",
      `Image ${PROJECT}/blog could not be built from v1.1.0`,
      `Image ${PROJECT}/${IMAGE} could not be built from v1.1.0`,
    ]);
  });
});
