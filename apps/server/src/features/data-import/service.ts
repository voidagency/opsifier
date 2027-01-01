import { lstat, readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  backupActionTypes,
  engineImportsSql,
  type ImportFilesFields,
  type ImportOptions,
  type ImportSqlFields,
  MAX_IMPORT_UPLOAD_BYTES,
  type uploadFilesQuery,
  type uploadSqlQuery,
} from "@opsifier/contract";
import type { z } from "zod";
import type { ActionRow, EnqueueInput } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { badRequest, conflict, forbidden } from "../../core/errors";
import { holdToRequester, requireHostAccessNow } from "../access/guard";
import type { Access } from "../access/rules";
import { findRefusedEntry } from "../backups/archive";
import { makeWorkDir, volumeDirectory } from "../backups/run";
import {
  assertConfirmation,
  assertRestoreAllowed,
  mountedVolumes,
  requireReadyProvider,
} from "../backups/service";
import { requireDatabase } from "../databases/service";
import { isSandboxKey } from "../sandboxes/calls";
import { requireService, type ServiceTarget } from "../services/service";
import { performFilesImport } from "./files";
import { assertUploadFits, receiveFile, type Upload } from "./receive";
import type { ImportSource } from "./source";
import { performSqlImport } from "./sql";
import { inspectSqlHead, SqlFileRefused } from "./sql-file";

export interface Requester {
  access: Access;
  actorEmail: string | undefined;
}

/** A plain file says nothing of whose it is, so only someone who may see every project's can name one. */
const mayNameStoredFiles = (access: Access): boolean => access.projects === null;

function requireStoredFiles(access: Access): void {
  if (!mayNameStoredFiles(access)) {
    throw forbidden(
      "admin_required",
      "Only an administrator can import a file from a storage provider, where every project's files are.",
    );
  }
}

export function getImportOptions(deps: AppDeps, target: ServiceTarget, access: Access): ImportOptions {
  const record = requireService(deps, target);
  const { database } = record.spec;
  return {
    sql: database !== null && engineImportsSql(database.engine),
    volumes: database === null ? mountedVolumes(deps, target, record) : [],
    fromStorage: mayNameStoredFiles(access),
    maxUploadBytes: MAX_IMPORT_UPLOAD_BYTES,
  };
}

/** What a browser calls a file may be a whole path, from either kind of system. */
const uploadedName = (name: string): string => basename(name.replaceAll("\\", "/"));

/**
 * Queues work on files that are only there for it. They go with the Action that uses them, whichever
 * way it ends, and at once when none could be started.
 */
async function enqueueInFolder(
  deps: AppDeps,
  prepare: (folder: string) => Promise<EnqueueInput>,
): Promise<ActionRow> {
  const folder = await makeWorkDir(deps);
  const discard = () =>
    rm(folder, { recursive: true, force: true }).catch((error: unknown) => {
      deps.logger.warn({ err: error, folder }, "Could not remove the files of an import");
    });
  let row: ActionRow;
  try {
    row = deps.actions.enqueue(await prepare(folder));
  } catch (error) {
    await discard();
    throw error;
  }
  const stopListening = deps.actions.onFinished((finished) => {
    if (finished.id === row.id) {
      stopListening();
      void discard();
    }
  });
  return row;
}

interface SqlImport {
  databaseName: string;
  emptyFirst: boolean;
  confirm: string;
}

/** Everything that must hold before a file is received, and again before it is queued. */
async function assertSqlImportAllowed(
  deps: AppDeps,
  target: ServiceTarget,
  { databaseName, confirm }: SqlImport,
  access: Access,
): Promise<void> {
  const record = requireService(deps, target);
  // The database's own client runs whatever the file says, as the server's administrator.
  await requireHostAccessNow(deps, access, target, record);
  if (record.spec.database === null) {
    throw conflict("not_a_database", "This service is not a database.");
  }
  if (!engineImportsSql(record.spec.database.engine)) {
    throw conflict("import_not_available", "This engine does not read SQL files.");
  }
  await assertRestoreAllowed(deps, target, record, null, "import");
  assertConfirmation(confirm, databaseName);
}

function sqlAction(
  deps: AppDeps,
  target: ServiceTarget,
  { databaseName, emptyFirst }: SqlImport,
  source: ImportSource,
  folder: string,
  { access, actorEmail }: Requester,
): EnqueueInput {
  const stillAllowed = holdToRequester(deps, access, target);
  return {
    type: backupActionTypes.importDatabase,
    title: `Import a file into ${databaseName} of ${target.projectName}/${target.serviceName}`,
    ...target,
    actorEmail,
    run: async (ctx) => {
      await stillAllowed();
      await performSqlImport(deps, { target, databaseName, emptyFirst, source, folder, actorEmail }, ctx);
    },
  };
}

/** Imports a SQL file sent from a browser. One that no database could read is refused on the spot. */
export async function importUploadedSql(
  deps: AppDeps,
  target: ServiceTarget,
  query: z.output<typeof uploadSqlQuery>,
  upload: Upload,
  requester: Requester,
): Promise<ActionRow> {
  const request: SqlImport = { ...query, emptyFirst: query.emptyFirst === "true" };
  await assertSqlImportAllowed(deps, target, request, requester.access);
  const { engine } = requireDatabase(deps, target).spec.database;
  await assertUploadFits(deps, upload);
  return enqueueInFolder(deps, async (folder) => {
    const file = await receiveFile(upload, folder);
    await inspectSqlHead(file, engine).catch((error: unknown) => {
      throw error instanceof SqlFileRefused ? badRequest(error.code, error.message) : error;
    });
    // The upload took as long as its sender wanted, and the service may have changed meanwhile.
    await assertSqlImportAllowed(deps, target, request, requester.access);
    const source: ImportSource = { type: "upload", name: uploadedName(query.fileName), file };
    return sqlAction(deps, target, request, source, folder, requester);
  });
}

/** Imports a SQL file that is already at a storage provider. */
export async function importStoredSql(
  deps: AppDeps,
  target: ServiceTarget,
  request: ImportSqlFields,
  requester: Requester,
): Promise<ActionRow> {
  requireStoredFiles(requester.access);
  await assertSqlImportAllowed(deps, target, request, requester.access);
  const source: ImportSource = {
    type: "stored",
    path: request.path,
    provider: requireReadyProvider(deps, request.storageProviderId),
  };
  return enqueueInFolder(deps, async (folder) => sqlAction(deps, target, request, source, folder, requester));
}

interface FilesImport {
  volumeName: string;
  folder: string;
  stripTopFolder: boolean;
  safetyBackup: boolean;
  confirm: string;
}

async function assertFilesImportAllowed(
  deps: AppDeps,
  target: ServiceTarget,
  { volumeName, confirm }: FilesImport,
  access: Access,
): Promise<void> {
  const record = requireService(deps, target);
  // What lands in a volume may well be what the service runs.
  await requireHostAccessNow(deps, access, target, record);
  if (record.spec.database !== null) {
    throw conflict("import_not_available", "Files cannot be put under a database that is using its volume.");
  }
  if (!mountedVolumes(deps, target, record).some(({ name }) => name === volumeName)) {
    throw conflict(
      "volume_missing",
      "This service does not have this volume, or is not deployed with it yet.",
    );
  }
  await assertRestoreAllowed(deps, target, record, null, "import");
  assertConfirmation(confirm, volumeName);
}

/** Whether a folder of a volume holds anything, read from the server's side without following a link. */
async function holdsFiles(volume: string, folder: string): Promise<boolean> {
  let path = volume;
  for (const segment of folder.split("/").filter((name) => name !== "")) {
    path = join(path, segment);
    if (!(await lstat(path)).isDirectory()) {
      return false;
    }
  }
  return (await readdir(path)).length > 0;
}

/** Long enough for hundreds of thousands of files. Past it the import goes on, and finds out itself. */
const VOLUME_CHECK_MS = 10_000;

/**
 * Refuses, before the archive is sent rather than once it has all arrived, an import whose safety
 * backup is bound to fail: a volume with a symbolic link in it can't be backed up, and the folder a
 * package manager fills is full of them.
 */
async function assertSafetyBackupPossible(
  deps: AppDeps,
  target: ServiceTarget,
  { volumeName, folder, safetyBackup }: FilesImport,
): Promise<void> {
  const volume = volumeDirectory(deps, target, volumeName);
  if (!safetyBackup || !(await holdsFiles(volume, folder).catch(() => false))) {
    return;
  }
  const refused = await findRefusedEntry(volume, AbortSignal.timeout(VOLUME_CHECK_MS));
  if (refused !== null) {
    throw conflict(
      "safety_backup_impossible",
      `A safety backup of this volume can't be taken: ${refused.message} Or import without a safety backup, if you can do without one.`,
      undefined,
      { path: refused.path },
    );
  }
}

function filesAction(
  deps: AppDeps,
  target: ServiceTarget,
  { confirm: _confirm, ...request }: FilesImport,
  source: ImportSource,
  workDir: string,
  { access, actorEmail }: Requester,
): EnqueueInput {
  const stillAllowed = holdToRequester(deps, access, target);
  return {
    type: backupActionTypes.importFiles,
    title: `Import files into volume ${request.volumeName} of ${target.projectName}/${target.serviceName}`,
    ...target,
    actorEmail,
    run: async (ctx) => {
      await stillAllowed();
      await performFilesImport(deps, { ...request, target, source, workDir, actorEmail }, ctx);
    },
  };
}

/** Unpacks an archive sent from a browser into one of the service's volumes. */
export async function importUploadedFiles(
  deps: AppDeps,
  target: ServiceTarget,
  query: z.output<typeof uploadFilesQuery>,
  upload: Upload,
  requester: Requester,
): Promise<ActionRow> {
  const request: FilesImport = {
    ...query,
    stripTopFolder: query.stripTopFolder === "true",
    // A backup outlives the project it is of, and nothing is to be left of a sandbox.
    safetyBackup: query.safetyBackup === "true" && !isSandboxKey(requester.access.principal),
  };
  await assertFilesImportAllowed(deps, target, request, requester.access);
  await assertSafetyBackupPossible(deps, target, request);
  await assertUploadFits(deps, upload);
  return enqueueInFolder(deps, async (folder) => {
    const file = await receiveFile(upload, folder);
    await assertFilesImportAllowed(deps, target, request, requester.access);
    const source: ImportSource = { type: "upload", name: uploadedName(query.fileName), file };
    return filesAction(deps, target, request, source, folder, requester);
  });
}

/** Unpacks an archive that is already at a storage provider. */
export async function importStoredFiles(
  deps: AppDeps,
  target: ServiceTarget,
  request: ImportFilesFields,
  requester: Requester,
): Promise<ActionRow> {
  requireStoredFiles(requester.access);
  await assertFilesImportAllowed(deps, target, request, requester.access);
  await assertSafetyBackupPossible(deps, target, request);
  const source: ImportSource = {
    type: "stored",
    path: request.path,
    provider: requireReadyProvider(deps, request.storageProviderId),
  };
  return enqueueInFolder(deps, async (folder) =>
    filesAction(deps, target, request, source, folder, requester),
  );
}
