import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { AppDeps } from "../../core/context";
import { listServiceRecords } from "../services/repo";
import { smallestProgram } from "./elf";
import { type Processor, processorName, processorOf } from "./kinds";

/**
 * QEMU, as Docker's own documentation has it installed: a container that hands it to the kernel, which from
 * then on gives it the programs of another processor, in every container. By its digest, since it runs with
 * every right over the server.
 */
export const EMULATOR_IMAGE =
  "docker.io/tonistiigi/binfmt:qemu-v10.2.3@sha256:400a4873b838d1b89194d982c45e5fb3cda4593fbfd7e08a02e76b03b21166f0";
const INSTALLER = "/usr/bin/binfmt";

/** The kernel forgets its emulators when the server starts again, and when what keeps its list does. */
const LOOK_EVERY_MS = 60_000;
/** After a look that failed, as when Docker isn't up yet on a server that just started. Doubled each time. */
const AGAIN_AFTER_MS = 10_000;
const PROGRAM_TIMEOUT_MS = 20_000;
/** While another program of the panel starts, a file it still holds open for writing can't be run. */
const BUSY_ATTEMPTS = 10;

/** Whether a file runs, and ends well. */
const runsWell = (file: string): Promise<boolean | "busy"> =>
  new Promise((resolve) => {
    execFile(file, [], { timeout: PROGRAM_TIMEOUT_MS, env: {} }, (error) => {
      resolve(error === null ? true : (error as NodeJS.ErrnoException).code === "ETXTBSY" ? "busy" : false);
    });
  });

/** Runs the smallest program there is for a processor, from a folder. */
async function runsFrom(folder: string, processor: Processor): Promise<boolean> {
  const own = await mkdtemp(join(folder, "opsifier-processor-"));
  try {
    const file = join(own, processor);
    await writeFile(file, smallestProgram(processor), { mode: 0o700 });
    for (let attempt = 0; attempt < BUSY_ATTEMPTS; attempt += 1) {
      const answer = await runsWell(file);
      if (answer !== "busy") {
        return answer;
      }
      await sleep(50);
    }
    return false;
  } finally {
    await rm(own, { recursive: true, force: true });
  }
}

/** What the panel needs of an Action to say what it does and to stop with it. */
export interface Told {
  signal?: AbortSignal;
  log: (line: string) => void;
}

/**
 * Which programs this server can run: those made for its own processor, and those of another through an
 * emulator, which the panel installs the first time a service needs one and puts back whenever the server
 * has lost it.
 */
export class Emulators {
  /** Asked once: a server's processor doesn't change under it. */
  private asked: Promise<Processor> | undefined;

  /** The processor this server has. */
  own(): Promise<Processor> {
    this.asked ??= this.deps.docker.engineInfo().then(
      ({ architecture }) => processorOf(architecture) ?? processorOf(process.arch) ?? "amd64",
      (error: unknown) => {
        this.asked = undefined;
        throw error;
      },
    );
    return this.asked;
  }

  /**
   * Whether programs made for a processor run here. The kernel is the same for every container, so what runs
   * in the panel's runs in all of them. Null when nothing the panel writes can be run, whatever it is made
   * for: that says nothing of the processor. This and what installs an emulator are replaced in tests.
   */
  runs = async (processor: Processor): Promise<boolean | null> => {
    const own = await this.own();
    if (processor === own) {
      return true;
    }
    for (const folder of [tmpdir(), this.deps.config.dataDir]) {
      if (await runsFrom(folder, own).catch(() => false)) {
        return runsFrom(folder, processor);
      }
    }
    return null;
  };
  install = async (processor: Processor, signal?: AbortSignal): Promise<string> => {
    const { stderr } = await this.deps.docker.runHelper({
      image: EMULATOR_IMAGE,
      command: [INSTALLER, "--install", processor],
      privileged: true,
      signal,
    });
    return stderr.trim();
  };

  private readonly installing = new Map<Processor, Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private again: NodeJS.Timeout | undefined;
  private failures = 0;
  private stopped = false;

  constructor(private readonly deps: AppDeps) {
    if (deps.docker.kind === "fake") {
      // Nothing simulated runs, on whichever processor the panel does.
      const ready = new Set<Processor>();
      this.runs = async (processor) => processor === (await this.own()) || ready.has(processor);
      const { install } = this;
      this.install = async (processor, signal) => {
        const said = await install(processor, signal);
        ready.add(processor);
        return said;
      };
    }
  }

  /** Sees to it that programs made for a processor run here. Rejects, in plain words, when they can't. */
  async prepare(processor: Processor, { signal, log }: Told): Promise<void> {
    if (await this.runs(processor)) {
      return;
    }
    log(`Installing an emulator for ${processorName(processor)} programs on this server: ${EMULATOR_IMAGE}`);
    let work = this.installing.get(processor);
    if (work === undefined) {
      work = this.installAndCheck(processor).finally(() => this.installing.delete(processor));
      this.installing.set(processor, work);
    }
    // Others may be waiting for it: whoever gives up only stops waiting.
    await (signal === undefined ? work : Promise.race([work, aborted(signal)]));
  }

  private async installAndCheck(processor: Processor): Promise<void> {
    const reason = await this.install(processor).then(
      (said) => said,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    if ((await this.runs(processor)) === false) {
      const last = reason.split("\n").at(-1)?.trim() ?? "";
      throw new Error(
        `This server could not be given an emulator for ${processorName(processor)} programs${last === "" ? "" : `: ${last}`}`,
      );
    }
  }

  /** The processors of what this server runs through an emulator, as its deployments noted them. */
  private needed(): Processor[] {
    const noted = listServiceRecords(this.deps.db).flatMap(
      ({ deployed }) => processorOf(deployed?.madeFor) ?? [],
    );
    return [...new Set(noted)];
  }

  /** Puts back what the server has lost. Its services are started over by Docker until they find it there. */
  async look(): Promise<void> {
    for (const processor of this.needed()) {
      if ((await this.runs(processor)) === false) {
        await this.prepare(processor, { log: (line) => this.deps.logger.info(line) });
      }
    }
  }

  private readonly lookNow = (): void => {
    clearTimeout(this.again);
    this.look().then(
      () => {
        this.failures = 0;
      },
      (error: unknown) => {
        this.deps.logger.warn({ err: error }, "Could not put back an emulator this server's services need");
        const wait = AGAIN_AFTER_MS * 2 ** this.failures;
        this.failures += 1;
        if (!this.stopped && wait < LOOK_EVERY_MS) {
          this.again = setTimeout(this.lookNow, wait);
          this.again.unref();
        }
      },
    );
  };

  boot(): void {
    this.timer = setInterval(this.lookNow, LOOK_EVERY_MS);
    this.timer.unref();
    this.lookNow();
  }

  shutdown(): void {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.again);
  }
}

const aborted = (signal: AbortSignal): Promise<never> =>
  new Promise((_, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) {
      stop();
    } else {
      signal.addEventListener("abort", stop, { once: true });
    }
  });

const known = new WeakMap<AppDeps, Emulators>();

export function emulatorsOf(deps: AppDeps): Emulators {
  let emulators = known.get(deps);
  if (emulators === undefined) {
    emulators = new Emulators(deps);
    known.set(deps, emulators);
  }
  return emulators;
}
