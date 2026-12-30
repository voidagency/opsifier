import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type ActionEntry,
  defaultNotificationEvents,
  type ImageBuild,
  type ImageList,
  type ImageSettings,
  type RepositoryRef,
} from "@opsifier/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FakeTools } from "../../core/tools";
import { apiErrorOf } from "../../testing/harness";
import { type TestEngine, until, waitForNode } from "../../testing/nodes";
import { nodesOf } from "../nodes/manager";
import { insertChannel, listDeliveries } from "../notifications/repo";
import { BUILDER_CONTAINER, builderOf } from "./builder";
import { requestBuild } from "./builds";
import { planBuild } from "./plan";
import { findImage, listOpenBuilds, updateBuild } from "./repo";
import { GB, simulatedCommit, simulatedImagesOf } from "./simulated";
import {
  type Closing,
  hasBsdtar,
  holdBuilds,
  IMAGE,
  ImagePanel,
  openWithImage,
  openWithNode,
  PROJECT,
  REGISTRY,
  RULES,
} from "./testing";

// Each test starts a panel or two, which a busy machine takes its time over.
vi.setConfig({ testTimeout: 20_000 });

const REPOSITORY = "github.com/acme/shop";
const at = (name: string) => simulatedCommit(`${REPOSITORY} ${name}`);
const BASE = `projects/${PROJECT}/images/${IMAGE}`;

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
const statuses = async (panel: ImagePanel) => {
  const { items } = await panel.ask<{ items: ImageBuild[] }>(`${BASE}/builds`);
  return Object.fromEntries(items.map(({ number, status }) => [number, status]));
};
const refused = async (panel: ImagePanel, path: string) => {
  const { status, body } = await panel.call<{ error: { code: string } }>(path, { method: "POST" });
  return [status, body.error?.code];
};

/** What the panel tells of from now on. */
const hear = (panel: ImagePanel) => {
  const now = new Date(panel.deps.now());
  insertChannel(panel.deps.db, {
    id: "ops",
    name: "ops",
    type: "webhook",
    config: { type: "webhook" },
    events: defaultNotificationEvents,
    createdAt: now,
    updatedAt: now,
  } as Parameters<typeof insertChannel>[1]);
  return () => listDeliveries(panel.deps.db).map(({ eventId, title }) => [eventId, title]);
};

describe("the queue", () => {
  it("builds in the order it was asked, as many at once as the server may", async () => {
    const panel = await open();
    const gate = holdBuilds(panel.images);
    for (const name of ["v1.0.0", "v1.1.0", "v1.1.1"]) {
      await panel.start(tag(name));
    }
    await until(
      () => gate.begun,
      (begun) => begun.length > 0,
    );
    expect(await statuses(panel)).toEqual({ 1: "running", 2: "waiting", 3: "waiting" });

    const { queue, items } = await panel.ask<ImageList>("images");
    expect(queue.map(({ number, status, wait }) => [number, status, wait])).toEqual([
      [1, "running", null],
      [2, "waiting", { reason: "turn", problem: null, ahead: 0 }],
      [3, "waiting", { reason: "turn", problem: null, ahead: 1 }],
    ]);
    expect(items[0]).toMatchObject({ waiting: 2, lastBuild: { number: 1, status: "running" } });
    expect((await panel.builders())[0]).toMatchObject({ running: 1, waiting: 2 });

    gate.open();
    await until(
      () => statuses(panel),
      (now) => Object.values(now).every((status) => status === "succeeded"),
    );
    expect(gate.begun).toEqual([at("v1.0.0"), at("v1.1.0"), at("v1.1.1")]);
  });

  it("builds two at once on a server that may", async () => {
    const panel = await open({}, { atOnce: 2 });
    const gate = holdBuilds(panel.images);
    for (const name of ["v1.0.0", "v1.1.0", "v1.1.1"]) {
      await panel.start(tag(name));
    }
    await until(
      () => gate.begun,
      (begun) => begun.length === 2,
    );
    expect(await statuses(panel)).toEqual({ 1: "running", 2: "running", 3: "waiting" });
    gate.open();
    await until(
      () => statuses(panel),
      (now) => now[3] === "succeeded",
    );
  });

  it("builds the code of two Git tags once, however many it may build at a time", async () => {
    const panel = await open({}, { atOnce: 3 });
    const same: RepositoryRef[] = [
      { kind: "branch", name: "main", commit: at("same") },
      { kind: "tag", name: "v3.0.0", commit: at("same") },
      { kind: "tag", name: "v3.0.1", commit: at("same") },
    ];
    panel.images.repositories.set(REPOSITORY, same);
    const gate = holdBuilds(panel.images);
    const branch = await panel.start({ kind: "branch", name: "main" });
    const first = await panel.start(tag("v3.0.0"));
    const second = await panel.start(tag("v3.0.1"));
    // The branch's is another image, and is built beside it.
    await until(
      () => gate.begun,
      (begun) => begun.length === 2,
    );
    expect(await statuses(panel)).toEqual({ 1: "running", 2: "running", 3: "waiting" });
    gate.open();
    expect(await panel.settled(branch)).toMatchObject({ status: "succeeded", reusedBuild: null });
    expect(await panel.settled(first)).toMatchObject({ status: "succeeded", reusedBuild: null });
    expect(await panel.settled(second)).toMatchObject({ status: "succeeded", reusedBuild: 2 });
    expect(gate.begun).toHaveLength(2);
  });

  it("asked for twice before its turn, builds once", async () => {
    const panel = await open();
    const gate = holdBuilds(panel.images);
    await panel.start(tag("v1.0.0"));
    const one = await panel.start(tag("v1.1.0"));
    const other = await panel.start(tag("v1.1.0"));
    expect(other.number).toBe(one.number);
    // Under another name, it is something else.
    const named = await panel.start(tag("v1.1.0"), { names: ["candidate"] });
    expect(named.number).toBe(one.number + 1);
    gate.open();
    await panel.settled(named);
  });

  it("cancels what waits on the spot, and what runs once it has stopped", async () => {
    const panel = await open();
    const gate = holdBuilds(panel.images);
    const running = await panel.start(tag("v1.0.0"));
    const waiting = await panel.start(tag("v1.1.0"));
    await until(
      () => gate.begun,
      (begun) => begun.length === 1,
    );
    const cancel = (number: number) =>
      panel.ask<ImageBuild>(`${BASE}/builds/${number}/cancel`, { method: "POST" });

    expect(await cancel(waiting.number)).toMatchObject({
      status: "cancelled",
      actionId: null,
      problem: null,
    });
    await cancel(running.number);
    const stopped = await panel.settled(running);
    expect(stopped).toMatchObject({ status: "cancelled", digest: null });
    const action = await panel.finished({ id: stopped.actionId ?? "" });
    expect(action.status).toBe("cancelled");
    expect(await refused(panel, `${BASE}/builds/${running.number}/cancel`)).toEqual([409, "build_finished"]);
    expect(panel.registry().tags("acme/shop")).toEqual({});

    // The next one has its turn, and nothing is left of the first on the disk.
    gate.open();
    expect((await panel.built(tag("v1.1.1"))).status).toBe("succeeded");
  });

  it("follows the settings of now for what still waits", async () => {
    const panel = await open();
    const gate = holdBuilds(panel.images);
    await panel.start(tag("v1.0.0"));
    const branch = await panel.start({ kind: "branch", name: "main" });
    const version = await panel.start(tag("v1.1.0"));
    const { targets } = await panel.ask<{ targets: Array<{ destination: { id: string } }> }>(
      `${BASE}/settings`,
    );
    const save = (body: object) =>
      panel.ask(BASE, {
        method: "PUT",
        body: {
          source: { type: "github", repository: "acme/shop" },
          targets: [{ destination: targets[0]?.destination.id, repository: "acme/shop" }],
          ...body,
        },
      });

    await save({ rules: [{ on: "tag", pattern: "v{version}", tags: ["r{version}"], stage: "slim" }] });
    expect(await panel.build(branch.number)).toMatchObject({
      status: "cancelled",
      problem: { code: "rules_changed" },
    });
    expect(await panel.build(version.number)).toMatchObject({
      status: "waiting",
      names: [{ name: "r1.1.0", moves: false }],
      recipe: { stage: "slim" },
    });

    await save({ source: { type: "github", repository: "acme/other" }, rules: RULES });
    expect(await panel.build(version.number)).toMatchObject({
      status: "cancelled",
      problem: { code: "source_changed" },
    });
    gate.open();
  });

  it("goes on after a restart, and starts what was cut short once more", async () => {
    const panel = await open();
    const gate = holdBuilds(panel.images);
    const first = await panel.start(tag("v1.0.0"));
    const second = await panel.start(tag("v1.1.0"));
    await until(
      () => gate.begun,
      (begun) => begun.length === 1,
    );

    const next = await panel.restarted();
    expect((await next.settled(first)).status).toBe("succeeded");
    expect((await next.settled(second)).status).toBe("succeeded");
    expect(next.registry().tags("acme/shop")).toMatchObject({ "1.0.0": expect.any(String) });
  });

  it("does not start for ever what stops the panel each time", async () => {
    let panel = await open();
    const cut = async () => {
      const gate = holdBuilds(panel.images);
      return gate;
    };
    let gate = await cut();
    const build = await panel.start(tag("v1.0.0"));
    await until(
      () => gate.begun,
      (begun) => begun.length === 1,
    );
    // The panel that comes back holds it too, and stops again.
    const { registries, repositories } = panel.images;
    const runtime = await panel.context.restart();
    const next = new ImagePanel(panel.context, panel.admin, runtime.app, runtime.deps);
    next.images.registries = registries;
    for (const [key, refs] of repositories) {
      next.images.repositories.set(key, refs);
    }
    gate = holdBuilds(next.images);
    panel = next;
    await until(
      () => gate.begun,
      (begun) => begun.length === 1,
    );
    const last = await panel.restarted();
    expect(await last.settled(build)).toMatchObject({
      status: "failed",
      problem: { code: "interrupted" },
    });
  });

  it("counts a stop of the panel that came before the build began", async () => {
    const panel = await open();
    const fetching = (of: ImagePanel) => {
      let begun = false;
      of.tools.handler = ({ command, args, signal }) => {
        if (command !== "git" || !args.includes("fetch")) {
          return undefined;
        }
        begun = true;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      };
      return expect.poll(() => begun).toBe(true);
    };
    const build = await panel.start(tag("v1.0.0"));
    await fetching(panel);
    const next = await panel.restarted();
    await fetching(next);
    expect(await next.build(build.number)).toMatchObject({ status: "running", returns: 1 });

    updateBuild(next.deps.db, listOpenBuilds(next.deps.db)[0]?.build.id ?? "", { returns: 12 });
    const last = await next.restarted();
    expect(await last.settled(build)).toMatchObject({ status: "failed", problem: { code: "interrupted" } });
  });

  it("tells of a failure that nobody is there to see, and of no other", async () => {
    const panel = await open();
    panel.images.onBuild = () => ({ exitCode: 1, tail: ["ERROR: failed to solve: something"] });
    const told = hear(panel);
    await panel.built(tag("v1.0.0"));
    expect(told()).toEqual([]);

    const image = findImage(panel.deps.db, PROJECT, IMAGE);
    if (image === undefined) {
      throw new Error("No image");
    }
    const plan = planBuild(panel.deps, image, {
      ref: tag("v1.1.0"),
      commit: at("v1.1.0"),
      chosen: null,
    });
    if (plan === null) {
      throw new Error("No plan");
    }
    const row = requestBuild(panel.deps, image, {
      ref: tag("v1.1.0"),
      commit: at("v1.1.0"),
      plan,
      chosen: false,
      trigger: "watch",
    });
    await panel.settled({ number: row.number, imageName: IMAGE });
    expect(told()).toEqual([
      [`image-build:${row.id}`, `Image ${PROJECT}/${IMAGE} could not be built from v1.1.0`],
    ]);
  });
});

describe("going back in line", () => {
  const is = (args: readonly string[], repository: string) => args.some((arg) => arg.includes(repository));
  const NO_MORE = {
    exitCode: 1,
    tail: [
      "ERROR: failed to solve: node:22: failed to resolve source metadata for docker.io/library/node:22: 429 Too Many Requests: toomanyrequests: You have reached your pull rate limit",
    ],
  };
  const begun = (panel: ImagePanel) => {
    const order: string[] = [];
    const answer = panel.images.onBuild;
    panel.images.onBuild = (request) => {
      order.push(["shop", "blog", "docs"].find((name) => is(request.args, `acme/${name}`)) ?? "");
      return answer?.(request);
    };
    return order;
  };
  const back = (panel: ImagePanel, { number, imageName }: ImageBuild) =>
    until(
      () => panel.build(number, imageName),
      ({ wait }) => wait?.reason === "trouble",
    );

  it("is not for an image whose own tests speak of a limit", async () => {
    const panel = await open();
    await panel.addImages("blog", "docs");
    const printed = "ok  answers 429 Too Many Requests after 60 calls (12 ms)";
    const ended = 'process "/bin/sh -c npm test" did not complete successfully: exit code: 1';
    panel.images.onBuild = ({ args }) =>
      is(args, "acme/shop")
        ? {
            exitCode: 1,
            tail: [
              `#12 1.204  ${printed}`,
              `#12 ERROR: ${ended}`,
              "------",
              " > [build 5/6] RUN npm test:",
              `1.204  ${printed}`,
              "------",
              `ERROR: failed to solve: ${ended}`,
            ],
          }
        : undefined;
    const builds = [
      await panel.start(tag("v1.0.0")),
      await panel.start(tag("v1.0.0"), {}, "blog"),
      await panel.start(tag("v1.0.0"), {}, "docs"),
    ];
    const ends = await Promise.all(builds.map((build) => panel.settled(build)));
    expect(ends.map(({ status, problem }) => [status, problem?.code])).toEqual([
      ["failed", "build_failed"],
      ["succeeded", undefined],
      ["succeeded", undefined],
    ]);
    expect((await panel.list()).troubles).toEqual([]);
  });

  it("is behind the others", async () => {
    const panel = await open();
    panel.tools.checkoutFiles = { Dockerfile: "FROM node:22\n" };
    await panel.addImages("blog", "docs");
    let limited = true;
    panel.images.onBuild = () => (limited ? NO_MORE : undefined);
    const order = begun(panel);
    const first = await panel.start(tag("v1.0.0"));
    await back(panel, first);
    panel.context.advance(1000);
    // Nobody knows yet what these two are built on: each finds out by itself.
    const blog = await panel.start(tag("v1.0.0"), {}, "blog");
    await back(panel, blog);
    const docs = await panel.start(tag("v1.0.0"), {}, "docs");
    await back(panel, docs);
    limited = false;
    await panel.minutesLater(30);
    await Promise.all([first, blog, docs].map((build) => panel.settled(build)));
    expect(order).toEqual(["shop", "blog", "docs", "shop", "blog", "docs"]);

    limited = true;
    order.length = 0;
    const again = await panel.start(tag("v1.1.0"));
    const others = [
      await panel.start(tag("v1.1.0"), {}, "blog"),
      await panel.start(tag("v1.1.0"), {}, "docs"),
    ];
    await back(panel, again);
    limited = false;
    await panel.minutesLater(30);
    await Promise.all([again, ...others].map((build) => panel.settled(build)));
    expect(order).toEqual(["shop", "blog", "docs", "shop"]);
  });

  it("has an end, which is told of", async () => {
    const panel = await open();
    const told = hear(panel);
    panel.images.onBuild = () => NO_MORE;
    const order = begun(panel);
    // By hand: whoever asked for it is long gone by then.
    const build = await panel.start(tag("v1.0.0"));
    for (let times = 1; times <= 12; times += 1) {
      await expect.poll(() => order.length).toBe(times);
      await back(panel, build);
      await panel.minutesLater(30);
    }
    expect(await panel.settled(build)).toMatchObject({
      status: "failed",
      problem: {
        code: "registry_limited",
        message: expect.stringContaining("It went back in line 12 times, and is given up."),
      },
    });
    expect(order).toHaveLength(13);
    expect(told()).toEqual([
      [expect.stringMatching(/^image-build:/), `Image ${PROJECT}/${IMAGE} could not be built from v1.0.0`],
    ]);
  });

  it("alone is for those that filled the disk together", async () => {
    const panel = await open({}, { atOnce: 2 });
    builderOf(panel.deps).lookMs = 5;
    await panel.addImages("blog", "docs");
    const gate = holdBuilds(panel.images);
    const order = begun(panel);
    const builds = [await panel.start(tag("v1.0.0"))];
    await expect.poll(() => order).toEqual(["shop"]);
    builds.push(await panel.start(tag("v1.0.0"), {}, "blog"));
    await expect.poll(() => order).toEqual(["shop", "blog"]);
    builds.push(await panel.start(tag("v1.0.0"), {}, "docs"));
    // Both write, and nobody can tell which one it was.
    panel.images.freeBytes = 4 * GB;
    panel.images.cacheBytes = 50 * GB;
    // The third goes before them by now, and has no need to be alone. The next one waits for its end.
    await expect.poll(() => order).toEqual(["shop", "blog", "docs"]);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(order).toHaveLength(3);
    gate.release();
    gate.release();
    gate.release();
    await expect.poll(() => order).toEqual(["shop", "blog", "docs", "shop"]);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(order).toHaveLength(4);
    // By itself, one that fills the disk again has only itself to blame.
    panel.images.freeBytes = 4 * GB;
    panel.images.cacheBytes = 50 * GB;
    await expect.poll(() => order).toEqual(["shop", "blog", "docs", "shop", "blog"]);
    gate.open();
    const ends = await Promise.all(builds.map((build) => panel.settled(build)));
    expect(ends.map(({ status, problem }) => [status, problem?.code])).toEqual([
      ["failed", "build_disk_full"],
      ["succeeded", undefined],
      ["succeeded", undefined],
    ]);
  });
});

describe("several builds at a time", () => {
  const STEP = 'process "/bin/sh -c npm run build" did not complete successfully';
  /** What BuildKit prints of a step the kernel ended, and of its own end. */
  const KILLED = {
    exitCode: 1,
    tail: [`ERROR: failed to build: failed to solve: ResourceExhausted: ${STEP}: cannot allocate memory`],
  };
  const HUNG_UP = {
    exitCode: 1,
    tail: [
      "ERROR: failed to receive status: rpc error: code = Unavailable desc = error reading from server: EOF",
    ],
  };
  const two = async () => {
    const panel = await open({}, { atOnce: 2 });
    builderOf(panel.deps).lookMs = 5;
    await panel.addImages("blog");
    const gate = holdBuilds(panel.images);
    const builds = [await panel.start(tag("v1.0.0")), await panel.start(tag("v1.1.0"), {}, "blog")];
    await expect.poll(() => gate.begun.length).toBe(2);
    return { panel, gate, builds };
  };
  const endsOf = async (panel: ImagePanel, builds: ImageBuild[]) =>
    (await Promise.all(builds.map((build) => panel.settled(build)))).map(({ status, problem }) => [
      status,
      problem?.code,
    ]);
  const tries = async (panel: ImagePanel) =>
    (await panel.ask<{ items: ActionEntry[] }>("actions")).items.filter(({ type }) => type === "image.build")
      .length;

  it("are done again one after the other when they ran out of memory together", async () => {
    const { panel, gate, builds } = await two();
    gate.release(KILLED);
    gate.release(KILLED);
    // Never both at once again, however many the server may build.
    await expect.poll(() => gate.begun.length).toBe(3);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(gate.begun).toHaveLength(3);
    // Alone, the first is out of memory by itself.
    gate.release(KILLED);
    await expect.poll(() => gate.begun.length).toBe(4);
    gate.open();
    expect(await endsOf(panel, builds)).toEqual([
      ["failed", "build_out_of_memory"],
      ["succeeded", undefined],
    ]);
    expect(await tries(panel)).toBe(4);
  });

  it("are done again one after the other when the builder stopped under them", async () => {
    const { panel, gate, builds } = await two();
    const stop = async () => {
      await panel.context.docker.stopContainer(BUILDER_CONTAINER);
      await new Promise((resolve) => setTimeout(resolve, 2));
      await panel.context.docker.startContainer(BUILDER_CONTAINER);
    };
    await stop();
    gate.release(HUNG_UP);
    gate.release(HUNG_UP);
    await expect.poll(() => gate.begun.length).toBe(3);
    await stop();
    gate.release(HUNG_UP);
    await expect.poll(() => gate.begun.length).toBe(4);
    gate.open();
    expect(await endsOf(panel, builds)).toEqual([
      ["failed", "builder_stopped"],
      ["succeeded", undefined],
    ]);
    expect((await panel.list()).troubles).toEqual([]);
  });
});

const withNode = () => openWithNode(closing);

const imagesOf = ({ context }: TestEngine) => simulatedImagesOf(context.deps);
const toolsOf = (deps: { tools: unknown }) => (deps.tools as FakeTools).calls;

/** Resolves once nodes have come back that many times since. */
function returns(panel: ImagePanel): (times: number) => Promise<void> {
  let seen = 0;
  nodesOf(panel.deps).onConnected(() => {
    seen += 1;
  });
  return (times) => expect.poll(() => seen).toBe(times);
}

describe.skipIf(!hasBsdtar)("a node that builds", () => {
  it("builds with its own Docker, and the panel keeps the trace and gives the names", async () => {
    const { panel, far } = await withNode();
    await panel.ask(`${BASE}/secrets/NPM_TOKEN`, { method: "PUT", body: { value: "very-secret-token" } });
    const build = await panel.built(tag("v1.0.0"));
    expect(build).toMatchObject({ status: "succeeded", server: "far", problem: null });
    expect(panel.registry().tags("acme/shop")).toEqual({ "1.0.0": build.digest, latest: build.digest });

    const builds = (deps: { tools: unknown }) =>
      toolsOf(deps).filter(({ command, args }) => command === "docker" && args[0] === "buildx");
    expect(builds(far.context.deps).length).toBeGreaterThan(0);
    expect(builds(panel.deps)).toEqual([]);

    const { log } = await panel.ask<ActionEntry & { log: string }>(`actions/${build.actionId}`);
    expect(log).toContain("Building on far");
    expect(log).toContain("Secrets: NPM_TOKEN");
    expect(log).not.toContain("very-secret-token");
    // Nothing of what it was lent for the time of the build stays there.
    expect(existsSync(join(far.context.dataDir, "tmp"))).toBe(true);
    const { readdirSync } = await import("node:fs");
    expect(readdirSync(join(far.context.dataDir, "tmp"))).toEqual([]);
  });

  it("starts again by itself what a lost link cut short", async () => {
    const { panel, far, cut } = await withNode();
    const gate = holdBuilds(imagesOf(far));
    const build = await panel.start(tag("v1.0.0"));
    await until(
      () => gate.begun,
      (begun) => begun.length === 1,
    );
    const back = returns(panel);
    cut();
    await back(1);
    await panel.minutesLater(1);
    await until(
      () => gate.begun,
      (begun) => begun.length === 2,
    );
    gate.open();
    const ended = await panel.settled(build);
    expect(ended).toMatchObject({ status: "succeeded", server: "far" });
    await panel.finished({ id: ended.actionId ?? "" });
    // Its first attempt is there for whoever wonders.
    const { items } = await panel.ask<{ items: ActionEntry[] }>("actions");
    const attempts = items.filter(({ type }) => type === "image.build").map(({ status }) => status);
    expect(attempts.sort()).toEqual(["failed", "succeeded"]);
  });

  it("fails a build that it was cut off from twice, and says so", async () => {
    const { panel, far, cut } = await withNode();
    const gate = holdBuilds(imagesOf(far));
    const build = await panel.start(tag("v1.0.0"));
    const back = returns(panel);
    await expect.poll(() => gate.begun.length).toBe(1);
    cut();
    await back(1);
    await panel.minutesLater(1);
    await expect.poll(() => gate.begun.length).toBe(2);
    cut();
    // It may well be there again by the time somebody reads this.
    expect(await panel.settled(build)).toMatchObject({
      status: "failed",
      problem: { code: "server_lost", params: { server: "far" } },
    });
  });

  it("is waited for while it is away, and nowhere else builds in its place", async () => {
    const { panel, far, cut } = await withNode();
    await far.stop();
    cut();
    await waitForNode(panel.context, panel.admin, "far", "unreachable");
    const build = await panel.start(tag("v1.0.0"));
    expect(await panel.build(build.number)).toMatchObject({
      status: "waiting",
      server: "far",
      wait: {
        reason: "trouble",
        problem: { code: "server_unreachable", params: { server: "far" } },
        ahead: 0,
      },
    });
    const back = returns(panel);
    await far.restart();
    await back(1);
    await panel.minutesLater(1);
    expect((await panel.settled(build)).status).toBe("succeeded");
  });

  it("is given builds again once it has stayed, and the others go on meanwhile", async () => {
    const { panel, far, cut } = await withNode();
    await panel.letBuild("main");
    const [registry] = (await panel.ask<{ items: Array<{ id: string }> }>("image-destinations")).items;
    await panel.addImage({
      name: "blog",
      server: "main",
      source: { type: "github", repository: "acme/blog" },
      targets: [{ destination: registry?.id ?? "", repository: "acme/blog" }],
    });
    const gate = holdBuilds(imagesOf(far));
    const build = await panel.start(tag("v1.0.0"));
    await expect.poll(() => gate.begun.length).toBe(1);
    const back = returns(panel);
    const seconds = (count: number) => panel.minutesLater(count / 60);
    // A machine that wakes up: its link is there again at once, and goes once more as it starts what ran there.
    cut();
    await back(1);
    await seconds(20);
    cut();
    await back(2);
    await seconds(20);
    expect((await panel.built(tag("v1.0.0"), {}, "blog")).status).toBe("succeeded");
    expect(await panel.build(build.number)).toMatchObject({
      status: "waiting",
      wait: { problem: { code: "server_unreachable" } },
      returns: 1,
    });
    expect(gate.begun).toHaveLength(1);

    // That was one thing that happened to it, and it has a try left.
    await seconds(10);
    await expect.poll(() => gate.begun.length).toBe(2);
    gate.open();
    expect(await panel.settled(build)).toMatchObject({ status: "succeeded", server: "far" });
  });

  it("stops at once when the build is cancelled", async () => {
    const { panel, far } = await withNode();
    const stopped: unknown[] = [];
    imagesOf(far).onBuild = ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          stopped.push(signal.reason);
          reject(signal.reason);
        });
      });
    const build = await panel.start(tag("v1.0.0"));
    await until(
      () =>
        toolsOf(far.context.deps).some(
          ({ args }) => args.includes("--metadata-file") || args.includes("--pull"),
        ),
      Boolean,
    );
    await panel.ask(`${BASE}/builds/${build.number}/cancel`, { method: "POST" });
    expect((await panel.settled(build)).status).toBe("cancelled");
    await until(
      () => stopped.length,
      (count) => count === 1,
    );
  });

  it("no longer builds once the panel lets go of it", async () => {
    const { panel } = await withNode();
    await panel.ask("nodes/far", { method: "DELETE", body: { confirm: "far" } });
    expect(await panel.builders()).toEqual([]);
    const { items, ready } = await panel.ask<ImageList>("images");
    expect(items[0]).toMatchObject({ server: null });
    expect(ready.server).toBe(false);
  });

  it("sends its images where the panel's own server would", async () => {
    const { panel } = await withNode();
    await panel.letBuild("main");
    const before = await panel.built(tag("v1.0.0"));
    // The first server that was allowed builds what names none, until another is chosen for that.
    expect(before.server).toBe("far");
    await panel.letBuild("main", { isDefault: true });
    const after = await panel.built(tag("v1.1.0"));
    expect(after).toMatchObject({ server: "main", repositories: [`${REGISTRY}/acme/shop`] });
    expect((await panel.builders()).map(({ server, isDefault }) => [server, isDefault])).toEqual([
      ["main", true],
      ["far", false],
    ]);
  });
});

describe("a node that builds no more", () => {
  it("is rid of its builder, which its panel forgets", async () => {
    const { panel, far } = await withNode();
    await panel.ask(`projects/${PROJECT}/images/${IMAGE}`, { method: "DELETE", body: { confirm: IMAGE } });
    const builder = () => far.context.docker.inspectPlainContainer(BUILDER_CONTAINER);
    expect(await builder()).not.toBeNull();
    const going = await panel.ask<ActionEntry>("image-builders/far", { method: "DELETE" });
    expect(await panel.finished(going)).toMatchObject({ status: "succeeded", error: null });
    expect(await builder()).toBeNull();
    expect(await panel.builders()).toEqual([]);
  });
});

describe("a node that builds and is removed", () => {
  const remove = (panel: ImagePanel) =>
    panel.ask("nodes/far", { method: "DELETE", body: { confirm: "far" } });
  const settingsOf = (panel: ImagePanel, image: string) =>
    panel.ask<ImageSettings>(`projects/${PROJECT}/images/${image}/settings`);
  /** Built on that server, and nowhere else. */
  const tie = async (panel: ImagePanel, image: string, server: string | null | undefined) => {
    const { source, targets, rules } = await settingsOf(panel, image);
    return panel.ask<ImageSettings>(`projects/${PROJECT}/images/${image}`, {
      method: "PUT",
      body: {
        source,
        targets: targets.map(({ destination, repository }) => ({ destination: destination.id, repository })),
        rules: rules.map(({ arguments: _, ...rule }) => rule),
        ...(server === undefined ? {} : { server }),
      },
    });
  };
  const placesOf = async (panel: ImagePanel) =>
    (await panel.list()).items.map(({ name, server, lostServer }) => [name, server, lostServer]);

  it("leaves its place to the one that was announced, and sends no image where nobody chose", async () => {
    const { panel } = await withNode();
    await panel.letBuild("main", { atOnce: 2 });
    await panel.addImages("blog", "docs");
    await tie(panel, "blog", "far");
    await tie(panel, "docs", "main");
    expect((await panel.builders()).map(({ server, isDefault, heir }) => [server, isDefault, heir])).toEqual([
      ["main", false, null],
      ["far", true, "main"],
    ]);

    await remove(panel);
    expect((await panel.builders()).map(({ server, isDefault, heir }) => [server, isDefault, heir])).toEqual([
      ["main", true, null],
    ]);
    expect(await placesOf(panel)).toEqual([
      [IMAGE, "main", null],
      ["blog", null, "far"],
      ["docs", "main", null],
    ]);

    // Asked by a person, it says so. Asked by a push, it waits and says why.
    const asked = await panel.call(`projects/${PROJECT}/images/blog/builds`, {
      body: { ref: { kind: "tag", name: "v1.0.0" } },
    });
    expect([asked.status, apiErrorOf(asked)]).toMatchObject([
      409,
      { code: "server_gone", params: { server: "far" } },
    ]);
    await panel.looksLater(6);
    panel.push("tag", "v9.0.0", { repository: "github.com/acme/blog" });
    await panel.ask(`projects/${PROJECT}/images/blog/look`, { method: "POST" });
    const waiting = await until(
      () => panel.build(1, "blog"),
      ({ wait }) => wait !== null,
    );
    expect(waiting).toMatchObject({
      status: "waiting",
      server: null,
      wait: { reason: "server_gone", problem: { code: "server_gone", params: { server: "far" } }, ahead: 0 },
    });

    // Changing something else is no choice, and choosing the default is one.
    expect(await tie(panel, "blog", undefined)).toMatchObject({ server: null, lostServer: "far" });
    expect((await panel.build(1, "blog")).status).toBe("waiting");
    expect(await tie(panel, "blog", null)).toMatchObject({ server: null, lostServer: null });
    expect(await panel.settled(waiting)).toMatchObject({ status: "succeeded", server: "main" });
  });

  it.skipIf(!hasBsdtar)("costs what it was building nothing", async () => {
    const { panel, there } = await withNode();
    const gate = holdBuilds(there);
    const build = await panel.start(tag("v1.0.0"));
    await expect.poll(() => gate.begun.length).toBe(1);
    // Nobody else builds: the images that name no server wait for one, like all of them before the first.
    await remove(panel);
    await until(
      () => panel.build(1),
      ({ wait }) => wait?.reason === "no_server",
    );
    await panel.letBuild("main");
    expect(await panel.settled(build)).toMatchObject({ status: "succeeded", server: "main", returns: 1 });
  });
});

describe("an update of the panel", () => {
  const status = async (panel: ImagePanel, number: number) => {
    const { status, wait, returns } = await panel.build(number);
    return { status, returns, wait: wait?.problem?.code ?? wait?.reason };
  };

  it("doesn't wait for the images, which are built once the panel is back", async () => {
    const panel = await open({}, { atOnce: 1 });
    const gate = holdBuilds(panel.images);
    await panel.start(tag("v1.0.0"));
    await panel.start(tag("v1.1.0"));
    await expect.poll(() => gate.begun.length).toBe(1);

    let restart = (_error?: Error) => {};
    const update = panel.deps.actions.enqueue({
      type: "panel.update",
      title: "Update the panel",
      run: () =>
        new Promise<void>((resolve, reject) => {
          restart = (error) => (error === undefined ? resolve() : reject(error));
        }),
    });
    await until(
      () => status(panel, 1),
      ({ status }) => status === "waiting",
    );
    // Both at their place, neither with a try the less, and each says what it waits for.
    const paused = { status: "waiting", returns: 0, wait: "panel_updating" };
    expect([await status(panel, 1), await status(panel, 2)]).toEqual([paused, paused]);
    const actions = async () => {
      const { items } = await panel.ask<{ items: ActionEntry[] }>("actions?limit=5");
      return items.filter(({ type }) => type === "image.build").map((each) => each.status);
    };
    await expect.poll(actions).toEqual(["cancelled"]);

    // The new version could not be fetched, say: the panel is still the same, and goes on.
    restart(new Error("Docker refused the update"));
    await panel.finished({ id: update.id });
    await expect.poll(() => gate.begun.length).toBe(2);
    gate.open();
    expect(await panel.settled(await panel.build(2))).toMatchObject({ status: "succeeded" });
    expect(await panel.build(1)).toMatchObject({ status: "succeeded", returns: 0, reusedBuild: null });
  });
});

describe("a builder nobody asks for", () => {
  it("goes when the panel starts, and one that is asked for stays", async () => {
    const panel = await open();
    const there = () => panel.context.docker.inspectPlainContainer(BUILDER_CONTAINER);
    const next = await panel.restarted();
    expect(await there()).not.toBeNull();

    // As on a server that was a node: the builder is there, and no panel knows of it.
    const { imageBuilders } = await import("../../core/db/schema");
    next.deps.db.delete(imageBuilders).run();
    const last = await next.restarted();
    await until(there, (container) => container === null);
    await until(
      () => existsSync(builderOf(last.deps).folder),
      (kept) => !kept,
    );
  });
});
