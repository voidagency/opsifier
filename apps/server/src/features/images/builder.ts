import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type ImageBuilderPlatform, type ImagePlatform, imagePlatforms } from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { DockerDriverError } from "../../core/docker/driver";
import { assertCliFeature } from "../../core/docker/support";
import type { AppError } from "../../core/errors";
import { Lane } from "../../core/lane";
import { type ToolResult, ToolTimeoutError } from "../../core/tools";
import type { WorkContext } from "../nodes/work";
import { emulatorsOf } from "../processors/emulators";
import { type Processor, processorName, processorOf } from "../processors/kinds";
import { formatSize, parseDiskFree, readDockerDisk } from "../server/disk";
import {
  type BuildRegistryAccount,
  dockerCliEnv,
  writeBuildDockerConfig,
} from "../service-tabs/source/build/environment";
import { builderStopped, failure, OUT_OF_MEMORY, problemOf } from "./problems";
import { diskLow, freeForCode, ROOM_TO_BEGIN, ROOM_TO_GO_ON } from "./room";
import { type BuilderOrder, type PreparedBuilder, preparedBuilder } from "./wire";

/**
 * The BuildKit that makes images, apart from the server's own Docker: it has its container, its limits and
 * its cache, and nothing a build does there touches what the server runs. By their digests, read from Docker
 * Hub on 2026-12-29.
 */
export const BUILDKIT_VERSION = "0.35.2";
export const BUILDKIT_IMAGE = `moby/buildkit:v${BUILDKIT_VERSION}@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c`;
/** What the builder is timed with. */
const SPEED_IMAGE =
  "docker.io/library/busybox:1.37.0@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028";

export const BUILDER = "opsifier-images";
/** What Docker's own driver calls the container and the cache of a builder of that name. */
export const BUILDER_CONTAINER = `buildx_buildkit_${BUILDER}0`;
export const BUILDER_VOLUME = `${BUILDER_CONTAINER}_state`;
/** Where that container keeps everything it writes. */
const BUILDER_DATA = "/var/lib/buildkit";

/** A service that needs the processor at the same time goes first: they have 1024 of these. */
const CPU_SHARES = 256;
const CPU_PERIOD_US = 100_000;
/** Processes and threads, all steps together: far past what a build runs, and short of what a server has. */
const PROCESSES = 8192;
/** What its steps get of those. The rest is for BuildKit itself. */
const STEP_PROCESSES = 7168;
/** The part of its memory that a builder keeps from its steps, and the least that may be. */
const OWN_MEMORY = 0.1;
const LEAST_OWN_MEMORY_MB = 256;
/** The part of a server's memory that no builder is given, and the least that may be. */
const MEMORY_KEPT = 0.1;
const LEAST_MEMORY_KEPT_MB = 1024;
/** What the builder leaves free on the disk, whatever it is allowed to keep. */
const DISK_LEFT_FREE = "10%";

/** Where the builder has a control group for each step it runs. */
const STEPS = "/sys/fs/cgroup/buildkit";
/** What the script below ends with on a server that can't hold steps to anything. */
const NOT_HELD = 3;
/**
 * Asked of the builder before each build: whether it answers, and to hold its steps, all together, to less
 * than it has itself. When a control group is full the kernel ends the largest program in there. Were it the
 * builder's own, that would be BuildKit, and every build with it. A group is gone, limits and all, whenever
 * the container starts again. Last comes how many programs were ended that way so far.
 */
const HOLD_STEPS = `buildctl debug workers > /dev/null || exit 1
if [ ! -f /sys/fs/cgroup/cgroup.controllers ]; then
  echo "it has control groups of the first version" >&2
  exit ${NOT_HELD}
fi
mkdir -p ${STEPS} && cd ${STEPS} || exit ${NOT_HELD}
echo "$1" > memory.max && echo "$2" > pids.max || exit ${NOT_HELD}
if [ -f memory.swap.max ]; then
  echo 0 > memory.swap.max || exit ${NOT_HELD}
fi
cat memory.events
`;

/** How long BuildKit may take to answer once its container runs, and how often it is asked meanwhile. */
const PATIENCE_MS = 60_000;
const ASK_MS = 1_000;
/** Two builds that end together don't say so at once: for this long, one that is over counts as under way. */
const TOGETHER_MS = 60_000;

/** How often the disk is looked at while something is built. */
const LOOK_MS = 2_000;
const LOOK_TIMEOUT_MS = 20_000;
/** What a build that was just stopped held is given back within moments, not at once. */
const ROOM_TRIES = 3;
/** The cache is emptied under a build too, and not each time the disk is looked at. */
const LOOKS_BETWEEN_CLEANINGS = 30;

const COMMAND_TIMEOUT_MS = 5 * 60_000;
const SPEED_TIMEOUT_MS = 3 * 60_000;
/** A server's emulator is only worth taking for a clear gain: the other one always works. */
const WORTH_IT = 0.9;

/** The names BuildKit gives the emulators it comes with, and where one goes to be out of its sight. */
const EMULATOR_FILES: Readonly<Record<Processor, string>> = { amd64: "x86_64", arm64: "aarch64" };
const emulatorFile = (processor: Processor) => `/usr/bin/buildkit-qemu-${EMULATOR_FILES[processor]}`;
const asideFile = (processor: Processor) => `/usr/bin/aside-qemu-${EMULATOR_FILES[processor]}`;

const SPEED_MARK = "opsifier-speed";
/**
 * What building a site is made of: an interpreter at work, compressing and summing. A loop of the shell
 * itself would not do: it was seen to take as long with an emulator that builds a site three times faster.
 * The kernel's clock is the same under an emulator.
 */
const SPEED_WORK = [
  "awk 'BEGIN { for (i = 0; i < 1000000; i++) s += i * 2 }'",
  "head -c 10000000 /dev/urandom | gzip > /dev/null",
  "head -c 100000000 /dev/zero | md5sum > /dev/null",
];
const SPEED_DOCKERFILE = `FROM ${SPEED_IMAGE}
RUN start=$(cut -d' ' -f1 /proc/uptime); ${SPEED_WORK.join("; ")}; echo "${SPEED_MARK} $start $(cut -d' ' -f1 /proc/uptime)"
`;

/** Raised when the way a builder is made changes, so that every server makes its own again. */
const MADE = 3;

const signatureOf = ({ cpus, memoryMb, cacheGb, mirror }: BuilderOrder): string =>
  createHash("sha256")
    .update(JSON.stringify([MADE, BUILDKIT_IMAGE, cpus, memoryMb, cacheGb, mirror]))
    .digest("hex");

/** The most memory a builder may be given on a server, which keeps some for what it runs. */
export function mostMemoryMb(serverBytes: number): number {
  const serverMb = Math.floor(serverBytes / 1024 ** 2);
  return Math.max(0, serverMb - Math.max(LEAST_MEMORY_KEPT_MB, Math.ceil(serverMb * MEMORY_KEPT)));
}

/** The memory the steps of a builder may take, all together. */
export const memoryOfSteps = (memoryMb: number): number =>
  memoryMb - Math.max(LEAST_OWN_MEMORY_MB, Math.ceil(memoryMb * OWN_MEMORY));

/** What BuildKit reads when it starts. The one rule keeps whatever was used last, up to the limit. */
export function builderConfig({ cacheGb, mirror }: BuilderOrder): string {
  return [
    "[worker.oci]",
    "  gc = true",
    "  [[worker.oci.gcpolicy]]",
    "    all = true",
    `    maxUsedSpace = "${cacheGb}GB"`,
    `    minFreeSpace = "${DISK_LEFT_FREE}"`,
    "[history]",
    "  maxEntries = 20",
    // Whatever the first of them doesn't have, or doesn't answer, is asked of Docker Hub.
    ...(mirror === null ? [] : ['[registry."docker.io"]', `  mirrors = [${JSON.stringify(mirror)}]`]),
    "",
  ].join("\n");
}

const madeState = z.object({
  signature: z.string(),
  container: z.string(),
  prepared: preparedBuilder,
  /** The other processors whose programs this server ran by itself when the builder was timed. */
  emulated: z.array(z.string()),
});
type MadeState = z.infer<typeof madeState>;

const lastLine = (tail: readonly string[]): string => {
  const line = tail
    .map((each) => each.replace(/^ERROR:\s*/, "").trim())
    .filter((each) => each !== "")
    .at(-1);
  return line === undefined ? "" : line.slice(0, 400);
};

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

const SIZE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

/** The bytes behind `Reclaimable: 12.3GB`, as the CLI sums a cache up. Null when it says nothing of the kind. */
export function reclaimableBytes(lines: readonly string[]): number | null {
  const [, amount, unit = ""] =
    lines.map((line) => /^Reclaimable:\s+([\d.]+)\s*([kKMGTP]?B)\s*$/.exec(line)).findLast(Boolean) ?? [];
  return amount === undefined
    ? null
    : Math.round(Number(amount) * 1000 ** SIZE_UNITS.indexOf(unit.toUpperCase()));
}

/** How many programs the kernel ended for want of memory, out of what it keeps count of. */
const killsIn = (lines: readonly string[]): number | null => {
  const [, count] = lines.map((line) => /^oom_kill (\d+)\s*$/.exec(line)).findLast(Boolean) ?? [];
  return count === undefined ? null : Number(count);
};

/** The builder as a build finds it: when its container started, and the programs ended there by then. */
interface Footing {
  readonly startedAt: string | null;
  readonly kills: number | null;
}

/** A build under way here. */
interface Run {
  readonly stopping: AbortController;
  /** Resolves once it has stopped writing. */
  readonly over: Promise<void>;
  footing: Footing;
  /** When another was last known to be under way, on the clock of `performance`. */
  besideAt: number;
  /** What was left of the disk when it had to stop, and those that stopped with it. */
  stopped: Stop | null;
}

interface Stop {
  readonly free: number;
  readonly runs: readonly Run[];
}

/** This server's builder. Builds share it, and whatever makes it again waits for them and has it alone. */
export class LocalBuilder {
  /** Shortened in tests. */
  lookMs = LOOK_MS;
  patienceMs = PATIENCE_MS;
  private readonly lane = new Lane();
  private readonly running = new Set<Run>();
  private readonly waiting = new Set<() => void>();
  private watching = false;
  private emptying: Promise<void> | null = null;
  /** Whether it was said that this server can't hold steps to anything. */
  private saidNotHeld = false;

  constructor(private readonly deps: AppDeps) {}

  /** Here for as long as there is a builder, or part of one. */
  get folder(): string {
    return join(this.deps.config.dataDir, "image-builder");
  }

  private get stateFile(): string {
    return join(this.folder, "made.json");
  }

  /** The environment of the Docker CLI, which finds this builder in a folder of the panel's own. */
  env(dockerConfig: string): Record<string, string> {
    return {
      ...dockerCliEnv(this.deps),
      BUILDX_CONFIG: join(this.folder, "buildx"),
      DOCKER_CONFIG: dockerConfig,
    };
  }

  /** Whether there is one, up or not. */
  private async isThere(): Promise<boolean> {
    return (await this.deps.docker.inspectPlainContainer(BUILDER_CONTAINER)) !== null;
  }

  private readState(): Promise<MadeState | null> {
    return readFile(this.stateFile, "utf8").then(
      (text) => madeState.safeParse(JSON.parse(text)).data ?? null,
      () => null,
    );
  }

  private async writeState(state: MadeState): Promise<void> {
    const next = `${this.stateFile}.next`;
    await writeFile(next, JSON.stringify(state), { mode: 0o600 });
    await rename(next, this.stateFile);
  }

  /**
   * The builder there, when it is the one asked for, on a server that runs programs of the image's processor
   * as it did when it was timed. The kernel forgets its emulators when a server starts again, and the
   * builder's own may have been put aside for one.
   */
  private async fitting(
    order: BuilderOrder,
    platform: ImagePlatform | null,
  ): Promise<PreparedBuilder | null> {
    const state = await this.readState();
    if (state === null || state.signature !== signatureOf(order)) {
      return null;
    }
    const container = await this.deps.docker.inspectPlainContainer(BUILDER_CONTAINER);
    if (container?.id !== state.container) {
      return null;
    }
    const emulators = emulatorsOf(this.deps);
    const processor = platform === null ? null : processorOf(platform);
    if (processor === null || processor === (await emulators.own())) {
      return state.prepared;
    }
    const runs = await emulators.runs(processor);
    return runs === null || runs === state.emulated.includes(processor) ? state.prepared : null;
  }

  /** Resolves once nothing is being built. */
  private async idle(signal: AbortSignal): Promise<void> {
    while (this.running.size > 0) {
      await new Promise<void>((resolve, reject) => {
        const go = () => {
          signal.removeEventListener("abort", stop);
          this.waiting.delete(go);
          resolve();
        };
        const stop = () => {
          this.waiting.delete(go);
          reject(signal.reason);
        };
        signal.throwIfAborted();
        this.waiting.add(go);
        signal.addEventListener("abort", stop, { once: true });
      });
    }
  }

  private alone<T>(ctx: WorkContext, work: () => Promise<T>): Promise<T> {
    return this.lane.run(
      ctx.signal,
      () => ctx.log("Waiting for this server's builder"),
      async () => {
        if (this.running.size > 0) {
          ctx.log("Waiting for the builds under way on this server");
        }
        await this.idle(ctx.signal);
        return work();
      },
    );
  }

  /**
   * Docker starts the builder with the server, unless something was missing by then, such as the disk it
   * writes to. Whatever Docker says of it now is what is wrong with this server, and not with an image.
   */
  private async wake(ctx: WorkContext): Promise<void> {
    const container = await this.deps.docker.inspectPlainContainer(BUILDER_CONTAINER);
    if (container === null || container.state === "running") {
      return;
    }
    ctx.log("Starting this server's builder, which was stopped");
    try {
      await this.deps.docker.startContainer(BUILDER_CONTAINER);
    } catch (error) {
      if (!(error instanceof DockerDriverError)) {
        throw error;
      }
      const reason = error.message.replace(/^start container: /, "");
      throw failure("builder_failed", `This server's builder did not start: ${reason}`, { reason });
    }
  }

  /** Waits until BuildKit answers, and holds its steps to what they may take. */
  private async footing({ memoryMb }: BuilderOrder, ctx: WorkContext): Promise<Footing> {
    const until = performance.now() + this.patienceMs;
    const limits = [memoryOfSteps(memoryMb) * 1024 ** 2, STEP_PROCESSES].map(String);
    for (;;) {
      const { exitCode, tail } = await this.docker(
        ["exec", BUILDER_CONTAINER, "sh", "-c", HOLD_STEPS, "sh", ...limits],
        this.folder,
        ctx,
        { timeoutMs: LOOK_TIMEOUT_MS },
      ).catch((error: unknown) => {
        if (error instanceof ToolTimeoutError) {
          return { exitCode: 1, tail: [error.message] };
        }
        throw error;
      });
      if (exitCode === 0 || exitCode === NOT_HELD) {
        if (exitCode === NOT_HELD && !this.saidNotHeld) {
          this.deps.logger.warn(
            { reason: lastLine(tail) },
            "This server can't keep memory for BuildKit itself: a build that takes all its builder has may end the others too",
          );
        }
        this.saidNotHeld = exitCode === NOT_HELD;
        const container = await this.deps.docker.inspectPlainContainer(BUILDER_CONTAINER);
        return { startedAt: container?.startedAt ?? null, kills: killsIn(tail) };
      }
      if (performance.now() > until) {
        const reason = lastLine(tail);
        throw failure("builder_failed", `This server's builder does not answer: ${reason}`, { reason });
      }
      await sleep(Math.min(this.lookMs, ASK_MS), undefined, { signal: ctx.signal });
    }
  }

  /** The builder asked for, made when it isn't there. `then` runs before anybody else gets a turn. */
  ensure(
    order: BuilderOrder,
    platform: ImagePlatform | null,
    accounts: readonly BuildRegistryAccount[],
    ctx: WorkContext,
    then?: (footing: Footing) => void,
  ): Promise<PreparedBuilder> {
    return this.lane.run(
      ctx.signal,
      () => ctx.log("Waiting for this server's builder"),
      async () => {
        let there = await this.fitting(order, platform);
        if (there === null) {
          await this.idle(ctx.signal);
          there = await this.make(order, accounts, ctx);
        }
        await this.wake(ctx);
        const footing = await this.footing(order, ctx);
        then?.(footing);
        return there;
      },
    );
  }

  /**
   * Runs a build with the builder asked for, made first when it isn't there. The build is stopped by the
   * signal it is given, should the disk of the server come to be nearly full meanwhile.
   */
  async use<T>(
    order: BuilderOrder,
    platform: ImagePlatform,
    accounts: readonly BuildRegistryAccount[],
    ctx: WorkContext,
    work: (builder: PreparedBuilder, ctx: WorkContext) => Promise<T>,
  ): Promise<T> {
    let over = () => {};
    const run: Run = {
      stopping: new AbortController(),
      over: new Promise<void>((resolve) => {
        over = resolve;
      }),
      footing: { startedAt: null, kills: null },
      besideAt: Number.NEGATIVE_INFINITY,
      stopped: null,
    };
    // Counted at once, so that nothing makes the builder again under this build.
    const builder = await this.ensure(order, platform, accounts, ctx, (footing) => {
      run.footing = footing;
      this.running.add(run);
      this.noteTogether();
    });
    void this.watch();
    try {
      return await work(builder, {
        log: (line) => ctx.log(line),
        signal: AbortSignal.any([ctx.signal, run.stopping.signal]),
      });
    } catch (error) {
      const together = this.running.size > 1 || performance.now() - run.besideAt < TOGETHER_MS;
      ctx.signal.throwIfAborted();
      if (run.stopped === null) {
        // One that fills the disk between two looks fails by itself.
        const free = await this.free(ctx.signal);
        if (free !== null && free < ROOM_TO_GO_ON) {
          this.stopAll(free);
        }
      }
      over();
      throw run.stopped === null
        ? ((await this.mishap(run, together, error)) ?? error)
        : await this.clear(run.stopped, ctx);
    } finally {
      over();
      this.noteTogether();
      this.running.delete(run);
      if (this.running.size === 0) {
        for (const go of [...this.waiting]) {
          go();
        }
      }
    }
  }

  /** Has each build under way remember that it was not the only one. */
  private noteTogether(): void {
    if (this.running.size > 1) {
      for (const run of this.running) {
        run.besideAt = performance.now();
      }
    }
  }

  /**
   * What a build that failed ran into, when it is not in the image: a builder that stopped under it, or too
   * little memory for several builds at a time. A step says little of the latter, `exit code: 1` when only a
   * program it had started was ended: the kernel keeps count. Null when the failure is as it was told.
   */
  private async mishap({ footing }: Run, together: boolean, error: unknown): Promise<AppError | null> {
    const container = await this.deps.docker.inspectPlainContainer(BUILDER_CONTAINER).catch(() => undefined);
    const same = container?.state === "running" && container.startedAt === footing.startedAt;
    if (container !== undefined && !same) {
      return builderStopped();
    }
    const { code, params } = problemOf(error);
    if (code !== "build_out_of_memory" && (code !== "build_failed" || params?.exitCode === undefined)) {
      return null;
    }
    const kills = await this.kills();
    const starved = kills !== null && footing.kills !== null && kills > footing.kills;
    if (code !== "build_out_of_memory" && !starved) {
      return null;
    }
    return together
      ? failure(
          "build_memory_shared",
          "The builds under way together took all the memory that this server's builder has for them. Each one that this ended is done again with nothing beside it.",
        )
      : failure("build_out_of_memory", OUT_OF_MEMORY, params);
  }

  /** How many programs of its steps the kernel ended since the builder started. Null when it can't be told. */
  private async kills(): Promise<number | null> {
    try {
      const { exitCode, tail } = await this.docker(
        ["exec", BUILDER_CONTAINER, "cat", `${STEPS}/memory.events`],
        this.folder,
        {},
        { timeoutMs: LOOK_TIMEOUT_MS },
      );
      return exitCode === 0 ? killsIn(tail) : null;
    } catch {
      return null;
    }
  }

  /** Throws when a build can't begin, once the cache has given back what it could. */
  async assertRoom(ctx: WorkContext): Promise<void> {
    // One that is stopped can't say what is left of a disk of its own.
    await this.lane.run(
      ctx.signal,
      () => ctx.log("Waiting for this server's builder"),
      () => this.wake(ctx),
    );
    const free = await this.makeRoom(ctx.signal);
    if (free !== null && free < ROOM_TO_BEGIN) {
      throw diskLow(free);
    }
  }

  /**
   * What is free on the disk builds write to. Without an answer it is taken for the one the code is on, as
   * it nearly always is. Null when neither can be told, which stops nobody.
   */
  private async free(signal?: AbortSignal): Promise<number | null> {
    const free = (await this.freeForLayers(signal)) ?? (await freeForCode(this.deps));
    signal?.throwIfAborted();
    return free;
  }

  /** Asked of the builder, whose data may be on a disk of its own, or of Docker before there is a builder. */
  private async freeForLayers(signal?: AbortSignal): Promise<number | null> {
    try {
      if (await this.isThere()) {
        const { exitCode, tail } = await this.docker(
          ["exec", BUILDER_CONTAINER, "df", "-k", "-P", BUILDER_DATA],
          this.folder,
          { signal },
          { timeoutMs: LOOK_TIMEOUT_MS },
        );
        const disk = exitCode === 0 ? parseDiskFree(tail.join("\n")) : null;
        if (disk !== null) {
          return disk.freeBytes;
        }
      }
      return (await readDockerDisk(this.deps, signal))?.freeBytes ?? null;
    } catch {
      return null;
    }
  }

  /** What is free once the cache has given back what it can, when there is not enough to begin a build. */
  async makeRoom(signal: AbortSignal, tries = 1): Promise<number | null> {
    for (let left = tries; ; left -= 1) {
      const free = await this.free(signal);
      if (free === null || free >= ROOM_TO_BEGIN || left === 0 || !(await this.isThere())) {
        return free;
      }
      await this.empty();
      await sleep(this.lookMs, undefined, { signal });
    }
  }

  /** One look after the other for as long as something is built. What is kept goes before what is built. */
  private async watch(): Promise<void> {
    if (this.watching) {
      return;
    }
    this.watching = true;
    let looks = LOOKS_BETWEEN_CLEANINGS;
    while (this.running.size > 0) {
      await sleep(this.lookMs, undefined, { ref: false });
      const free = this.running.size === 0 ? null : await this.free();
      looks += 1;
      if (free !== null && free < ROOM_TO_GO_ON) {
        this.stopAll(free);
      } else if (free !== null && free < ROOM_TO_BEGIN && looks > LOOKS_BETWEEN_CLEANINGS) {
        looks = 0;
        void this.empty();
      }
    }
    this.watching = false;
  }

  /** Nobody can tell which of several builds took the room: they all stop. */
  private stopAll(free: number): void {
    const runs = [...this.running].filter(({ stopped }) => stopped === null);
    for (const run of runs) {
      run.stopped = { free, runs };
      run.stopping.abort(new DOMException("The server's disk is nearly full.", "AbortError"));
    }
  }

  /** Gives back what builds that had to stop took, and says what became of them. */
  private async clear({ free: left, runs }: Stop, ctx: WorkContext): Promise<Error> {
    ctx.log(
      `Only ${formatSize(left)} are left on this server's disk: stopping, and giving back what was taken`,
    );
    await Promise.all(runs.map(({ over }) => over));
    const free = await this.makeRoom(ctx.signal, ROOM_TRIES);
    if (free !== null && free < ROOM_TO_BEGIN) {
      return diskLow(free);
    }
    return runs.length === 1
      ? failure(
          "build_disk_full",
          `The build left only ${formatSize(left)} free on the server's disk, and was stopped: none goes on with less than ${formatSize(ROOM_TO_GO_ON)}.`,
        )
      : failure(
          "build_disk_shared",
          `${runs.length} builds together left only ${formatSize(left)} free on the server's disk, and were stopped. Each is done again with nothing beside it.`,
          { builds: runs.length },
        );
  }

  /** Asks BuildKit itself, inside its container: unlike `docker buildx`, that needs nothing on the disk. */
  private buildctl(args: readonly string[], signal?: AbortSignal): Promise<ToolResult> {
    return this.docker(["exec", BUILDER_CONTAINER, "buildctl", ...args], this.folder, { signal });
  }

  /** What the cache would give back. Null without a builder, or one that doesn't say. */
  async cacheBytes(signal?: AbortSignal): Promise<number | null> {
    if (!(await this.isThere())) {
      return null;
    }
    const { exitCode, tail } = await this.buildctl(["du"], signal);
    return exitCode === 0 ? reclaimableBytes(tail) : null;
  }

  /** Throws away all the builder keeps between builds. What a build under way uses stays. */
  empty(): Promise<void> {
    this.emptying ??= this.discard()
      .catch((error: unknown) => {
        this.deps.logger.warn({ err: error }, "Could not empty the cache of the image builder");
      })
      .finally(() => {
        this.emptying = null;
      });
    return this.emptying;
  }

  /** The same for somebody who asked for it, and hears why it could not be done. */
  async discard(): Promise<void> {
    if (!(await this.isThere())) {
      return;
    }
    const { exitCode, tail } = await this.buildctl(["prune", "--all"]);
    if (exitCode !== 0) {
      throw new Error(lastLine(tail));
    }
  }

  /** Makes the builder again, its cache aside, and times what it builds for each processor. */
  prepare(
    order: BuilderOrder,
    accounts: readonly BuildRegistryAccount[],
    ctx: WorkContext,
  ): Promise<PreparedBuilder> {
    return this.alone(ctx, () => this.make(order, accounts, ctx));
  }

  /** Takes the builder away, with all it kept. */
  remove(ctx: WorkContext): Promise<void> {
    return this.alone(ctx, async () => {
      await this.withDockerConfig([], async (config) => {
        await this.takeAway(config, ctx, false);
      });
      await rm(this.folder, { recursive: true, force: true });
      ctx.log("Took the builder away, and what it kept on this server's disk");
    });
  }

  private async withDockerConfig<T>(
    accounts: readonly BuildRegistryAccount[],
    work: (dockerConfig: string, folder: string) => Promise<T>,
  ): Promise<T> {
    const parent = join(this.deps.config.dataDir, "tmp");
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const folder = await mkdtemp(join(parent, "image-builder-"));
    try {
      const config = join(folder, "docker-config");
      await writeBuildDockerConfig(
        config,
        dockerCliEnv(this.deps).HOME ?? this.deps.config.dataDir,
        accounts,
      );
      return await work(config, folder);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  private docker(
    args: readonly string[],
    dockerConfig: string,
    { signal }: { signal?: AbortSignal },
    options: { onLine?: (line: string) => void; timeoutMs?: number } = {},
  ): Promise<ToolResult> {
    return this.deps.tools.run({
      command: "docker",
      args,
      env: this.env(dockerConfig),
      signal,
      timeoutMs: options.timeoutMs ?? COMMAND_TIMEOUT_MS,
      onLine: options.onLine,
    });
  }

  private async takeAway(dockerConfig: string, ctx: WorkContext, keepCache: boolean): Promise<void> {
    // Fails when there is nothing by that name, which is as well. What matters is looked at just below.
    await this.docker(["buildx", "rm", ...(keepCache ? ["--keep-state"] : []), BUILDER], dockerConfig, ctx);
    if (await this.isThere()) {
      const { exitCode, tail } = await this.docker(["rm", "--force", BUILDER_CONTAINER], dockerConfig, ctx);
      if (exitCode !== 0) {
        const reason = lastLine(tail);
        throw failure("builder_failed", `The builder there was could not be removed: ${reason}`, { reason });
      }
    }
    if (!keepCache) {
      await this.docker(["volume", "rm", "--force", BUILDER_VOLUME], dockerConfig, ctx);
    }
  }

  private async make(
    order: BuilderOrder,
    accounts: readonly BuildRegistryAccount[],
    ctx: WorkContext,
  ): Promise<PreparedBuilder> {
    const { cpus, memoryMb, cacheGb, mirror } = order;
    const server = await this.deps.docker.engineInfo();
    const mostMb = mostMemoryMb(server.memoryBytes);
    if (cpus > server.cores || memoryMb > mostMb) {
      throw failure(
        "builder_too_large",
        `The builder would take ${cpus} cores and ${memoryMb} MB of memory, and this server can give it ${server.cores} and ${mostMb} MB: the rest is for what it runs.`,
        { cores: server.cores, memoryMb: mostMb },
      );
    }
    await mkdir(this.folder, { recursive: true, mode: 0o700 });
    await rm(this.stateFile, { force: true });
    return this.withDockerConfig(accounts, async (dockerConfig, folder) => {
      await assertCliFeature(
        this.deps.docker,
        { tools: this.deps.tools, env: this.env(dockerConfig) },
        "buildx",
      );
      ctx.log(
        `Starting a builder with ${cpus} cores, ${memoryMb} MB of memory and ${cacheGb} GB of cache: BuildKit ${BUILDKIT_VERSION}${mirror === null ? "" : `, which asks ${mirror} before Docker Hub`}`,
      );
      await this.takeAway(dockerConfig, ctx, true);
      const config = join(folder, "buildkitd.toml");
      await writeFile(config, builderConfig(order), { mode: 0o600 });
      const options = {
        image: BUILDKIT_IMAGE,
        memory: `${memoryMb}m`,
        // The same again: a build that needs more fails, and doesn't push the server's services into swap.
        "memory-swap": `${memoryMb}m`,
        "cpu-period": String(CPU_PERIOD_US),
        "cpu-quota": String(Math.round(cpus * CPU_PERIOD_US)),
        "cpu-shares": String(CPU_SHARES),
      };
      const { exitCode, tail } = await this.docker(
        [
          "buildx",
          "create",
          "--name",
          BUILDER,
          "--driver",
          "docker-container",
          ...Object.entries(options).flatMap(([name, value]) => ["--driver-opt", `${name}=${value}`]),
          "--buildkitd-config",
          config,
          "--bootstrap",
        ],
        dockerConfig,
        ctx,
        { onLine: ctx.log },
      );
      const container = await this.deps.docker.inspectPlainContainer(BUILDER_CONTAINER);
      if (exitCode !== 0 || container === null) {
        const reason = lastLine(tail);
        throw failure("builder_failed", `This server's builder did not start: ${reason}`, { reason });
      }
      // Not something its driver can be asked for. The container keeps it when it starts again.
      const limited = await this.docker(
        ["update", `--pids-limit=${PROCESSES}`, BUILDER_CONTAINER],
        dockerConfig,
        ctx,
      );
      if (limited.exitCode !== 0) {
        const reason = lastLine(limited.tail);
        throw failure("builder_failed", `This server's builder could not be limited: ${reason}`, { reason });
      }
      const speed = join(folder, "speed");
      await mkdir(speed);
      await writeFile(join(speed, "Dockerfile"), SPEED_DOCKERFILE);
      const { platforms, emulated } = await this.chooseWays(speed, dockerConfig, ctx);
      const prepared = { engine: BUILDKIT_VERSION, platforms };
      await this.writeState({ signature: signatureOf(order), container: container.id, prepared, emulated });
      return prepared;
    });
  }

  /** How long the same small piece of work takes in a build for a processor. Null when it can't be told. */
  private async time(
    platform: ImagePlatform,
    folder: string,
    dockerConfig: string,
    ctx: WorkContext,
  ): Promise<number | null> {
    let ms: number | null = null;
    try {
      const { exitCode } = await this.docker(
        [
          "buildx",
          "build",
          `--builder=${BUILDER}`,
          "--progress=plain",
          `--platform=${platform}`,
          "--no-cache",
          "--provenance=false",
          "--output=type=cacheonly",
          "--",
          folder,
        ],
        dockerConfig,
        ctx,
        {
          timeoutMs: SPEED_TIMEOUT_MS,
          onLine: (line) => {
            const [, from, to] =
              new RegExp(`\\d ${SPEED_MARK} (\\d+\\.\\d+) (\\d+\\.\\d+)\\s*$`).exec(line) ?? [];
            if (from !== undefined && to !== undefined) {
              ms = Math.round((Number(to) - Number(from)) * 1000);
            }
          },
        },
      );
      return exitCode === 0 ? ms : null;
    } catch (error) {
      if (error instanceof ToolTimeoutError) {
        return null;
      }
      throw error;
    }
  }

  private async move(from: string, to: string, dockerConfig: string, ctx: WorkContext): Promise<boolean> {
    const { exitCode } = await this.docker(["exec", BUILDER_CONTAINER, "mv", from, to], dockerConfig, ctx);
    return exitCode === 0;
  }

  /**
   * BuildKit runs what is made for another processor through an emulator it comes with, even on a server
   * whose own is several times faster. Which one is faster is measured, never guessed: the builder's is put
   * out of its sight only where the server's was found to work and to win.
   */
  private async chooseWays(
    folder: string,
    dockerConfig: string,
    ctx: WorkContext,
  ): Promise<{ platforms: ImageBuilderPlatform[]; emulated: Processor[] }> {
    const emulators = emulatorsOf(this.deps);
    const own = await emulators.own();
    const platforms: ImageBuilderPlatform[] = [];
    const emulated: Processor[] = [];
    for (const platform of imagePlatforms) {
      const processor = processorOf(platform) ?? own;
      const first = await this.time(platform, folder, dockerConfig, ctx);
      if (processor === own) {
        platforms.push({ platform, way: "own", ownMs: first, kernelMs: null, bundledMs: null });
        continue;
      }
      let kernelMs: number | null = null;
      let way: ImageBuilderPlatform["way"] = "bundled";
      if ((await emulators.runs(processor)) === true) {
        emulated.push(processor);
        const file = emulatorFile(processor);
        const aside = asideFile(processor);
        if (await this.move(file, aside, dockerConfig, ctx)) {
          kernelMs = await this.time(platform, folder, dockerConfig, ctx);
          if (kernelMs !== null && (first === null || kernelMs < first * WORTH_IT)) {
            way = "kernel";
          } else if (!(await this.move(aside, file, dockerConfig, ctx))) {
            throw failure("builder_failed", "The builder's own emulator could not be put back.");
          }
        }
      }
      platforms.push({ platform, way, ownMs: null, kernelMs, bundledMs: first });
      ctx.log(this.describe(processor, { way, kernelMs, bundledMs: first }));
    }
    return { platforms, emulated };
  }

  private describe(
    processor: Processor,
    { way, kernelMs, bundledMs }: Pick<ImageBuilderPlatform, "way" | "kernelMs" | "bundledMs">,
  ): string {
    const times = [
      ...(bundledMs === null ? [] : [`${seconds(bundledMs)} with the builder's emulator`]),
      ...(kernelMs === null ? [] : [`${seconds(kernelMs)} with this server's`]),
    ];
    const measured =
      times.length === 0 ? "could not be timed" : `the same calculation takes ${times.join(", ")}`;
    return `For ${processorName(processor)} processors, ${measured}: using ${way === "kernel" ? "this server's" : "the builder's"}`;
  }
}

const known = new WeakMap<AppDeps, LocalBuilder>();

export function builderOf(deps: AppDeps): LocalBuilder {
  const builder = known.get(deps) ?? new LocalBuilder(deps);
  known.set(deps, builder);
  return builder;
}
