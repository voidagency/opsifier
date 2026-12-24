import { lstat } from "node:fs/promises";
import {
  type CopyFilesFields,
  type FileSource,
  type FileSourceList,
  type FileSourceSettings,
  fileSourceActionTypes,
  MAX_FILE_SOURCES,
} from "@opsifier/contract";
import { nanoid } from "nanoid";
import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { badRequest, conflict, notFound } from "../../core/errors";
import { holdToRequester, requireHostAccessNow } from "../access/guard";
import { volumeDirectory } from "../backups/run";
import { assertConfirmation, assertNoUnresolvedRestore, mountedVolumes } from "../backups/service";
import type { Requester } from "../data-import/service";
import { isHostKnown } from "../known-hosts/service";
import { helperImage } from "../server/disk";
import { generateSshKeyPair, sshFingerprint } from "../service-tabs/source/build/ssh-key";
import { listActiveServiceActions, type ServiceRecord } from "../services/repo";
import { requireService, type ServiceTarget } from "../services/service";
import { authorizedKeyLine, FILE_SOURCE_KEY_CONTEXT } from "./key";
import {
  changeFileSource,
  deleteFileSource,
  type FileSourceRow,
  findFileSource,
  insertFileSource,
  type KeyPair,
  listFileSources,
} from "./repo";
import { performComparison, performCopy } from "./run";

type Volumes = FileSourceList["volumes"];

/** A database holds its volume open, and would not survive files changing under it. */
const volumesOf = (deps: AppDeps, target: ServiceTarget, record: ServiceRecord): Volumes =>
  record.spec.database === null ? mountedVolumes(deps, target, record) : [];

function toFileSource(deps: AppDeps, row: FileSourceRow, volumes: Volumes): FileSource {
  const { settings, publicKey } = row;
  return {
    id: row.id,
    ...settings,
    authorizedKey: authorizedKeyLine(settings, publicKey),
    keyFingerprint: sshFingerprint(publicKey),
    hostKnown: isHostKnown(deps, settings.host, settings.port),
    volumeMounted: volumes.some(({ name }) => name === settings.volumeName),
    lastComparison: row.lastComparison,
    lastCopy: row.lastCopy,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

export function listSources(deps: AppDeps, target: ServiceTarget): FileSourceList {
  const volumes = volumesOf(deps, target, requireService(deps, target));
  return { items: listFileSources(deps.db, target).map((row) => toFileSource(deps, row, volumes)), volumes };
}

function requireSource(deps: AppDeps, target: ServiceTarget, id: string): FileSourceRow {
  requireService(deps, target);
  const row = findFileSource(deps.db, target, id);
  if (row === undefined) {
    throw notFound("This source does not exist.");
  }
  return row;
}

function assertVolume(volumes: Volumes, volumeName: string, record: ServiceRecord): void {
  if (record.spec.database !== null) {
    throw conflict("import_not_available", "Files cannot be put under a database that is using its volume.");
  }
  if (!volumes.some(({ name }) => name === volumeName)) {
    throw badRequest("validation_failed", "Some fields need attention.", {
      volumeName: "This service does not have this volume, or is not deployed with it yet",
    });
  }
}

const describe = ({ user, host, sourceFolder }: FileSourceSettings): string =>
  `${sourceFolder} of ${user}@${host}`;

function recordChange(
  deps: AppDeps,
  target: ServiceTarget,
  title: string,
  actorEmail: string | undefined,
): void {
  deps.actions.record({ type: fileSourceActionTypes.settings, title, ...target, actorEmail });
}

function newKey(deps: AppDeps, { projectName, serviceName }: ServiceTarget): KeyPair {
  const { publicKey, privateKey } = generateSshKeyPair(`opsifier ${projectName}/${serviceName}`);
  return { publicKey, sealedPrivateKey: deps.secrets.seal(privateKey, FILE_SOURCE_KEY_CONTEXT) };
}

/** Makes the key that will read that folder. It opens nothing until its line is on the other server. */
export function createSource(
  deps: AppDeps,
  target: ServiceTarget,
  settings: FileSourceSettings,
  actorEmail: string | undefined,
): FileSource {
  const record = requireService(deps, target);
  const volumes = volumesOf(deps, target, record);
  assertVolume(volumes, settings.volumeName, record);
  if (listFileSources(deps.db, target).length >= MAX_FILE_SOURCES) {
    throw conflict("too_many_file_sources", `A service takes files from ${MAX_FILE_SOURCES} places at most.`);
  }
  const row: FileSourceRow = {
    id: nanoid(),
    projectName: target.projectName,
    serviceName: target.serviceName,
    settings,
    ...newKey(deps, target),
    lastComparison: null,
    lastCopy: null,
    createdBy: actorEmail ?? null,
    createdAt: new Date(deps.now()),
  };
  insertFileSource(deps.db, row);
  recordChange(deps, target, `Take files from ${describe(settings)}`, actorEmail);
  return toFileSource(deps, row, volumes);
}

/**
 * A key opens one folder for as long as it is there. The other server goes by the line it has, which names
 * the folder, and by the first one when there are two: the same key would go on reading the old folder, and
 * what is only in the new one would look deleted. So another folder takes another key.
 */
export function updateSource(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
  settings: FileSourceSettings,
  actorEmail: string | undefined,
): FileSource {
  const row = requireSource(deps, target, id);
  const record = requireService(deps, target);
  const volumes = volumesOf(deps, target, record);
  assertVolume(volumes, settings.volumeName, record);
  assertNotInUse(deps, target);
  const changed = {
    settings,
    ...(settings.sourceFolder === row.settings.sourceFolder ? {} : newKey(deps, target)),
  };
  changeFileSource(deps.db, id, changed);
  recordChange(deps, target, `Take files from ${describe(settings)}`, actorEmail);
  return toFileSource(deps, { ...row, ...changed, lastComparison: null, lastCopy: null }, volumes);
}

export function removeSource(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
  actorEmail: string | undefined,
): void {
  const row = requireSource(deps, target, id);
  assertNotInUse(deps, target);
  deleteFileSource(deps.db, id);
  recordChange(deps, target, `Stop taking files from ${describe(row.settings)}`, actorEmail);
}

/** What is under way was asked for with the settings there were. */
function assertNotInUse(deps: AppDeps, { projectName, serviceName }: ServiceTarget): void {
  const types: readonly string[] = [fileSourceActionTypes.compare, fileSourceActionTypes.copy];
  const busy = listActiveServiceActions(deps.db).some(
    (action) =>
      action.projectName === projectName && action.serviceName === serviceName && types.includes(action.type),
  );
  if (busy) {
    throw conflict("service_busy", "Files are being compared or copied. Wait for it to end, or cancel it.");
  }
}

/** Everything that can be known to be missing before the work is even queued. */
async function assertReady(
  deps: AppDeps,
  target: ServiceTarget,
  { settings }: FileSourceRow,
  { access }: Requester,
): Promise<void> {
  const record = requireService(deps, target);
  // What lands in a volume may well be what the service runs.
  await requireHostAccessNow(deps, access, target, record);
  assertVolume(volumesOf(deps, target, record), settings.volumeName, record);
  if (!isHostKnown(deps, settings.host, settings.port)) {
    throw badRequest(
      "ssh_host_unknown",
      `Opsifier does not know the identity of ${settings.host}. An administrator can add it under Settings, Known hosts.`,
      { host: "This server's identity is not on the list of known hosts" },
    );
  }
  const volume = await lstat(volumeDirectory(deps, target, settings.volumeName)).catch(() => null);
  if (volume?.isDirectory() !== true) {
    throw conflict("volume_missing", "This volume is not on the disk yet. Deploy the service once first.");
  }
  if ((await helperImage(deps)) === null) {
    throw conflict("host_operations_unavailable", "This panel has no image to run host operations with.");
  }
}

export async function startComparison(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
  requester: Requester,
): Promise<ActionRow> {
  const row = requireSource(deps, target, id);
  await assertReady(deps, target, row, requester);
  const stillAllowed = holdToRequester(deps, requester.access, target);
  return deps.actions.enqueue({
    type: fileSourceActionTypes.compare,
    title: `Compare the files of ${target.projectName}/${target.serviceName} with ${describe(row.settings)}`,
    ...target,
    actorEmail: requester.actorEmail,
    run: async (ctx) => {
      await stillAllowed();
      await performComparison(deps, target, id, ctx);
    },
  });
}

export async function startCopy(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
  { confirm, ...choices }: CopyFilesFields,
  requester: Requester,
): Promise<ActionRow> {
  const row = requireSource(deps, target, id);
  await assertReady(deps, target, row, requester);
  assertNoUnresolvedRestore(deps, target);
  assertConfirmation(confirm, row.settings.volumeName);
  const stillAllowed = holdToRequester(deps, requester.access, target);
  return deps.actions.enqueue({
    type: fileSourceActionTypes.copy,
    title: `Copy ${describe(row.settings)} into volume ${row.settings.volumeName} of ${target.projectName}/${target.serviceName}`,
    ...target,
    actorEmail: requester.actorEmail,
    run: async (ctx) => {
      await stillAllowed();
      await performCopy(deps, target, id, choices, ctx);
    },
  });
}
