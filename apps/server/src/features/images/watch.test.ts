import {
  type CreateImageRequest,
  defaultNotificationEvents,
  type ImageBuild,
  type ImageBuildPage,
  type ImageLook,
  type ImageSettings,
  type ImageTagList,
  MAX_NEW_AT_ONCE,
} from "@opsifier/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FakeTools, ToolRequest } from "../../core/tools";
import { until } from "../../testing/nodes";
import { insertChannel, listDeliveries } from "../notifications/repo";
import { queueOf } from "./queue";
import { simulatedCommit } from "./simulated";
import {
  type Closing,
  holdBuilds,
  IMAGE,
  type ImagePanel,
  openWithImage,
  PROJECT,
  RULES,
  refusalOf,
} from "./testing";
import { watchOf } from "./watch";

// Each test starts a panel or two, which a busy machine takes its time over.
vi.setConfig({ testTimeout: 20_000 });

/** What the panel builds by itself of what is pushed, and what it leaves alone. */

const SHOP = "github.com/acme/shop";
const UPDATES = { on: "branch" as const, pattern: "updates/{short}-{rest}", tags: ["updates-{short}"] };

const closing: Closing = [];
const keep = async (opening: Promise<ImagePanel>) => {
  const panel = await opening;
  closing.push(() => panel.context.close());
  return panel;
};
const open = (...args: Parameters<typeof openWithImage>) => keep(openWithImage(...args));

afterEach(async () => {
  for (const close of closing.splice(0).reverse()) {
    await close();
  }
});

const pathOf = (image: string) => `projects/${PROJECT}/images/${image}`;

/** The builds of an image, the first asked for first, once none is left to do. */
async function builds(panel: ImagePanel, image = IMAGE): Promise<ImageBuild[]> {
  const { items } = await until(
    () => panel.ask<ImageBuildPage>(`${pathOf(image)}/builds?limit=100`),
    (page) => page.items.every(({ finishedAt }) => finishedAt !== null),
  );
  return items.reverse();
}
/** Those builds in short, such as `v1.2.0 succeeded`. */
const inShort = async (panel: ImagePanel, image = IMAGE) =>
  (await builds(panel, image)).map(({ ref, status }) => `${ref.name} ${status}`);

const tagsOf = async (panel: ImagePanel, image = IMAGE) =>
  Object.fromEntries(
    (await panel.ask<ImageTagList>(`${pathOf(image)}/tags`)).items.map((tag) => [tag.name, tag]),
  );

const readings = (panel: ImagePanel): string[] =>
  (panel.deps.tools as FakeTools)
    .callsTo("git")
    .filter(({ args }) => args.includes("ls-remote"))
    .map(({ args }) => args[args.indexOf("--") + 1] ?? "");

/** Changes some settings of an image and keeps the others. */
async function change(panel: ImagePanel, changes: Partial<CreateImageRequest>, image = IMAGE): Promise<void> {
  const { source, targets, rules, watch } = await panel.ask<ImageSettings>(`${pathOf(image)}/settings`);
  await panel.ask(pathOf(image), {
    method: "PUT",
    body: {
      source,
      targets: targets.map(({ destination, repository }) => ({ destination: destination.id, repository })),
      rules: rules.map(({ arguments: _, ...rule }) => rule),
      watch,
      ...changes,
    },
  });
}

/** What somebody who follows failures was sent. */
function listen(panel: ImagePanel): () => string[] {
  const now = new Date(panel.deps.now());
  insertChannel(panel.deps.db, {
    id: "team",
    name: "team",
    type: "webhook",
    config: { type: "webhook" },
    events: defaultNotificationEvents,
    createdAt: now,
    updatedAt: now,
  } as Parameters<typeof insertChannel>[1]);
  return () => listDeliveries(panel.deps.db).map(({ title }) => title);
}

describe("what is new in a repository", () => {
  it("is built under the names of the rules, once, and nothing is of what was there before", async () => {
    const panel = await open();
    await panel.looksLater();
    expect(await builds(panel)).toEqual([]);
    const [entry] = (await panel.list()).items;
    expect(entry).toMatchObject({ followed: true, repositoryProblem: null, watchedAt: expect.any(String) });

    const tag = panel.push("tag", "v1.2.0");
    const main = panel.push("branch", "main");
    panel.push("branch", "a-branch-no-rule-takes");
    await panel.looksLater(5);
    expect(await builds(panel)).toMatchObject([
      { ref: { kind: "tag", name: "v1.2.0" }, commit: tag, trigger: "watch", origin: "system" },
      { ref: { kind: "branch", name: "main" }, commit: main, trigger: "watch", actorEmail: null },
    ]);
    expect(Object.keys(await tagsOf(panel)).sort()).toEqual([
      "1.2.0",
      "latest",
      "main",
      `main-${main.slice(0, 12)}`,
    ]);

    await panel.looksLater(5);
    expect(await inShort(panel)).toEqual(["v1.2.0 succeeded", "main succeeded"]);
  });

  it("is not what a rule added later to a followed image would have taken", async () => {
    const panel = await open();
    for (let number = 1; number <= MAX_NEW_AT_ONCE + 10; number += 1) {
      panel.push("branch", `updates/${number}-a-library`);
    }
    await panel.looksLater();

    await change(panel, { rules: [...RULES, UPDATES] });
    await panel.looksLater(5);
    await panel.looksLater(5);
    expect(await builds(panel)).toEqual([]);

    panel.push("branch", "updates/41-another-library");
    panel.push("branch", "updates/7-a-library");
    await panel.looksLater(5);
    const built = await builds(panel);
    expect(built.map(({ names }) => names.map(({ name }) => name).join()).sort()).toEqual([
      "updates-41",
      "updates-7",
    ]);
  });

  it("is not what was pushed while the image did not follow, nor what another repository had", async () => {
    const panel = await open();
    await panel.looksLater();
    await change(panel, { watch: false });
    panel.push("tag", "v1.2.0");
    await panel.looksLater(5);
    expect((await panel.list()).items[0]).toMatchObject({ watch: false, followed: false });
    expect(await refusalOf(panel.call(`${pathOf(IMAGE)}/look`, { method: "POST" }))).toEqual({
      status: 409,
      code: "image_not_followed",
    });

    await change(panel, { watch: true });
    await panel.looksLater();
    expect(await builds(panel)).toEqual([]);

    await change(panel, { source: { type: "github", repository: "acme/store" } });
    await panel.looksLater();
    expect(await builds(panel)).toEqual([]);
    panel.push("tag", "v9.0.0", { repository: "github.com/acme/store" });
    await panel.looksLater(5);
    expect(await inShort(panel)).toEqual(["v9.0.0 succeeded"]);
  });

  it("is not a branch that goes and comes back, as when a copy of the repository is made again", async () => {
    const panel = await open();
    await panel.looksLater();
    const before = panel.images.refsOf(`https://${SHOP}.git`);
    panel.images.repositories.set(SHOP, []);
    await panel.looksLater(5);
    panel.images.repositories.set(SHOP, before);
    await panel.looksLater(5);
    expect(await builds(panel)).toEqual([]);
  });

  it("is not what somebody has just built by hand", async () => {
    const panel = await open();
    await panel.looksLater();
    panel.push("branch", "main");
    panel.push("tag", "v1.2.0");
    await panel.built({ kind: "branch", name: "main" });
    await panel.built({ kind: "tag", name: "v1.2.0" });
    await panel.looksLater(5);
    expect((await builds(panel)).map(({ trigger }) => trigger)).toEqual(["manual", "manual"]);

    // Under names of their own, they are no substitute for what the rules make of it.
    panel.push("branch", "main");
    await panel.built({ kind: "branch", name: "main" }, { names: ["trial"] });
    await panel.looksLater(5);
    expect((await builds(panel)).map(({ trigger }) => trigger)).toEqual([
      "manual",
      "manual",
      "manual",
      "watch",
    ]);
  });
});

describe("several pushes", () => {
  it("leave `latest` on the highest version, whatever the order they are found in", async () => {
    const panel = await open();
    await panel.looksLater();
    for (const tag of ["v1.10.0", "v2.0.0", "v1.9.0"]) {
      panel.push("tag", tag);
    }
    await panel.looksLater(5);
    expect(await inShort(panel)).toEqual(["v1.9.0 succeeded", "v1.10.0 succeeded", "v2.0.0 succeeded"]);
    const tags = await tagsOf(panel);
    expect(tags.latest?.digest).toBe(tags["2.0.0"]?.digest);
  });

  it("of a branch build the last one only, while the others wait their turn", async () => {
    const panel = await open();
    await panel.looksLater();
    const gate = holdBuilds(panel.images);
    panel.push("branch", "main");
    await panel.looksLater(5);
    await until(
      () => gate.begun.length,
      (begun) => begun === 1,
    );
    panel.push("branch", "main");
    await panel.looksLater(5);
    const last = panel.push("branch", "main");
    await panel.looksLater(5);
    gate.open();
    const [first, second, third] = await builds(panel);
    expect(first).toMatchObject({ status: "succeeded" });
    expect(second).toMatchObject({ status: "cancelled", problem: { code: "superseded" } });
    expect(third).toMatchObject({ status: "succeeded", commit: last });
    expect((await tagsOf(panel)).main?.build).toBe(3);
  });

  it("are not built when there are more than any team makes, which is told once", async () => {
    const panel = await open();
    const told = listen(panel);
    await panel.looksLater();
    for (let number = 0; number <= MAX_NEW_AT_ONCE; number += 1) {
      panel.push("tag", `v3.${number}`);
    }
    const look = await panel.ask<ImageLook>(`${pathOf(IMAGE)}/look`, { method: "POST" });
    expect(look).toEqual({ builds: 0, tooMany: MAX_NEW_AT_ONCE + 1, moved: [] });
    await panel.looksLater(5);
    expect(await builds(panel)).toEqual([]);
    expect(told()).toEqual([
      `Not built: ${MAX_NEW_AT_ONCE + 1} branches and tags are new at once in acme/shop`,
    ]);
    // Any of them can still be, by hand.
    expect((await panel.built({ kind: "tag", name: "v3.4" })).status).toBe("succeeded");
  });
});

describe("a Git tag that is moved", () => {
  it("leaves its image as it was, which is told once and shown", async () => {
    const panel = await open();
    const told = listen(panel);
    // Another image of the same repository has the same news, and makes no other message.
    const [target] = (await panel.ask<{ items: Array<{ id: string }> }>("image-destinations")).items;
    await panel.addImage({
      name: "web",
      targets: [{ destination: target?.id ?? "", repository: "acme/web" }],
    });
    await panel.looksLater();
    const first = panel.push("tag", "v1.2.0");
    await panel.looksLater(5);
    await builds(panel);

    const second = panel.push("tag", "v1.2.0");
    await panel.looksLater(5);
    await panel.looksLater(5);
    expect(await inShort(panel)).toEqual(["v1.2.0 succeeded"]);
    const tags = await tagsOf(panel);
    expect([tags["1.2.0"]?.movedTo, tags.latest?.movedTo]).toEqual([second, null]);
    expect(told()).toEqual(["Not built again: v1.2.0 was moved in acme/shop"]);

    panel.push("tag", "v1.2.0", { commit: first });
    await panel.looksLater(5);
    expect((await tagsOf(panel))["1.2.0"]?.movedTo).toBeNull();
    expect(await inShort(panel)).toEqual(["v1.2.0 succeeded"]);
  });

  it("is built when nothing came of it the first time", async () => {
    const panel = await open();
    await panel.looksLater();
    panel.images.onBuild = () => ({
      exitCode: 1,
      tail: ["ERROR: failed to solve: process did not complete"],
    });
    panel.push("tag", "v1.2.0");
    await panel.looksLater(5);
    expect(await inShort(panel)).toEqual(["v1.2.0 failed"]);

    panel.images.onBuild = undefined;
    const fixed = panel.push("tag", "v1.2.0");
    await panel.looksLater(5);
    expect(await inShort(panel)).toEqual(["v1.2.0 failed", "v1.2.0 succeeded"]);
    expect((await builds(panel)).at(-1)?.commit).toBe(fixed);
  });
});

describe("the readings", () => {
  it("are shared by the images of a repository, and each builds its own", async () => {
    const panel = await open();
    const [target] = (await panel.ask<{ items: Array<{ id: string }> }>("image-destinations")).items;
    const like = (name: string): Partial<CreateImageRequest> => ({
      name,
      targets: [{ destination: target?.id ?? "", repository: `acme/${name}` }],
    });
    await panel.addImage(like("web"));
    // The same repository, however it is written.
    await panel.addImage({ ...like("proxy"), source: { type: "github", repository: "Acme/Shop" } });
    await panel.addImages("other");

    await panel.looksLater();
    expect(readings(panel).length).toBe(2);
    panel.push("tag", "v1.2.0");
    await panel.looksLater(5);
    // One of the two at each look, so that they don't all come at once.
    await panel.looksLater();
    expect(readings(panel).length).toBe(4);
    for (const image of [IMAGE, "web", "proxy"]) {
      expect(await inShort(panel, image)).toEqual(["v1.2.0 succeeded"]);
    }
    expect(await builds(panel, "other")).toEqual([]);
  });

  it("are spread over the five minutes between two looks at a repository", async () => {
    const panel = await open();
    const names = Array.from({ length: 44 }, (_, index) => `site-${index}`);
    await panel.addImages(...names);
    await panel.looksLater();
    expect(readings(panel).length).toBe(45);

    panel.context.advance(5 * 60_000 - 15_000);
    const perTick: number[] = [];
    for (let tick = 0; tick < 20; tick += 1) {
      panel.context.advance(15_000);
      const before = readings(panel).length;
      await panel.looksLater();
      perTick.push(readings(panel).length - before);
    }
    expect(Math.max(...perTick)).toBe(3);
    // Every one of them once in the round, and none twice.
    expect(new Set(readings(panel).slice(45)).size).toBe(45);
    expect(readings(panel).length).toBe(90);
  });

  it("are three at the same time at most, and one for each repository", async () => {
    const panel = await open();
    await panel.addImages("one", "two", "three", "four", "five");
    let now = 0;
    let most = 0;
    const slow = async ({ command, args }: ToolRequest) => {
      if (command === "git" && args.includes("ls-remote")) {
        now += 1;
        most = Math.max(most, now);
        // Held until the others that may run with it have begun, however busy the machine is.
        await vi.waitUntil(() => most >= 3, { timeout: 5000, interval: 5 }).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 20));
        now -= 1;
      }
      return undefined;
    };
    (panel.deps.tools as FakeTools).standIns.unshift(slow);
    await Promise.all([panel.looksLater(), panel.looksLater(), panel.looksLater()]);
    expect(most).toBe(3);
    expect(readings(panel).length).toBe(6);
  });

  it("begin again for whoever asks while one is under way, since it may have missed the push", async () => {
    const panel = await open();
    await panel.looksLater();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let begun = 0;
    // Git has its answer before the push, and gives it after.
    (panel.deps.tools as FakeTools).standIns.unshift(async ({ command, args, onLine }: ToolRequest) => {
      if (command !== "git" || !args.includes("ls-remote") || begun > 0) {
        return undefined;
      }
      begun += 1;
      const lines = panel.images
        .refsOf(`https://${SHOP}.git`)
        .map(({ kind, name, commit }) => `${commit}\trefs/${kind === "branch" ? "heads" : "tags"}/${name}`);
      await held;
      for (const line of lines) {
        onLine?.(line);
      }
      return { exitCode: 0, tail: [] };
    });
    const first = panel.looksLater(5);
    await until(
      () => begun,
      (count) => count === 1,
    );
    const pushed = panel.push("branch", "main");
    const asked = panel.ask<ImageLook>(`${pathOf(IMAGE)}/look`, { method: "POST" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    expect(await asked).toEqual({ builds: 1, tooMany: null, moved: [] });
    await first;
    expect(await builds(panel)).toMatchObject([{ commit: pushed, trigger: "watch", origin: "session" }]);
  });

  it("stop for a host that is closed, and take up where they were once it opens", async () => {
    const panel = await open();
    panel.connectGithub();
    await panel.addImages("blog", "docs");
    await panel.looksLater();
    panel.images.githubRefuses = true;
    await panel.looksLater(5);
    // One of the three is due at each look.
    await panel.looksLater(1);
    await panel.looksLater(1);
    expect((await panel.list()).troubles).toMatchObject([{ kind: "host", name: "github.com", images: 3 }]);

    panel.push("tag", "v1.2.0");
    const before = readings(panel).length;
    await panel.looksLater(30);
    expect(readings(panel).length).toBe(before);

    panel.images.githubRefuses = false;
    await queueOf(panel.deps).lookAgain();
    expect((await panel.list()).troubles).toEqual([]);
    for (let look = 0; look < 3; look += 1) {
      await panel.looksLater();
    }
    expect(await inShort(panel)).toEqual(["v1.2.0 succeeded"]);
  });

  it("say why a repository can't be read, to whoever asks and on its image", async () => {
    const panel = await open();
    panel.images.closed.add(SHOP);
    panel.connectGithub();
    expect(await refusalOf(panel.call(`${pathOf(IMAGE)}/look`, { method: "POST" }))).toEqual({
      status: 409,
      code: "repository_access",
    });
    expect((await panel.list()).items[0]).toMatchObject({
      repositoryProblem: { code: "repository_access" },
      watchedAt: expect.any(String),
    });
    panel.images.closed.clear();
    expect(await panel.ask(`${pathOf(IMAGE)}/look`, { method: "POST" })).toEqual({
      builds: 0,
      tooMany: null,
      moved: [],
    });
    expect((await panel.list()).items[0]?.repositoryProblem).toBeNull();
  });

  it("go on after a restart, which forgets nothing of what was known", async () => {
    const panel = await open();
    await panel.looksLater();
    panel.push("branch", "main", { commit: simulatedCommit("while it was away") });
    const next = await panel.restarted();
    await watchOf(next.deps).tick();
    next.context.advance(5 * 60_000);
    await watchOf(next.deps).tick();
    expect(await inShort(next)).toEqual(["main succeeded"]);
  });
});
