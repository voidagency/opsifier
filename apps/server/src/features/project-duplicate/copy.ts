import { constants } from "node:fs";
import { copyFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { pipeline } from "node:stream/promises";
import { duplicateActionType } from "@opsifier/contract";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { conflict } from "../../core/errors";
import { ArchiveRefused, archiveBlocks, readableBlocks, VolumeExtractor } from "../backups/archive";
import { databaseStateOf, whileAwake } from "../backups/awake";
import { findUnresolvedRestore } from "../backups/repo";
import { importExportIntoVolume } from "../backups/restore";
import {
  directoryBytes,
  exportInstanceToFile,
  freeBytes,
  humanSize,
  makeWorkDir,
  volumeDirectory,
} from "../backups/run";
import { requireDatabase } from "../databases/service";
import { uploadedArchive } from "../service-tabs/source/build/pipeline";
import type { ServiceTarget } from "../services/service";
import { indexActiveActions } from "../services/status";
import { outcomeOf, stop, waitForAction } from "./waiting";

/** Room kept free on the disk after a copy, so the panel and what it runs can go on writing. */
const SPACE_MARGIN_BYTES = 128 * 1024 * 1024;

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

/** The archive an uploaded source was built from. It is the source code, so it goes with any copy. */
export async function copyUploadedArchive(
  deps: AppDeps,
  from: ServiceTarget,
  to: ServiceTarget,
  ctx: ActionContext,
): Promise<void> {
  const file = uploadedArchive(deps, from);
  if (!(await exists(file))) {
    ctx.log(`${from.serviceName}: no uploaded archive to copy`);
    return;
  }
  const target = uploadedArchive(deps, to);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await copyFile(file, target, constants.COPYFILE_EXCL);
  ctx.log(`${from.serviceName}: copied the uploaded archive`);
}

/**
 * One volume, file by file, while the source runs: the files are read as they are at that moment.
 * The copy's folder has to be empty, so that nothing left there by an earlier project of the same
 * name is mixed with it.
 */
export async function copyVolume(
  deps: AppDeps,
  from: ServiceTarget,
  to: ServiceTarget,
  volume: string,
  ctx: ActionContext,
): Promise<void> {
  const label = `${from.serviceName}: volume ${volume}`;
  const source = volumeDirectory(deps, from, volume);
  if (!(await exists(source))) {
    ctx.log(`${label} was never created, so there is nothing to copy`);
    return;
  }
  const target = volumeDirectory(deps, to, volume);
  await mkdir(target, { recursive: true, mode: 0o700 });
  if ((await readdir(target)).length > 0) {
    throw new Error(
      `${target} already holds files, perhaps kept from an earlier project of this name, so nothing was copied into it.`,
    );
  }
  const size = await directoryBytes(source, ctx.signal);
  const free = await freeBytes(deps.config.dataDir);
  ctx.log(`${label}: about ${humanSize(size)} to copy. Free disk space: ${humanSize(free)}`);
  if (free < size + SPACE_MARGIN_BYTES) {
    throw new Error(
      `Not enough disk space to copy ${label}: about ${humanSize(size + SPACE_MARGIN_BYTES)} is needed and ${humanSize(free)} is free.`,
    );
  }

  const ignoreOwners = process.getuid?.() !== 0;
  const extractor = new VolumeExtractor({ root: target, maxBytes: null, ignoreOwners });
  const blocks = readableBlocks(
    archiveBlocks(
      source,
      {
        onSkip: (path, reason) => ctx.log(`${label}: skipped ${path}: ${reason}`),
        onChanged: (path) => ctx.log(`${label}: ${path} changed while it was read`),
      },
      ctx.signal,
    ),
  );
  await pipeline(blocks, extractor, { signal: ctx.signal }).catch((error: unknown) => {
    if (error instanceof ArchiveRefused) {
      throw new Error(`${label} could not be copied: ${error.message}`);
    }
    throw error;
  });
  ctx.log(`${label}: copied ${extractor.entries} entries`);
}

/** What a restore left half way is no copy of a database: a site on it could be anybody's to install. */
export function assertSettled(deps: Pick<AppDeps, "db">, { projectName, serviceName }: ServiceTarget): void {
  if (findUnresolvedRestore(deps.db, projectName, serviceName) !== undefined) {
    throw conflict(
      "database_unsettled",
      `A restore of ${serviceName} did not finish cleanly, and the state of its data is unknown. Settle it first, among its backups, or copy the configuration only.`,
      undefined,
      { service: serviceName },
    );
  }
}

/**
 * Whether an Action of a copy is on a database: it has it run for a moment, or is still filling it. One that a
 * panel left running when it stopped is about to be stopped again.
 */
const isInACopy = (deps: AppDeps, target: ServiceTarget): boolean =>
  indexActiveActions(deps).get(`${target.projectName}/${target.serviceName}`)?.type === duplicateActionType ||
  requireDatabase(deps, target).spec.database.awake !== null;

/**
 * Reads a database that may be down. Then it takes an Action on the source itself, which has it run for that long:
 * its people see why it runs, and nothing else starts, stops or removes it meanwhile. Several copies of it wait for
 * each other, so that none stops it while another one reads.
 */
async function readingFrom<T>(
  deps: AppDeps,
  from: ServiceTarget,
  to: ServiceTarget,
  ctx: ActionContext,
  startable: boolean,
  read: (ctx: ActionContext) => Promise<T>,
): Promise<T> {
  const isDown = async () => (await databaseStateOf(deps, requireDatabase(deps, from))) === "down";
  if (!isInACopy(deps, from) && !(startable && (await isDown()))) {
    return read(ctx);
  }
  const name = `${from.projectName}/${from.serviceName}`;
  ctx.log(`${from.serviceName}: an Action of ${name} has it run for as long as its data is read`);
  let result: { value: T } | undefined;
  const row = deps.actions.enqueue({
    type: duplicateActionType,
    title: `Read the data of ${name} for ${to.projectName}`,
    projectName: from.projectName,
    serviceName: from.serviceName,
    run: async (own) => {
      if (!startable && (await isDown())) {
        throw new Error(`${from.serviceName} is not running any more, so its data can't be read.`);
      }
      result = { value: await whileAwake(deps, from, own, () => read(own)) };
    },
  });
  const finished = await waitForAction(deps, row.id, ctx.signal).catch(async (error: unknown) => {
    stop(deps, row.id);
    // What it writes goes where the caller is about to clean up.
    await waitForAction(deps, row.id, new AbortController().signal);
    throw error;
  });
  if (finished.status !== "succeeded" || result === undefined) {
    throw new Error(outcomeOf(finished));
  }
  return result.value;
}

/**
 * A database server, exported while it runs and loaded into the copy's volume through a server of its
 * own, before the copy is deployed onto it. Every database and account comes along; the passwords are
 * the source's, since the copy keeps them. One that is down is started for as long as it is exported.
 */
export async function copyDatabase(
  deps: AppDeps,
  from: ServiceTarget,
  to: ServiceTarget,
  ctx: ActionContext,
  { startable }: { startable: boolean },
): Promise<void> {
  const { volume } = requireDatabase(deps, to).spec.database;
  const temp = await makeWorkDir(deps);
  try {
    ctx.log(`${from.serviceName}: exporting the server`);
    const exported = await readingFrom(deps, from, to, ctx, startable, (own) =>
      exportInstanceToFile(deps, from, temp, own),
    );
    // One that was under way when the copy was asked for may have ended that way.
    assertSettled(deps, from);
    if (exported === null) {
      ctx.log(`${from.serviceName}: this engine has no export, so the copy starts empty`);
      return;
    }
    ctx.log(`${from.serviceName}: exported ${humanSize(exported.bytes)}`);
    await importExportIntoVolume(deps, { target: to, file: exported.file, volume }, ctx);
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}
