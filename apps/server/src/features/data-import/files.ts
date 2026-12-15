import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { whatMayRemain } from "../backups/restore";
import {
  describeFailure,
  freeBytes,
  humanSize,
  progressLogger,
  SPACE_MARGIN_BYTES,
  takeVolumeBackup,
} from "../backups/run";
import { mountedVolumes } from "../backups/service";
import { qualifiedName } from "../services/compile";
import { requireService, type ServiceTarget } from "../services/service";
import { type CheckedArchive, checkArchive, sendArchive } from "./archive-file";
import { openRecord } from "./record";
import { assertRoomFor, type ImportSource, localFileOf, nameOf, safetyProvider } from "./source";
import { lookAtFolder, unpackInFolder } from "./volume-folder";

export interface FilesImportRequest {
  target: ServiceTarget;
  volumeName: string;
  /** Inside the volume. Empty for its root. */
  folder: string;
  stripTopFolder: boolean;
  safetyBackup: boolean;
  source: ImportSource;
  /** Holds the files of this import, and is removed with it. */
  workDir: string;
  actorEmail: string | undefined;
}

const counted = (count: number, what: string): string =>
  `${count.toLocaleString("en")} ${what}${count === 1 ? "" : "s"}`;

function describeArchive({ content, rules }: CheckedArchive, owner: string, ctx: ActionContext): void {
  const { files, folders, links, bytes, topFolder, convertedName, closed } = content;
  ctx.log(
    `The archive is complete: ${counted(files, "file")}, ${counted(folders, "folder")}, ${humanSize(bytes)}`,
  );
  if (topFolder !== null) {
    ctx.log(
      rules.stripTopFolder
        ? `Leaving out its top folder, ${topFolder}`
        : `Everything in it is in one folder, ${topFolder}, which is kept`,
    );
  }
  if (convertedName !== null) {
    ctx.log(`Its names are written the way old zip programs do, and were converted: ${convertedName}`);
  }
  if (links > 0) {
    ctx.log(
      `It holds ${counted(links, "symbolic link")}. A backup of this volume refuses links, so none will work while they are in it.`,
    );
  }
  if (owner.startsWith("0:") && closed > 0) {
    ctx.log(
      `The folder belongs to root, so everything imported will too, and the archive closes ${closed.toLocaleString("en")} of its files and folders to other users. If the app runs as one of those, it can't read them until chown gives them to it.`,
    );
  }
}

/**
 * Unpacks an archive made elsewhere into a volume, next to what is there. The whole archive is read
 * first. The files are then written by the service's own container, as whoever has the folder: they
 * belong to the right user, and no link the application left there can lead the panel out of it.
 */
export async function performFilesImport(
  deps: AppDeps,
  request: FilesImportRequest,
  ctx: ActionContext,
): Promise<void> {
  const { target, volumeName, folder, source, workDir, actorEmail } = request;
  const volume = mountedVolumes(deps, target, requireService(deps, target)).find(
    ({ name }) => name === volumeName,
  );
  if (volume === undefined) {
    throw new Error("This service no longer has this volume.");
  }
  const at = { mountPath: volume.path, folder };
  const service = qualifiedName(target.projectName, target.serviceName);
  const where = folder === "" ? `volume ${volumeName}` : `${folder} in volume ${volumeName}`;
  const entry = openRecord(deps, ctx, { kind: "volume", target, source, volumeName, actorEmail });
  let safetyBackupId: string | null = null;
  let writing = false;

  try {
    ctx.log(`Import of ${nameOf(source)} into ${where}`);
    const { owner, holdsFiles } = await lookAtFolder(deps, service, at, ctx.signal);

    const file = await localFileOf(deps, source, workDir, ctx);
    ctx.log("Reading the whole archive before anything is written");
    const room = Math.max(0, (await freeBytes(deps.config.dataDir)) - SPACE_MARGIN_BYTES);
    const archive = await checkArchive(
      deps,
      file,
      { stripTopFolder: request.stripTopFolder, maxBytes: room },
      ctx.signal,
    );
    describeArchive(archive, owner, ctx);

    if (holdsFiles && request.safetyBackup) {
      entry.enter("safety");
      ctx.log("Taking a safety backup of the volume");
      safetyBackupId = await takeSafetyBackup(deps, target, volumeName, ctx);
    }
    // The backup is on the same disk, and the application may have written since.
    await assertRoomFor(deps, archive.content.bytes);

    entry.enter("importing", { safetyBackupId });
    ctx.log(`Unpacking into ${where}. A file of the same name is replaced, and the others stay.`);
    writing = true;
    const report = progressLogger(ctx, "Unpacked", archive.content.bytes);
    await sendArchive(
      deps,
      archive,
      (stream, signal) => unpackInFolder(deps, service, at, owner, stream, ctx, signal),
      ctx.signal,
      report,
    );
    entry.succeed();
    ctx.log(`Imported ${nameOf(source)} into ${where}`);
  } catch (error) {
    if (!writing) {
      entry.fail(error);
      throw error;
    }
    const remains = whatMayRemain(safetyBackupId);
    ctx.log(remains);
    const failure = ctx.signal.aborted
      ? error
      : new Error(`The archive could not be unpacked in full. ${remains} ${describeFailure(error)}`);
    entry.fail(failure);
    throw failure;
  }
}

async function takeSafetyBackup(
  deps: AppDeps,
  target: ServiceTarget,
  volumeName: string,
  ctx: ActionContext,
): Promise<string> {
  try {
    const { id } = await takeVolumeBackup(
      deps,
      {
        target,
        volumeName,
        provider: safetyProvider(deps),
        directory: `safety/${target.projectName}/${target.serviceName}`,
        origin: "safety",
        configId: null,
        name: "Before import",
      },
      ctx,
    );
    return id;
  } catch (error) {
    ctx.signal.throwIfAborted();
    throw new Error(
      `Nothing was imported, because the safety backup could not be taken: ${describeFailure(error)} If you can do without one, import again and leave it out.`,
    );
  }
}
