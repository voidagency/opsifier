import { randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { HELPER_LABEL } from "../../../core/docker/driver";
import { type ToolResult, ToolTimeoutError } from "../../../core/tools";
import { formatSize, helperImage, readPanelDisk } from "../../server/disk";
import { dockerCliEnv } from "../source/build/environment";
import { simulatedReport } from "./simulated";
import { type ParsedTrivyReport, parseTrivyReport } from "./trivy-report";

/** The scanner in the panel's image, pinned like every other program in it. The Dockerfile says the same. */
export const TRIVY_VERSION = "0.77.0";

/** Where Trivy fetches its database when nothing else is configured, in the order it tries them. */
export const DEFAULT_DATABASE_REPOSITORIES = [
  "mirror.gcr.io/aquasec/trivy-db:2",
  "ghcr.io/aquasecurity/trivy-db:2",
] as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** A download of about 160 MB, and the 2 GB it unpacks into, with room to spare. */
const DATABASE_ROOM_BYTES = 3 * GIB;
/** On top of the image itself, while it is exported. */
const EXPORT_MARGIN_BYTES = 256 * MIB;
const DATABASE_TIMEOUT_MS = 15 * MINUTE_MS;
const EXPORT_TIMEOUT_MS = 30 * MINUTE_MS;
const SCAN_TIMEOUT_MS = 30 * MINUTE_MS;
/** A report this large would not fit in the panel's memory comfortably, and no real image comes near. */
const MAX_REPORT_BYTES = 256 * MIB;

/** Java archives need a database of their own, a download of about a gigabyte, so they are left out. */
const JAVA_ARCHIVES = ["**/*.jar", "**/*.war", "**/*.ear", "**/*.par"] as const;

/** Stands in for the panel's image when the fake driver simulates everything anyway. */
const SIMULATED_HELPER = "opsifier/panel:simulated";

/** Marks the folder as a cache, so backup tools that honor the convention leave it out. */
const CACHEDIR_TAG = [
  "Signature: 8a477f597d28d172789f06886806bc55",
  "# The vulnerability scanner's database, downloaded again whenever it is missing.",
  "",
].join("\n");

/** Where the scanner's database is kept: outside `tmp`, so it survives restarts, and never backed up. */
export const scannerDir = (deps: Pick<AppDeps, "config">): string => join(deps.config.dataDir, "scanner");

const cacheDirOf = (deps: Pick<AppDeps, "config">): string => join(scannerDir(deps), "trivy");

const databaseDir = (deps: Pick<AppDeps, "config">): string => join(cacheDirOf(deps), "db");

/** The repositories to fetch the database from, as configured, or Trivy's own. */
export function databaseRepositories(deps: Pick<AppDeps, "config">): string[] {
  const configured = (deps.config.trivyDbRepository ?? "")
    .split(",")
    .map((repository) => repository.trim())
    .filter((repository) => repository !== "");
  return configured.length > 0 ? configured : [...DEFAULT_DATABASE_REPOSITORIES];
}

export interface DatabaseState {
  /** When the database was built. */
  updatedAt: Date | null;
  /** When this server last fetched it. */
  downloadedAt: Date | null;
}

const metadata = z.object({
  UpdatedAt: z.string().optional().catch(undefined),
  DownloadedAt: z.string().optional().catch(undefined),
});

/** Trivy writes the year 1 for a date it never set. */
const dateOf = (value: string | undefined): Date | null => {
  const date = value === undefined ? null : new Date(value);
  return date !== null && Number.isFinite(date.getTime()) && date.getTime() > 0 ? date : null;
};

export async function readDatabaseState(deps: Pick<AppDeps, "config">): Promise<DatabaseState | null> {
  try {
    const raw = await readFile(join(databaseDir(deps), "metadata.json"), "utf8");
    const parsed = metadata.parse(JSON.parse(raw));
    return { updatedAt: dateOf(parsed.UpdatedAt), downloadedAt: dateOf(parsed.DownloadedAt) };
  } catch {
    return null;
  }
}

/**
 * One scan at a time on a panel: each reads a whole image and the database, and a database being
 * refreshed must not be read halfway. A scan that is cancelled while it waits leaves its place at once.
 */
class Lane {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  async run<T>(signal: AbortSignal, onWait: () => void, work: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release = (): void => undefined;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tail = previous.then(() => mine);
    if (this.pending > 0) {
      onWait();
    }
    this.pending += 1;
    try {
      await untilDone(previous, signal);
      return await work();
    } finally {
      this.pending -= 1;
      release();
    }
  }
}

function untilDone(previous: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const stop = (): void => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    void previous.then(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    });
  });
}

const lanes = new Map<string, Lane>();

function laneFor(dir: string): Lane {
  let lane = lanes.get(dir);
  if (lane === undefined) {
    lane = new Lane();
    lanes.set(dir, lane);
  }
  return lane;
}

interface GivenFolder {
  path: string;
  readOnly?: boolean;
}

/** Docker reads `--mount` as one line of CSV: each field quoted, a comma in a path can't start another. */
const csvField = (field: string): string => `"${field.replaceAll('"', '""')}"`;

// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters to refuse
const CONTROL = /[\u0000-\u001f\u007f]/;

function bindMount({ path, readOnly }: GivenFolder): string {
  if (CONTROL.test(path)) {
    throw new Error("A folder given to the scanner has a control character in its path.");
  }
  return `--mount=${[
    "type=bind",
    `source=${path}`,
    `target=${path}`,
    ...(readOnly === true ? ["readonly"] : []),
  ]
    .map(csvField)
    .join(",")}`;
}

/** What the scanner reads from its environment when it fetches its database: the panel's proxy. */
const PROXY_NAMES = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];

/**
 * An image is made by whoever published it, and the scanner reads every file of it. So the scanner
 * never runs in the panel: it runs in a throwaway container of the panel's own image, with no Docker
 * socket, no capabilities, no way to gain privileges, a read-only root, and only the folders it needs,
 * at the same paths. Reading an image, it has no network either: only fetching the database has.
 */
function scannerRun(options: {
  container: string;
  image: string;
  network: boolean;
  folders: readonly GivenFolder[];
  workDir: string;
  tmpDir: string;
  args: readonly string[];
}): string[] {
  return [
    "run",
    "--rm",
    `--name=${options.container}`,
    `--label=${HELPER_LABEL}=true`,
    ...(options.network ? [] : ["--network=none"]),
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--no-healthcheck",
    "--read-only",
    ...options.folders.map(bindMount),
    `--workdir=${options.workDir}`,
    `--env=TMPDIR=${options.tmpDir}`,
    ...(options.network ? PROXY_NAMES.map((name) => `--env=${name}`) : []),
    "--entrypoint=trivy",
    options.image,
    ...options.args,
  ];
}

/** Stopping the Docker CLI leaves the container it started running: it goes too. */
async function removeContainer(deps: AppDeps, container: string): Promise<void> {
  await deps.tools
    .run({
      command: "docker",
      args: ["rm", "--force", container],
      env: dockerCliEnv(deps),
      timeoutMs: 60_000,
    })
    .catch(() => undefined);
}

async function runDocker(
  deps: AppDeps,
  ctx: ActionContext,
  args: readonly string[],
  timeoutMs: number,
  container?: string,
): Promise<ToolResult> {
  try {
    return await deps.tools.run({
      command: "docker",
      args,
      env: dockerCliEnv(deps),
      signal: ctx.signal,
      timeoutMs,
      onLine: ctx.log,
    });
  } catch (error) {
    if (container !== undefined) {
      await removeContainer(deps, container);
    }
    if (error instanceof ToolTimeoutError) {
      throw new Error(`This step ran out of time after ${Math.round(timeoutMs / MINUTE_MS)} minutes.`);
    }
    throw error;
  }
}

/** How Trivy starts its last words: the time, the level, and a title that adds nothing. */
const FATAL = /^(?:\S+\s+)?FATAL\s+(?:Fatal error\s+)?/;

/** Why a program stopped, for an error message: what Trivy says of it, or else the end of the output. */
function lastWords(tail: readonly string[]): string {
  const lines = tail.map((line) => line.trim()).filter((line) => line !== "");
  const fatal = lines.findLastIndex((line) => FATAL.test(line));
  return (fatal === -1 ? lines.slice(-4) : lines.slice(fatal)).join(" ").replace(FATAL, "");
}

/** The Docker CLI's code for a container whose program was not found. */
const NOT_FOUND_EXIT = 127;

function failure(step: string, result: ToolResult): Error {
  if (
    result.exitCode === NOT_FOUND_EXIT ||
    result.tail.some((line) => /executable file not found/i.test(line))
  ) {
    return new Error(
      `The panel's image has no vulnerability scanner. Update the panel to a version that has one, then try again.`,
    );
  }
  return new Error(`${step} stopped with exit code ${result.exitCode}. ${lastWords(result.tail)}`.trim());
}

async function requireRoom(deps: AppDeps, bytes: number, purpose: string): Promise<void> {
  const disk = await readPanelDisk(deps);
  if (disk !== null && disk.freeBytes < bytes) {
    throw new Error(
      `There is not enough free space to ${purpose}: it needs ${formatSize(bytes)}, and ${formatSize(disk.freeBytes)} are free.`,
    );
  }
}

const sizeOf = (path: string): Promise<number> =>
  stat(path).then(
    ({ size }) => size,
    () => 0,
  );

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

const describeDate = (date: Date | null): string => (date === null ? "an unknown date" : date.toISOString());

/**
 * A download cut short while it unpacks leaves up to 2 GB that nothing can read, and that nobody would
 * look for. The scanner describes a database once it is whole, so one without a description goes.
 */
async function removeHalfDatabase(deps: AppDeps): Promise<void> {
  if ((await readDatabaseState(deps)) === null) {
    await rm(databaseDir(deps), { recursive: true, force: true });
  }
}

/**
 * Fetches the database when this server has none, or one more than a day old. When that can't be done
 * and there is an older one, the scan goes on with it and says so.
 */
async function ensureDatabase(
  deps: AppDeps,
  ctx: ActionContext,
  helper: string,
  simulated: boolean,
): Promise<DatabaseState | null> {
  const cacheDir = cacheDirOf(deps);
  const current = await readDatabaseState(deps);
  const downloadedAt = current?.downloadedAt?.getTime();
  if (downloadedAt !== undefined && deps.now() - downloadedAt < DAY_MS) {
    ctx.log(`Using the vulnerability database built on ${describeDate(current?.updatedAt ?? null)}.`);
    return current;
  }
  await mkdir(cacheDir, { recursive: true });
  await writeFile(join(scannerDir(deps), "CACHEDIR.TAG"), CACHEDIR_TAG).catch(() => undefined);
  const repositories = databaseRepositories(deps);
  ctx.log(
    current === null
      ? `Downloading the vulnerability database from ${repositories.join(" or ")}. It is about 160 MB, takes 2 GB on the disk, and is kept for a day.`
      : "Refreshing the vulnerability database, which is more than a day old.",
  );
  const container = `opsifier-scan-db-${randomBytes(4).toString("hex")}`;
  const tmpDir = join(cacheDir, "tmp");
  await mkdir(tmpDir, { recursive: true });
  const args = scannerRun({
    container,
    image: helper,
    network: true,
    folders: [{ path: cacheDir }],
    workDir: cacheDir,
    tmpDir,
    args: [
      "image",
      "--download-db-only",
      "--no-progress",
      "--cache-dir",
      cacheDir,
      ...repositories.flatMap((repository) => ["--db-repository", repository]),
    ],
  });
  let result: ToolResult | null = null;
  let error: unknown = null;
  try {
    if (!simulated) {
      // A newer database is written over the one that is there.
      const replaced = await sizeOf(join(databaseDir(deps), "trivy.db"));
      await requireRoom(deps, DATABASE_ROOM_BYTES - replaced, "hold it");
    }
    result = await runDocker(deps, ctx, args, DATABASE_TIMEOUT_MS, container);
  } catch (caught) {
    if (ctx.signal.aborted) {
      throw caught;
    }
    error = caught;
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
    if (result?.exitCode !== 0) {
      await removeHalfDatabase(deps);
    }
  }
  const held = await readDatabaseState(deps);
  if (result !== null && result.exitCode === 0) {
    return held;
  }
  const reason = result === null ? String((error as Error | null)?.message ?? error) : lastWords(result.tail);
  if (held !== null) {
    ctx.log(
      `The database could not be refreshed (${reason}). This scan uses the one built on ${describeDate(held.updatedAt)}.`,
    );
    return held;
  }
  if (result !== null) {
    throw failure("Downloading the vulnerability database", result);
  }
  throw new Error(`The vulnerability database could not be downloaded. ${reason}`);
}

export interface ScanTarget {
  projectName: string;
  serviceName: string;
  /** The image as the service names it. */
  image: string;
  /** What to read: the image's ID, whatever its name points to since. */
  imageId: string;
}

export interface ScanOutcome {
  report: ParsedTrivyReport;
  database: DatabaseState | null;
  javaSkipped: boolean;
  simulated: boolean;
}

async function exportImage(
  deps: AppDeps,
  ctx: ActionContext,
  target: ScanTarget,
  archive: string,
  simulated: boolean,
): Promise<void> {
  const detail = await deps.docker.inspectImage(target.imageId).catch(() => null);
  if (detail === null && !simulated) {
    throw new Error(
      "The image is not on the server the panel runs on, so it can't be read. Deploy the service again, then scan it.",
    );
  }
  const size = detail?.sizeBytes ?? 0;
  if (!simulated) {
    await requireRoom(deps, size + EXPORT_MARGIN_BYTES, "export the image");
  }
  ctx.log(`Exporting ${target.image} (${target.imageId.slice(0, 19)}, ${formatSize(size)}) from Docker.`);
  const result = await runDocker(
    deps,
    ctx,
    ["save", `--output=${archive}`, target.imageId],
    EXPORT_TIMEOUT_MS,
  );
  if (result.exitCode !== 0) {
    throw failure("Exporting the image", result);
  }
}

async function readReport(path: string): Promise<string> {
  const { size } = await stat(path);
  if (size > MAX_REPORT_BYTES) {
    throw new Error(`The scanner's report is too large to read (${formatSize(size)}).`);
  }
  return readFile(path, "utf8");
}

const needsJavaDatabase = (tail: readonly string[]): boolean => tail.some((line) => /java db/i.test(line));

async function scanArchive(
  deps: AppDeps,
  ctx: ActionContext,
  input: { helper: string; workDir: string; archive: string; target: ScanTarget; simulated: boolean },
): Promise<{ report: ParsedTrivyReport; javaSkipped: boolean }> {
  const cacheDir = cacheDirOf(deps);
  const output = join(input.workDir, "report.json");
  const tmpDir = join(input.workDir, "tmp");
  await mkdir(tmpDir, { recursive: true });
  const container = `opsifier-${basename(input.workDir)}`;
  const attempt = (skipJava: boolean): Promise<ToolResult> =>
    runDocker(
      deps,
      ctx,
      scannerRun({
        container,
        image: input.helper,
        network: false,
        folders: [{ path: input.workDir }, { path: cacheDir, readOnly: true }],
        workDir: input.workDir,
        tmpDir,
        args: [
          "image",
          "--input",
          input.archive,
          "--cache-dir",
          cacheDir,
          "--cache-backend",
          "memory",
          "--skip-db-update",
          "--skip-java-db-update",
          "--offline-scan",
          "--scanners",
          "vuln",
          "--format",
          "json",
          "--output",
          output,
          "--no-progress",
          "--timeout",
          `${SCAN_TIMEOUT_MS / MINUTE_MS}m`,
          ...(skipJava ? JAVA_ARCHIVES.flatMap((pattern) => ["--skip-files", pattern]) : []),
        ],
      }),
      SCAN_TIMEOUT_MS,
      container,
    );

  let javaSkipped = false;
  let result = await attempt(false);
  if (result.exitCode !== 0 && needsJavaDatabase(result.tail)) {
    javaSkipped = true;
    ctx.log(
      "This image holds Java archives, which need a separate database of about 1 GB. Scanning it again without them.",
    );
    result = await attempt(true);
  }
  if (result.exitCode !== 0) {
    throw failure("The scanner", result);
  }
  if (input.simulated && !(await exists(output))) {
    await writeFile(output, simulatedReport(input.target.image, TRIVY_VERSION));
  }
  return { report: parseTrivyReport(await readReport(output)), javaSkipped };
}

/**
 * Reads the image a service runs and lists the known vulnerabilities of its packages: fetches the
 * database when needed, exports the image from Docker, and has Trivy read the export offline.
 */
export async function scanImage(deps: AppDeps, ctx: ActionContext, target: ScanTarget): Promise<ScanOutcome> {
  const simulated = deps.tools.kind === "fake";
  return laneFor(scannerDir(deps)).run(
    ctx.signal,
    () => ctx.log("Waiting for another scan on this panel to finish."),
    async () => {
      const helper = (await helperImage(deps)) ?? (simulated ? SIMULATED_HELPER : null);
      if (helper === null) {
        throw new Error(
          "The panel can't tell which image it runs from, so it has nowhere to run the scanner. Set OPSIFIER_HELPER_IMAGE.",
        );
      }
      if (simulated) {
        ctx.log("The fake driver is in use: nothing is downloaded or read, and the findings are made up.");
      }

      ctx.phase("scan-database");
      const database = await ensureDatabase(deps, ctx, helper, simulated);

      const tmpRoot = join(deps.config.dataDir, "tmp");
      await mkdir(tmpRoot, { recursive: true });
      const workDir = await mkdtemp(join(tmpRoot, "scan-"));
      try {
        ctx.phase("scan-export");
        const archive = join(workDir, "image.tar");
        await exportImage(deps, ctx, target, archive, simulated);
        ctx.phase("scan");
        ctx.log("Reading the image's packages and libraries, without network.");
        const { report, javaSkipped } = await scanArchive(deps, ctx, {
          helper,
          workDir,
          archive,
          target,
          simulated,
        });
        return { report, database, javaSkipped, simulated };
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );
}
