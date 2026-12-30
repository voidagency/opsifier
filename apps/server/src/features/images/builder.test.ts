import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppError } from "../../core/errors";
import type { FakeTools } from "../../core/tools";
import { createTestContext, type TestContext } from "../../testing/harness";
import { emulatorsOf } from "../processors/emulators";
import { BUILDER_CONTAINER, builderConfig, builderOf, memoryOfSteps } from "./builder";
import { failure } from "./problems";
import { installImageSimulation, type SimulatedImages, simulatedImagesOf } from "./simulated";
import type { BuilderOrder } from "./wire";

const ORDER: BuilderOrder = { cpus: 2.5, memoryMb: 4096, cacheGb: 60, mirror: null };
const ACCOUNT = { address: "registry.example.com", username: "robot", password: "hidden password" };

let context: TestContext;
let tools: FakeTools;
let simulated: SimulatedImages;
let lines: string[];

const ctx = (signal = new AbortController().signal) => ({ signal, log: (line: string) => lines.push(line) });
/** What was asked of Docker about the builder, without what is only timed. */
const asked = (verb: string) =>
  tools.callsTo("docker").filter(({ args }) => args.slice(0, 2).join(" ") === verb);
const use = (order = ORDER, work = async () => {}) =>
  builderOf(context.deps).use(order, "linux/amd64", [], ctx(), work);

beforeEach(async () => {
  context = await createTestContext();
  installImageSimulation(context.deps);
  tools = context.deps.tools as FakeTools;
  simulated = simulatedImagesOf(context.deps);
  lines = [];
});

afterEach(() => context.close());

describe("starting the builder", () => {
  it("shuts it in what it may take, apart from the server's own Docker", async () => {
    let config = "";
    tools.handler = ({ args }) => {
      const at = args.indexOf("--buildkitd-config");
      config = at === -1 ? config : readFileSync(args[at + 1] ?? "", "utf8");
      return undefined;
    };
    const prepared = await builderOf(context.deps).prepare(
      { ...ORDER, mirror: "registry.example.com" },
      [ACCOUNT],
      ctx(),
    );
    expect(prepared.engine).toMatch(/^\d+\.\d+\.\d+$/);
    const [create] = asked("buildx create");
    expect(create?.args.filter((_, index, all) => all[index - 1] === "--driver-opt")).toEqual([
      expect.stringMatching(/^image=moby\/buildkit:v[\d.]+@sha256:[0-9a-f]{64}$/),
      "memory=4096m",
      "memory-swap=4096m",
      "cpu-period=100000",
      "cpu-quota=250000",
      "cpu-shares=256",
    ]);
    // Never the CLI's own list of builders, nor its accounts.
    expect(create?.env.BUILDX_CONFIG).toBe(join(context.dataDir, "image-builder", "buildx"));
    expect(create?.env.DOCKER_CONFIG).toContain(join(context.dataDir, "tmp", "image-builder-"));
    expect(config).toContain('maxUsedSpace = "60GB"');
    expect(config).toContain('mirrors = ["registry.example.com"]');
    expect(tools.calls.flatMap(({ args }) => args).join(" ")).not.toContain(ACCOUNT.password);
    expect(readdirSync(join(context.dataDir, "tmp"))).toEqual([]);
    expect(await context.docker.inspectPlainContainer(BUILDER_CONTAINER)).toMatchObject({ state: "running" });
  });

  it("writes a configuration without a mirror when there is none", () => {
    expect(builderConfig(ORDER)).not.toContain("registry");
  });

  it("says why it didn't start, and tries again the next time", async () => {
    tools.handler = ({ args }) =>
      args[1] === "create"
        ? {
            exitCode: 1,
            tail: ["#1 booting", "ERROR: could not pull moby/buildkit: no space left on device"],
          }
        : undefined;
    const refusal = await use().then(
      () => null,
      (error: AppError) => error,
    );
    expect(refusal?.code).toBe("builder_failed");
    expect(refusal?.message).toContain("no space left on device");
    tools.handler = undefined;
    await use();
    expect(asked("buildx create")).toHaveLength(2);
  });
});

describe("keeping the builder", () => {
  it("makes it once, and again when what it may take changes, its cache kept", async () => {
    await use();
    await use();
    expect(asked("buildx create")).toHaveLength(1);
    await use({ ...ORDER, memoryMb: 6144 });
    expect(asked("buildx create")).toHaveLength(2);
    expect(asked("buildx rm").every(({ args }) => args.includes("--keep-state"))).toBe(true);
    expect(asked("volume rm")).toHaveLength(0);
  });

  it("makes it again when somebody took it away", async () => {
    await use();
    await context.docker.stopContainer(BUILDER_CONTAINER);
    await context.docker.removeContainer(
      (await context.docker.inspectPlainContainer(BUILDER_CONTAINER))?.id ?? "",
    );
    await use();
    expect(asked("buildx create")).toHaveLength(2);
  });

  it("takes it away with all it kept", async () => {
    await use();
    await builderOf(context.deps).remove(ctx());
    expect(await context.docker.inspectPlainContainer(BUILDER_CONTAINER)).toBeNull();
    expect(asked("volume rm")[0]?.args.at(-1)).toBe(`${BUILDER_CONTAINER}_state`);
  });

  it("waits for the builds under way before it touches it, and has later ones wait for that", async () => {
    const order: string[] = [];
    let end = () => {};
    const first = use(ORDER, () => new Promise<void>((resolve) => (end = resolve)));
    await expect.poll(() => asked("buildx create").length).toBe(1);
    await expect.poll(() => end.toString()).not.toBe("() => {}");
    // Another build of the same goes next to it.
    await use(ORDER, async () => void order.push("beside"));
    const prepared = builderOf(context.deps)
      .prepare({ ...ORDER, cpus: 4 }, [], ctx())
      .then(() => order.push("prepared"));
    const last = use({ ...ORDER, cpus: 4 }, async () => void order.push("after"));
    await expect.poll(() => lines).toContain("Waiting for the builds under way on this server");
    expect(asked("buildx create")).toHaveLength(1);
    end();
    await Promise.all([first, prepared, last]);
    expect(order).toEqual(["beside", "prepared", "after"]);
    expect(asked("buildx create")).toHaveLength(2);
  });

  it("lets a build that is cancelled go while it waits", async () => {
    let end = () => {};
    const first = use(ORDER, () => new Promise<void>((resolve) => (end = resolve)));
    await expect.poll(() => end.toString()).not.toBe("() => {}");
    const stop = new AbortController();
    const waiting = builderOf(context.deps).prepare({ ...ORDER, cpus: 4 }, [], ctx(stop.signal));
    stop.abort(new Error("Cancelled."));
    await expect(waiting).rejects.toThrow("Cancelled.");
    end();
    await first;
    await use();
    expect(asked("buildx create")).toHaveLength(1);
  });
});

const refusalOf = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: AppError) => error,
  );
/** As when the kernel ends BuildKit, and Docker starts its container again. */
const startAgain = async () => {
  await context.docker.stopContainer(BUILDER_CONTAINER);
  await new Promise((resolve) => setTimeout(resolve, 2));
  await context.docker.startContainer(BUILDER_CONTAINER);
};

describe("the memory of the builder", () => {
  const holdings = () =>
    tools
      .callsTo("docker")
      .filter(({ args }) => args[0] === "exec" && args[2] === "sh")
      .map(({ args }) => args.slice(-2));

  it("is never all for its steps, whose limits go away with its container and are set before each build", async () => {
    expect([1024, 4096, 16_384].map(memoryOfSteps)).toEqual([768, 3686, 14_745]);
    await use();
    await startAgain();
    await use();
    const limits = [String(3686 * 1024 ** 2), "7168"];
    expect(holdings()).toEqual([limits, limits]);
  });

  it("is shared out once BuildKit answers, which is waited for", async () => {
    const builder = builderOf(context.deps);
    Object.assign(builder, { lookMs: 1, patienceMs: 40 });
    let left = 3;
    const silence = 'ERROR: failed to list workers: Unavailable: connection error: desc = "no such file"';
    tools.handler = ({ args }) =>
      args[2] === "sh" && left-- > 0 ? { exitCode: 1, tail: [silence] } : undefined;
    await use();
    expect(holdings()).toHaveLength(4);
    left = Number.POSITIVE_INFINITY;
    const refusal = await refusalOf(use());
    expect(refusal).toMatchObject({ code: "builder_failed" });
    expect(refusal?.message).toContain("failed to list workers");
  });

  it("can't be on a server with older control groups, which builds all the same", async () => {
    const warn = vi.spyOn(context.deps.logger, "warn");
    tools.handler = ({ args }) =>
      args[2] === "sh" ? { exitCode: 3, tail: ["it has control groups of the first version"] } : undefined;
    await use();
    await use();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toEqual({ reason: "it has control groups of the first version" });
  });
});

describe("a build that fails", () => {
  const failing = (error: AppError, before: () => unknown = () => {}) =>
    use(ORDER, async () => {
      await before();
      throw error;
    });
  /** What BuildKit says of a step that exits by itself, whatever ended the programs it had started. */
  const step = failure("build_failed", "This step of the Dockerfile failed: RUN npm run build", {
    step: "RUN npm run build",
    exitCode: 1,
  });

  it("is not to blame when the builder stopped under it", async () => {
    expect(await refusalOf(failing(step))).toBe(step);
    expect(await refusalOf(failing(step, startAgain))).toMatchObject({ code: "builder_stopped" });
    expect(
      await refusalOf(failing(step, () => context.docker.stopContainer(BUILDER_CONTAINER))),
    ).toMatchObject({ code: "builder_stopped" });
  });

  it("is told of memory when that is what its step lacked", async () => {
    const lack = await refusalOf(failing(step, () => (simulated.kills += 1)));
    expect(lack).toMatchObject({
      code: "build_out_of_memory",
      params: { step: "RUN npm run build", exitCode: 1 },
    });
    // What was ended before it began is no matter of its own, nor is memory when no step failed.
    expect(await refusalOf(failing(step))).toBe(step);
    const missing = failure("dockerfile_missing", "There is no Dockerfile.");
    expect(await refusalOf(failing(missing, () => (simulated.kills += 1)))).toBe(missing);
  });

  it("is not blamed for memory that several were using", async () => {
    let end = () => {};
    const beside = use(ORDER, () => new Promise<void>((resolve) => (end = resolve)));
    await expect.poll(() => end.toString()).not.toBe("() => {}");
    const lack = failure("build_out_of_memory", "The build needed more memory.");
    expect(await refusalOf(failing(step, () => (simulated.kills += 1)))).toMatchObject({
      code: "build_memory_shared",
    });
    expect(await refusalOf(failing(lack))).toMatchObject({ code: "build_memory_shared" });
    expect(await refusalOf(failing(step))).toBe(step);
    end();
    await beside;
    expect(await refusalOf(failing(lack))).toMatchObject({ code: "build_out_of_memory" });
  });
});

describe("choosing an emulator", () => {
  const other = async () => ((await emulatorsOf(context.deps).own()) === "arm64" ? "amd64" : "arm64");
  const prepared = async () => {
    const processor = await other();
    const { platforms } = await builderOf(context.deps).prepare(ORDER, [], ctx());
    return platforms.find(({ platform }) => platform === `linux/${processor}`);
  };
  const moved = () =>
    tools
      .callsTo("docker")
      .filter(({ args }) => args[0] === "exec")
      .map(({ args }) => args.slice(2));

  it("keeps the builder's on a server that has none, and installs nothing", async () => {
    expect(await prepared()).toMatchObject({ way: "bundled", bundledMs: 10_900, kernelMs: null });
    expect(moved()).toEqual([]);
    expect(await emulatorsOf(context.deps).runs(await other())).toBe(false);
  });

  it("takes the server's when it is measured to be faster, and only then", async () => {
    await emulatorsOf(context.deps).prepare(await other(), { log: () => {} });
    expect(await prepared()).toMatchObject({ way: "kernel", bundledMs: 10_900, kernelMs: 3_500 });
    expect(moved()).toHaveLength(1);
    simulated.speeds.kernel = 10.5;
    expect(await prepared()).toMatchObject({ way: "bundled", kernelMs: 10_500 });
    // Aside for the measure, then back where the builder finds it.
    const [, aside, back] = moved();
    expect(back).toEqual(["mv", aside?.[2], aside?.[1]]);
  });

  it("measures again on a server that lost its emulator, before anything is built", async () => {
    const processor = await other();
    const emulators = emulatorsOf(context.deps);
    await emulators.prepare(processor, { log: () => {} });
    const build = () =>
      builderOf(context.deps).use(ORDER, `linux/${processor}`, [], ctx(), async () => undefined);
    await build();
    await build();
    expect(asked("buildx create")).toHaveLength(1);
    emulators.runs = async (each) => each !== processor;
    await build();
    await build();
    expect(asked("buildx create")).toHaveLength(2);
    expect(lines.at(-1)).toContain("using the builder's");
  });
});
