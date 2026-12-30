import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import {
  backupActionTypes,
  type SaveServerBackupRequest,
  type ServerBackupRun,
  type ServerBackupSaved,
  type ServerBackupSnapshots,
  type ServerBackupState,
  serverRestore,
} from "@opsifier/contract";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { openDatabase } from "../../core/db";
import { actions } from "../../core/db/schema";
import { AppError, badRequest, conflict } from "../../core/errors";
import { Redactor, ToolNotFoundError } from "../../core/tools";
import { findUnresolvedRestore } from "../backups/repo";
import { exportInstanceToFile } from "../backups/run";
import { isDatabaseRecord } from "../databases/service";
import { listRegistries } from "../registry/record";
import { keptImagesFolders } from "../retained-volumes/service";
import { helperImage } from "../server/disk";
import { isAnyActive, listServiceRecords, type ServiceRecord } from "../services/repo";
import { serviceDir } from "../services/service";
import { findProviderRow, listProviderRows, type ProviderRow } from "../storage-providers/repo";
import {
  destinationNotGiven,
  type ResticTarget,
  resticTargetFor,
  whyLost,
} from "../storage-providers/service";
import { getSetting, putSetting } from "../system/repo";
import { listStackVolumes, stageStackVolumes } from "./stack-volumes";

const SETTINGS_KEY = "server_backup";
const KEY_CONTEXT = "server-backup-key";
/** Where the repository lives on a destination, under its own prefix. */
export const REPOSITORY_FOLDER = "opsifier-server";
const TAG = "opsifier";
const RESTIC_TIMEOUT_MS = 12 * 60 * 60 * 1000;
const QUICK_TIMEOUT_MS = 2 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 7 * DAY_MS;
/** Refusals that say nothing of the backup itself, and are over in a moment: the next minute tries again. */
const PASSING: ReadonlySet<string> = new Set(["panel_updating", "panel_restarting"]);

const stored = z.object({
  enabled: z.boolean().default(false),
  providerId: z.string().nullable().default(null),
  time: z.string().default("02:30"),
  keepDaily: z.number().int().default(14),
  keepWeekly: z.number().int().default(8),
  keepMonthly: z.number().int().default(6),
  /** The restic password, sealed: the recovery key. */
  sealedKey: z.string().nullable().default(null),
  /** The repository that key opens. Another destination needs a repository, and a key, of its own. */
  repository: z.string().nullable().default(null),
  lastRun: z
    .object({
      actionId: z.string(),
      status: z.enum(["running", "succeeded", "failed"]),
      startedAt: z.string(),
      finishedAt: z.string().nullable(),
      snapshotId: z.string().nullable(),
      addedBytes: z.number().int().nullable(),
      processedBytes: z.number().int().nullable(),
      error: z.string().nullable(),
    })
    .nullable()
    .default(null),
  lastPruneAt: z.string().nullable().default(null),
  /** The restore that brought this server back, when it was. */
  restore: serverRestore.nullable().default(null),
});
type Stored = z.infer<typeof stored>;

function read(deps: Pick<AppDeps, "db">): Stored {
  return stored.parse(getSetting(deps.db, SETTINGS_KEY) ?? {});
}

/**
 * In the copy of the panel's state, the backup that makes it is still at work. A server brought back from
 * that copy would take it for one a restart cut short, and tell people that it failed.
 */
function concludeIn(copy: string, { now }: Pick<AppDeps, "now">, actionId: string): void {
  const { db, close } = openDatabase(copy, null);
  try {
    const finishedAt = new Date(now());
    db.update(actions).set({ status: "succeeded", finishedAt }).where(eq(actions.id, actionId)).run();
    const { lastRun } = read({ db });
    if (lastRun !== null) {
      write(
        { db, now },
        { lastRun: { ...lastRun, status: "succeeded", finishedAt: finishedAt.toISOString() } },
      );
    }
  } finally {
    close();
  }
}

function write(deps: Pick<AppDeps, "db" | "now">, changes: Partial<Stored>): Stored {
  const next = { ...read(deps), ...changes };
  putSetting(deps.db, SETTINGS_KEY, next, new Date(deps.now()));
  return next;
}

export const readServerBackup = read;
export const writeServerBackup = write;

/** While a restore runs, a backup would only copy a server half put back. */
const restoring = (settings: Stored): boolean => settings.restore?.status === "running";

/** Whether this server is being brought back from a backup: until that is over, what is missing is on its way. */
export const isBeingRestored = (deps: Pick<AppDeps, "db">): boolean => restoring(read(deps));

/**
 * At boot, before anything runs: a run the last process left `running` was cut short by its end,
 * and would otherwise hold the schedule back for good.
 */
export function settleInterruptedRun(deps: AppDeps): void {
  rmSync(helperEnvFile(deps), { force: true });
  const { lastRun } = read(deps);
  if (lastRun?.status === "running") {
    write(deps, {
      lastRun: {
        ...lastRun,
        status: "failed",
        finishedAt: new Date(deps.now()).toISOString(),
        error: "The panel restarted during this backup.",
      },
    });
  }
}

/** The next time the daily run is due, in UTC, after `now`. */
export function nextRunAt(time: string, now: number): number {
  const [hours, minutes] = time.split(":").map(Number) as [number, number];
  const day = new Date(now);
  const due = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hours, minutes);
  return due > now ? due : due + DAY_MS;
}

/** When the daily backup came round, for as long as it has not started since. Null when none is waited for. */
export function dueSince(deps: Pick<AppDeps, "db" | "now">): number | null {
  const settings = read(deps);
  if (!settings.enabled || settings.sealedKey === null || restoring(settings)) {
    return null;
  }
  const lastDue = nextRunAt(settings.time, deps.now()) - DAY_MS;
  const lastStart = settings.lastRun === null ? 0 : Date.parse(settings.lastRun.startedAt);
  return lastStart >= lastDue || settings.lastRun?.status === "running" ? null : lastDue;
}

function usableTarget(deps: AppDeps, provider: ProviderRow): ResticTarget | null {
  return resticTargetFor(deps, provider, REPOSITORY_FOLDER);
}

export function serverBackupState(deps: AppDeps): ServerBackupState {
  const settings = read(deps);
  return {
    enabled: settings.enabled,
    providerId: settings.providerId,
    time: settings.time,
    keepDaily: settings.keepDaily,
    keepWeekly: settings.keepWeekly,
    keepMonthly: settings.keepMonthly,
    keyCreated: settings.sealedKey !== null,
    lastRun: settings.lastRun,
    nextRunAt: settings.enabled ? new Date(nextRunAt(settings.time, deps.now())).toISOString() : null,
    destinations: listProviderRows(deps.db).map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      usable: row.connected && usableTarget(deps, row) !== null,
    })),
    repository: settings.sealedKey === null ? null : settings.repository,
    restore: settings.restore,
  };
}

interface ResticOptions {
  ctx?: ActionContext;
  timeoutMs?: number;
  /** Docker volumes to read as well, and where: the panel can't see them, so restic runs beside it. */
  volumes?: ReadonlyArray<{ name: string; path: string }>;
}

interface Restic {
  run(args: readonly string[], options?: ResticOptions): Promise<string[]>;
}

/** What restic needs to know, for one run beside the panel. Read then deleted before restic starts. */
const helperEnvFile = (deps: Pick<AppDeps, "config">): string =>
  join(deps.config.dataDir, "server-backup", "helper.env");

/** Reads the settings from that file rather than from the container, where Docker would show them. */
const WITH_ENV_FILE = 'set -a; . "$1"; set +a; rm -f "$1"; shift; exec "$@"';

/** restic takes its lock back when it is told to stop. Killed, it leaves it there, in the way of what comes next. */
const STOP_GRACE_SECONDS = 5;

/** A lock whose owner can't be seen from here is only taken for a dead one's after half an hour. */
const LOCKED = /repository is already locked/i;
const LOCKED_DETAIL =
  "another backup is using this repository, or one was cut short there less than half an hour ago";

const shellQuoted = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** A path as one of restic's patterns, which it takes for that very path and nothing else. */
const exactly = (path: string): string => path.replaceAll(/[\\*?[\]]/g, "\\$&");

/**
 * restic in a container of the panel's image, which sees the data directory where the panel does and
 * the volumes given, read-only. What it wrote, line by line, and how it ended.
 */
async function runResticBeside(
  deps: AppDeps,
  repository: string,
  env: Readonly<Record<string, string>>,
  args: readonly string[],
  options: ResticOptions,
  onLine: (line: string) => void,
): Promise<{ exitCode: number | null; tail: string[] }> {
  const { dataDir } = deps.config;
  const image = await helperImage(deps);
  if (image === null) {
    throw new Error("The panel can't tell which image it runs, so it can't read the volumes of its stacks.");
  }
  const file = helperEnvFile(deps);
  await writeFile(
    file,
    Object.entries(env)
      .map(([name, value]) => `${name}=${shellQuoted(value)}\n`)
      .join(""),
    { mode: 0o600 },
  );
  // A repository on this server's own disk, outside the data directory, has to be seen from there.
  const elsewhere = isAbsolute(repository) && relative(dataDir, repository).startsWith("..");
  const timeout = AbortSignal.timeout(options.timeoutMs ?? QUICK_TIMEOUT_MS);
  try {
    const { exitCode, stdout, stderr } = await deps.docker.runHelper({
      image,
      command: ["/bin/sh", "-c", WITH_ENV_FILE, "sh", file, "restic", ...args],
      binds: [
        `${dataDir}:${dataDir}`,
        ...(elsewhere ? [`${repository}:${repository}`] : []),
        ...(options.volumes ?? []).map(({ name, path }) => `${name}:${path}:ro,nocopy`),
      ],
      signal: options.ctx === undefined ? timeout : AbortSignal.any([options.ctx.signal, timeout]),
      stopGraceSeconds: STOP_GRACE_SECONDS,
    });
    const lines = (text: string) => text.split("\n").filter((line) => line !== "");
    for (const line of lines(stdout)) {
      onLine(line);
    }
    return { exitCode, tail: lines(stderr) };
  } finally {
    await rm(file, { force: true });
  }
}

/** restic, pointed at one repository with one key. Every line of its output passes through the redactor. */
function resticFor(deps: AppDeps, target: ResticTarget, password: string): Restic {
  const redact = new Redactor();
  for (const secret of [password, ...target.secrets]) {
    if (secret !== "") {
      redact.add(secret);
    }
  }
  const cacheDir = join(deps.config.dataDir, "server-backup", "cache");
  return {
    async run(args, options = {}) {
      const lines: string[] = [];
      const env = {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: cacheDir,
        RESTIC_CACHE_DIR: cacheDir,
        RESTIC_REPOSITORY: target.repository,
        RESTIC_PASSWORD: password,
        // Said sixty times a second otherwise, and kept.
        RESTIC_PROGRESS_FPS: "0.1",
        ...target.env,
      };
      let result: { exitCode: number | null; tail: readonly string[] };
      try {
        result =
          options.volumes === undefined || options.volumes.length === 0
            ? await deps.tools.run({
                command: "restic",
                args,
                env,
                redact,
                signal: options.ctx?.signal,
                timeoutMs: options.timeoutMs ?? QUICK_TIMEOUT_MS,
                onLine: (line) => {
                  lines.push(line);
                },
              })
            : await runResticBeside(deps, target.repository, env, args, options, (line) => {
                lines.push(redact.apply(line));
              });
      } catch (error) {
        if (error instanceof ToolNotFoundError) {
          throw new Error("restic is not installed in this panel's image.");
        }
        throw error;
      }
      if (result.exitCode !== 0) {
        const detail = result.tail.some((line) => LOCKED.test(line))
          ? LOCKED_DETAIL
          : (result.tail.filter((line) => !line.startsWith("{")).at(-1) ?? `exit code ${result.exitCode}`);
        throw new Error(`restic ${args[0]} failed: ${redact.apply(detail)}`);
      }
      return lines;
    },
  };
}

function requireDestination(
  deps: AppDeps,
  providerId: string | null,
): { provider: ProviderRow; target: ResticTarget } {
  const provider = providerId === null ? undefined : findProviderRow(deps.db, providerId);
  if (provider === undefined) {
    throw providerId === null || deps.config.link === null
      ? badRequest("destination_missing", "Pick a destination for the backup.", { providerId: "Required" })
      : destinationNotGiven("providerId");
  }
  if (!provider.connected) {
    throw conflict("destination_not_connected", "This destination is not connected. Connect it in Settings.");
  }
  const target = usableTarget(deps, provider);
  if (target === null) {
    throw badRequest(
      "destination_unsupported",
      "A server backup can go to an S3-compatible destination or to this server's disk for now.",
      { providerId: "Not supported yet" },
    );
  }
  return { provider, target };
}

function keyOf(deps: AppDeps, settings: Stored): string {
  if (settings.sealedKey === null) {
    throw conflict("backup_not_set_up", "Save the backup's settings first: that creates its repository.");
  }
  return deps.secrets.unseal(settings.sealedKey, KEY_CONTEXT);
}

/**
 * Saves the settings. The first time a destination is chosen, the panel creates the repository there
 * and its recovery key, which this answer is the only one to carry.
 */
export async function saveServerBackup(
  deps: AppDeps,
  input: SaveServerBackupRequest,
  actorEmail: string | undefined,
): Promise<ServerBackupSaved> {
  let recoveryKey: string | null = null;
  const current = read(deps);
  const changes: Partial<Stored> = {
    enabled: input.enabled,
    providerId: input.providerId,
    time: input.time,
    keepDaily: input.keepDaily,
    keepWeekly: input.keepWeekly,
    keepMonthly: input.keepMonthly,
  };
  if (input.enabled || input.providerId !== null) {
    const { provider, target } = requireDestination(deps, input.providerId);
    const lost = whyLost(deps, provider);
    if (lost !== null) {
      throw badRequest("destination_not_kept", lost, { providerId: "Backups would not stay there" });
    }
    if (current.sealedKey === null || current.repository !== target.repository) {
      recoveryKey = randomBytes(32).toString("base64url");
      try {
        await resticFor(deps, target, recoveryKey).run(["init"]);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/already (exists|initialized)|config file already exists/i.test(message)) {
          throw conflict(
            "repository_exists",
            "A backup repository is already at this destination. Pick another destination or prefix.",
          );
        }
        throw badRequest("repository_failed", `The repository could not be created there: ${message}`);
      }
      changes.sealedKey = deps.secrets.seal(recoveryKey, KEY_CONTEXT);
      changes.repository = target.repository;
    }
  }
  write(deps, changes);
  deps.actions.record({
    type: backupActionTypes.config,
    title:
      recoveryKey === null ? "Changed the server backup" : "Set up the server backup and its recovery key",
    actorEmail,
  });
  return { ...serverBackupState(deps), recoveryKey };
}

export function revealRecoveryKey(deps: AppDeps): string {
  return keyOf(deps, read(deps));
}

const humanSize = (bytes: number) =>
  bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The name backups are kept under: the server's own, from its Swarm node. restic forgets old backups
 * name by name, and the container's name, which a process sees as its host name, changes with every
 * update of the panel: each update would start a series that retention never reaches again.
 */
async function serverName(deps: AppDeps): Promise<string> {
  try {
    const [swarm, nodes] = await Promise.all([deps.docker.swarmInfo(), deps.docker.listNodes()]);
    const self = nodes.find((node) => node.id === swarm.nodeId);
    if (self !== undefined && self.hostname !== "") {
      return self.hostname;
    }
  } catch {
    // Docker could not say: the container's name is better than none.
  }
  return hostname();
}

/** Everything a server backup holds, gathered, then handed to restic, then forgotten by retention. */
async function runServerBackup(deps: AppDeps, ctx: ActionContext): Promise<void> {
  const settings = read(deps);
  const startedAt = new Date(deps.now()).toISOString();
  const run = (changes: Partial<ServerBackupRun>): void => {
    const base: ServerBackupRun = read(deps).lastRun ?? {
      actionId: ctx.id,
      status: "running",
      startedAt,
      finishedAt: null,
      snapshotId: null,
      addedBytes: null,
      processedBytes: null,
      error: null,
    };
    write(deps, { lastRun: { ...base, actionId: ctx.id, ...changes } });
  };
  run({
    status: "running",
    startedAt,
    finishedAt: null,
    snapshotId: null,
    addedBytes: null,
    processedBytes: null,
    error: null,
  });

  const { dataDir } = deps.config;
  const staging = join(dataDir, "server-backup", "staging");
  try {
    // Refused in here, so that a day's backup that can't be made is one that failed, and waits for the next.
    const { provider, target } = requireDestination(deps, settings.providerId);
    const lost = whyLost(deps, provider);
    if (lost !== null) {
      throw conflict("destination_not_kept", lost);
    }
    if (settings.repository !== target.repository) {
      throw conflict("backup_not_set_up", "The destination changed: save the backup's settings again.");
    }
    const restic = resticFor(deps, target, keyOf(deps, settings));
    ctx.log(`Destination: ${provider.name}`);
    await rm(staging, { recursive: true, force: true });
    await mkdir(join(staging, "state"), { recursive: true, mode: 0o700 });
    await mkdir(join(staging, "dumps"), { recursive: true, mode: 0o700 });

    ctx.phase("export");
    // `VACUUM INTO` is one consistent copy, however busy the database is.
    const copy = join(staging, "state", "opsifier.db");
    deps.db.run(sql.raw(`VACUUM INTO '${copy.replaceAll("'", "''")}'`));
    concludeIn(copy, deps, ctx.id);
    await copyFile(deps.config.secretKeyFile, join(staging, "state", "secret.key"));
    // Setup wrote down what it installed. What runs now is what a restore needs, at least.
    const setup = await readFile(join(dataDir, "setup-state.json"), "utf8")
      .then((text) => JSON.parse(text) as Record<string, unknown>)
      .catch(() => ({}));
    await writeFile(
      join(staging, "state", "setup-state.json"),
      JSON.stringify({ ...setup, version: deps.config.version }),
      { mode: 0o600 },
    );
    ctx.log("Panel state copied: its database, its key and its setup record.");

    const isUnsettled = ({ projectName, name }: ServiceRecord) =>
      findUnresolvedRestore(deps.db, projectName, name) !== undefined;
    const missing: string[] = [];
    const stopped: string[] = [];
    for (const record of listServiceRecords(deps.db).filter(isDatabaseRecord)) {
      const label = `${record.projectName}/${record.name}`;
      if (record.applied === null) {
        ctx.log(`${label}: never deployed, so there is nothing to export.`);
        continue;
      }
      if (record.spec.stopped) {
        stopped.push(label);
        ctx.log(`${label}: stopped, so this backup holds none of its data.`);
        continue;
      }
      const folder = join(staging, "dumps", record.projectName);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      try {
        const dumped = await exportInstanceToFile(
          deps,
          { projectName: record.projectName, serviceName: record.name },
          folder,
          ctx,
        );
        ctx.log(
          dumped === null
            ? `${label}: nothing to export for this engine.`
            : `${label}: ${humanSize(dumped.bytes)} exported${isUnsettled(record) ? ", as a restore that never got to its end left it" : ""}.`,
        );
      } catch (error) {
        ctx.signal.throwIfAborted();
        missing.push(label);
        ctx.log(`${label}: not exported, ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const stacks = await listStackVolumes(deps);
    const volumes = await stageStackVolumes(staging, stacks.held);
    if (volumes.length > 0) {
      ctx.log(
        `Volumes of Compose stacks, copied as they are while the stacks run: ${volumes.map(({ name }) => name).join(", ")}`,
      );
    }
    for (const { name, reason } of stacks.leftOut) {
      ctx.log(`${name}: left out, ${reason}.`);
    }
    for (const place of stacks.nameless) {
      ctx.log(`${place}: left out, its volume has no name to be found by. Name it in the stack's file.`);
    }

    ctx.phase("upload");
    // A backup cut short, by a restart for one, leaves its lock in the repository. Only such a one goes.
    await restic.run(["unlock"], { ctx });
    // The Action logs too: without them, every entry under Activity would have lost its output.
    const paths = [staging, join(dataDir, "traefik"), join(dataDir, "projects"), deps.config.actionsDir];
    const present: string[] = [];
    for (const path of paths) {
      if (await exists(path)) {
        present.push(path);
      }
    }
    const registries = listRegistries(deps);
    for (const { projectName, name } of registries) {
      ctx.log(
        `${projectName}/${name}: its images are left out, for the room they take. Its settings and its accesses are in.`,
      );
    }
    const images = [
      ...registries.map(({ projectName, name }) => join(serviceDir(deps, projectName, name), "volumes")),
      ...keptImagesFolders(deps),
    ];
    const host = await serverName(deps);
    const lines = await restic.run(
      [
        "backup",
        "--json",
        "--tag",
        TAG,
        "--host",
        host,
        "--exclude-caches",
        ...images.flatMap((folder) => ["--exclude", exactly(folder)]),
        ...present,
      ],
      { ctx, timeoutMs: RESTIC_TIMEOUT_MS, volumes },
    );
    const summary = lines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((message) => message?.message_type === "summary");
    const snapshotId = typeof summary?.snapshot_id === "string" ? summary.snapshot_id : null;
    const addedBytes =
      typeof summary?.data_added_packed === "number"
        ? summary.data_added_packed
        : typeof summary?.data_added === "number"
          ? summary.data_added
          : null;
    const processedBytes =
      typeof summary?.total_bytes_processed === "number" ? summary.total_bytes_processed : null;
    ctx.log(
      `Snapshot ${snapshotId?.slice(0, 8) ?? "?"}: ${processedBytes === null ? "?" : humanSize(processedBytes)} read, ${addedBytes === null ? "?" : humanSize(addedBytes)} added.`,
    );
    // It is there from now on, however the rest goes.
    run({ snapshotId, addedBytes, processedBytes });

    ctx.phase("retention");
    const keep = [
      "--keep-daily",
      String(settings.keepDaily),
      "--keep-weekly",
      String(settings.keepWeekly),
      "--keep-monthly",
      String(settings.keepMonthly),
    ];
    const prune =
      settings.lastPruneAt === null || deps.now() - Date.parse(settings.lastPruneAt) >= PRUNE_EVERY_MS;
    const problems: string[] = [];
    // What was sent is kept either way. A server that has lost a database was not backed up, though.
    if (missing.length > 0) {
      problems.push(
        `Everything was backed up except ${missing.join(", ")}: ${missing.length === 1 ? "this database" : "these databases"} could not be exported. The log says why.`,
      );
    }
    if (settings.keepDaily + settings.keepWeekly + settings.keepMonthly > 0) {
      try {
        await restic.run(["forget", "--tag", TAG, ...keep, ...(prune ? ["--prune"] : [])], {
          ctx,
          timeoutMs: RESTIC_TIMEOUT_MS,
        });
        if (prune) {
          write(deps, { lastPruneAt: new Date(deps.now()).toISOString() });
        }
        ctx.log(prune ? "Old snapshots forgotten and their data removed." : "Old snapshots forgotten.");
      } catch (error) {
        ctx.signal.throwIfAborted();
        problems.push(
          `The snapshot was sent, but the old ones could not be forgotten: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (problems.length > 0) {
      throw new Error(problems.join(" "));
    }
    const notes = [
      ...(stopped.length === 0
        ? []
        : [
            `Stopped when it ran, so none of ${stopped.length === 1 ? "its" : "their"} data is in it: ${stopped.join(", ")}.`,
          ]),
      ...(stacks.nameless.length === 0
        ? []
        : [
            `Not in it, since a volume without a name can't be put back: ${stacks.nameless.join(", ")}. Name it in the stack's file.`,
          ]),
    ];
    run({
      status: "succeeded",
      finishedAt: new Date(deps.now()).toISOString(),
      error: notes.length === 0 ? null : notes.join(" "),
    });
  } catch (error) {
    run({
      status: "failed",
      finishedAt: new Date(deps.now()).toISOString(),
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export function startServerBackup(deps: AppDeps, actorEmail: string | undefined) {
  const settings = read(deps);
  if (restoring(settings)) {
    throw conflict(
      "restore_running",
      "This server is being brought back from a backup. Back it up once that is done.",
    );
  }
  // Two at once would empty each other's folder, and send what is left of it.
  if (isAnyActive(deps.db, [backupActionTypes.server])) {
    throw conflict("server_backup_running", "A backup of this server is already under way.");
  }
  requireDestination(deps, settings.providerId);
  keyOf(deps, settings);
  return deps.actions.enqueue({
    type: backupActionTypes.server,
    title: "Back up the server",
    actorEmail,
    run: (ctx) => runServerBackup(deps, ctx),
  });
}

export async function listServerSnapshots(deps: AppDeps): Promise<ServerBackupSnapshots> {
  const settings = read(deps);
  const { target } = requireDestination(deps, settings.providerId);
  const lines = await resticFor(deps, target, keyOf(deps, settings)).run([
    "snapshots",
    "--json",
    "--tag",
    TAG,
  ]);
  const parsed = JSON.parse(lines.join("\n") || "[]") as Array<{
    id: string;
    time: string;
    hostname: string;
    summary?: { data_added_packed?: number; data_added?: number; total_bytes_processed?: number };
  }>;
  return {
    snapshots: parsed
      .map((snapshot) => ({
        id: snapshot.id,
        time: snapshot.time,
        hostname: snapshot.hostname,
        addedBytes: snapshot.summary?.data_added_packed ?? snapshot.summary?.data_added ?? null,
        totalBytes: snapshot.summary?.total_bytes_processed ?? null,
      }))
      .sort((a, b) => b.time.localeCompare(a.time)),
  };
}

/** Starts the daily backup if it is due. One that can't start counts as the day's, and is told as failed. */
function startDueServerBackup(deps: AppDeps): void {
  // One may be waiting for its turn, behind other work, since the last minute or since somebody asked.
  if (dueSince(deps) === null || isAnyActive(deps.db, [backupActionTypes.server])) {
    return;
  }
  try {
    startServerBackup(deps, undefined);
  } catch (error) {
    // Anything else is the panel's own trouble of the moment: the next minute tries again.
    if (!(error instanceof AppError) || error.status >= 500 || PASSING.has(error.code)) {
      throw error;
    }
    const at = new Date(deps.now()).toISOString();
    const row = deps.actions.record({
      type: backupActionTypes.server,
      title: "Back up the server",
      status: "failed",
      error: error.message,
    });
    write(deps, {
      lastRun: {
        actionId: row.id,
        status: "failed",
        startedAt: at,
        finishedAt: at,
        snapshotId: null,
        addedBytes: null,
        processedBytes: null,
        error: error.message,
      },
    });
  }
}

/**
 * Runs the daily backup when it is due: once a day, at its time, or at the first tick after it when the
 * panel was down then. A run started by hand after that time counts as the day's.
 */
export function startServerBackupSchedule(deps: AppDeps): () => void {
  const timer = setInterval(() => {
    try {
      startDueServerBackup(deps);
    } catch (error) {
      deps.logger.warn({ err: error }, "The scheduled server backup could not start");
    }
  }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
