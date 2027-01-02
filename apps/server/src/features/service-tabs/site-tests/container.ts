import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BOX_RUN_AS } from "@opsifier/contract";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { type BindMount, bindMountOption } from "../../../core/docker/bind-mount";
import { HELPER_LABEL } from "../../../core/docker/driver";
import { Lane } from "../../../core/lane";
import type { ToolResult } from "../../../core/tools";
import type { Redactor } from "../../../core/tools/redact";
import { runDocker } from "./docker";

const GIB = 1024 ** 3;
const MAX_MEMORY_BYTES = 3 * GIB;
const MIN_MEMORY_BYTES = GIB;
const MAX_CPUS = 2;

/** Where the container finds the scripts and what to do, and where it leaves what it found. */
const INPUT = "/input";
const OUTPUT = "/output";

const SCRIPTS = [
  "pages.mjs",
  "suite.mjs",
  "first-visit.mjs",
  "sign-in.mjs",
  "content-policy.mjs",
  "load.mjs",
] as const;
export type TestScript = (typeof SCRIPTS)[number];
/** What those bring along. */
const HELPERS = [
  "banner.mjs",
  "certificate.mjs",
  "one-time-code.mjs",
  "points.mjs",
  "reporter.mjs",
  "requests.mjs",
  "settle.mjs",
  "trackers.mjs",
  "visitor.mjs",
] as const;

/** Next to this file in the sources, and next to the bundle once built. Read when first needed. */
const readScript = (name: string): Promise<string> =>
  readFile(new URL(`./runner/${name}`, import.meta.url), "utf8");

/** The folders of one run. Nobody else on the server can enter the one they are in. */
export interface TestFolder {
  input: string;
  output: string;
}

/** Gives `work` a folder of its own, and takes it back however it ends. */
export async function withTestFolder<T>(deps: AppDeps, work: (folder: TestFolder) => Promise<T>): Promise<T> {
  const root = join(deps.config.dataDir, "tmp");
  await mkdir(root, { recursive: true });
  const folder = await mkdtemp(join(root, "tests-"));
  try {
    const input = join(folder, "input");
    await mkdir(input);
    for (const name of [...SCRIPTS, ...HELPERS]) {
      await writeFile(join(input, name), await readScript(name));
    }
    const output = join(folder, "output");
    await mkdir(output);
    // The tests run as another user than the panel's.
    await chmod(output, 0o777);
    return await work({ input, output });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

export interface TestContainer {
  image: string;
  script: TestScript;
  /** What the script is told, in a file only this container gets: it may hold passwords. */
  input: unknown;
  /** `--network` and what goes with it. */
  network: readonly string[];
  mounts?: readonly BindMount[];
  /** Nothing but its results can be written. A suite's own packages need more than that. */
  readOnly: boolean;
  timeoutMs: number;
  redact?: Redactor;
}

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(value, max));

/** Half of the server at most, and never so much that the sites it hosts would notice. */
async function limits(deps: AppDeps): Promise<string[]> {
  const { cores, memoryBytes } = await deps.docker.engineInfo();
  const memory = clamp(Math.floor(memoryBytes / 2), MIN_MEMORY_BYTES, MAX_MEMORY_BYTES);
  return [
    `--memory=${memory}`,
    `--memory-swap=${memory}`,
    `--cpus=${clamp(cores, 1, MAX_CPUS)}`,
    "--pids-limit=1024",
    "--shm-size=256m",
  ];
}

/**
 * Pages are written by whoever wrote the site, and a suite is a program of the project's: neither ever
 * runs in the panel. Each run gets a throwaway container, as a user without rights, with no Docker
 * socket, no capabilities and no way to gain privileges, and is given nothing of the server but the
 * folders it needs.
 */
export async function runTestContainer(
  deps: AppDeps,
  ctx: ActionContext,
  folder: TestFolder,
  { image, script, input, network, mounts = [], readOnly, timeoutMs, redact }: TestContainer,
): Promise<ToolResult> {
  await writeFile(join(folder.input, "input.json"), JSON.stringify(input));
  const container = `opsifier-tests-${randomBytes(6).toString("hex")}`;
  return runDocker(deps, ctx, {
    args: [
      "run",
      "--rm",
      "--init",
      // This server built it. Should a cleanup have taken it since, nobody else's image of that name will do.
      "--pull=never",
      `--name=${container}`,
      `--label=${HELPER_LABEL}=true`,
      ...network,
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--no-healthcheck",
      ...(await limits(deps)),
      `--user=${BOX_RUN_AS.uid}:${BOX_RUN_AS.gid}`,
      ...(readOnly ? ["--read-only", "--tmpfs=/tmp:rw,nosuid,nodev,size=1g"] : []),
      bindMountOption({ source: folder.input, target: INPUT, readOnly: true }),
      bindMountOption({ source: folder.output, target: OUTPUT }),
      ...mounts.map(bindMountOption),
      "--workdir=/tmp",
      "--env=HOME=/tmp",
      "--entrypoint=node",
      image,
      `${INPUT}/${script}`,
      `${INPUT}/input.json`,
      OUTPUT,
    ],
    timeoutMs,
    container,
    redact,
  });
}

const lanes = new Map<string, Lane>();

function laneOf(key: string): Lane {
  const lane = lanes.get(key) ?? new Lane();
  lanes.set(key, lane);
  return lane;
}

/** One run at a time on a panel: a browser is the heaviest thing a server without a screen can be asked for. */
export const testLane = ({ config }: Pick<AppDeps, "config">): Lane => laneOf(config.dataDir);

/**
 * For what visitors wait for, such as whether a version that was just put in place stays: beside whatever
 * suite runs, which can take half an hour, and still one at a time.
 */
export const urgentLane = ({ config }: Pick<AppDeps, "config">): Lane => laneOf(`${config.dataDir} urgent`);

/** For what programs check in their sandboxes: they can ask all day, and nobody else waits behind them. */
export const sandboxLane = ({ config }: Pick<AppDeps, "config">): Lane =>
  laneOf(`${config.dataDir} sandboxes`);
