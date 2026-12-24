import { openAsBlob } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { ClientError, type ServiceRef } from "@opsifier/client";
import { type ImportOptions, isSupportedArchiveName } from "@opsifier/contract";
import { renderTable, sizeText } from "./format";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  confirmValue,
  type Form,
  label,
  onlyService,
  runForm,
  serviceBefore,
  started,
  textFlag,
  usage,
  waitOption,
} from "./shared";

/**
 * Brings a file made elsewhere into a service: SQL into a database, an archive into a volume. It is sent
 * from this machine, or read from a storage provider by the panel itself with `--provider`.
 */

async function showOptions(context: CommandContext, next: number): Promise<CommandResult> {
  const { t } = context;
  const target = await onlyService(context, next);
  const options = await context.api.importOptions(target);
  return {
    data: options,
    text: () => {
      const size = sizeText(options.maxUploadBytes);
      if (options.sql) {
        return t("import.takesSql", { target: label(target), size });
      }
      if (options.volumes.length === 0) {
        return t("import.takesNothing", { target: label(target) });
      }
      return [
        t("import.takesFiles", { target: label(target), size }),
        renderTable(
          [t("col.volume"), t("col.path")],
          options.volumes.map(({ name, path }) => [name, path]),
        ),
      ].join("\n");
    },
  };
}

/** The exact name of what the file goes into, given with --confirm before anything is sent. */
export function confirmName(context: CommandContext, name: string, message: string): void {
  if (confirmValue(context, message) !== name) {
    throw new ClientError("confirmation_mismatch", context.t("import.confirmName", { name }), 409);
  }
}

/** A file of this machine, read from the disk as it is sent, so that its size costs no memory. */
async function fileToSend(context: CommandContext, file: string, limit: number): Promise<Blob> {
  const { t } = context;
  const path = resolve(context.cwd, file);
  let blob: Blob;
  try {
    if (!(await stat(path)).isFile()) {
      throw new Error(t("import.notAFile"));
    }
    blob = await openAsBlob(path);
  } catch (error) {
    throw usage(t("usage.dataFile", { file, reason: (error as Error).message }));
  }
  if (blob.size === 0) {
    throw usage(t("import.empty", { file }));
  }
  if (blob.size > limit) {
    throw usage(t("import.tooLarge", { file, size: sizeText(blob.size), max: sizeText(limit) }));
  }
  return blob;
}

function sayWhatIsSent(context: CommandContext, file: string, { size }: Blob, target: ServiceRef): void {
  if (context.mode === "text") {
    context.print(
      context.styles.dim(
        context.t("import.sending", { file: basename(file), size: sizeText(size), target: label(target) }),
      ),
    );
  }
}

/** A storage provider by its id, or by its name when no other has the same one. */
async function providerNamed(context: CommandContext, target: ServiceRef, wanted: string): Promise<string> {
  const { t, api } = context;
  const { options } = await api.storagePlaces(target);
  const [found, ...others] = options.some(({ id }) => id === wanted)
    ? [{ id: wanted }]
    : options.filter(({ name }) => name === wanted);
  if (found === undefined) {
    const names = options.map(({ name }) => name).join(", ");
    throw new ClientError(
      "unknown_provider",
      t("import.unknownProvider", { name: wanted, names: names || "-" }),
      404,
    );
  }
  if (others.length > 0) {
    const ids = [found, ...others].map(({ id }) => id).join(", ");
    throw usage(t("usage.sameProviders", { name: wanted, ids }));
  }
  return found.id;
}

async function importSql(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, api, flags } = context;
  const { target, value: file } = await serviceBefore(context, next, "<file>");
  const options = await api.importOptions(target);
  if (!options.sql) {
    throw new ClientError("not_a_database", t("import.noSql", { target: label(target) }), 409);
  }
  const databaseName = textFlag(context, "database") ?? (await api.credentials(target)).databaseName;
  if (databaseName === null) {
    throw usage(t("usage.importDatabase"));
  }
  const emptyFirst = flags["empty-first"] === true;
  confirmName(
    context,
    databaseName,
    t(emptyFirst ? "confirm.importSqlEmpty" : "confirm.importSql", {
      file: basename(file),
      name: databaseName,
      target: label(target),
    }),
  );

  const provider = textFlag(context, "provider");
  const common = { databaseName, confirm: databaseName };
  if (provider !== undefined) {
    const storageProviderId = await providerNamed(context, target, provider);
    const action = await api.importSql(target, { ...common, storageProviderId, path: file, emptyFirst });
    return started(context, action, "import.queued", label(target), { file: basename(file) });
  }
  const body = await fileToSend(context, file, options.maxUploadBytes);
  sayWhatIsSent(context, file, body, target);
  const action = await api.uploadSql(
    target,
    body,
    { ...common, fileName: basename(file), emptyFirst: emptyFirst ? "true" : "false" },
    context.signal,
  );
  return started(context, action, "import.queued", label(target), { file: basename(file) });
}

/** The volume the archive goes into: the only one there is, or the one named. */
export function volumeOf(
  context: CommandContext,
  target: ServiceRef,
  volumes: ImportOptions["volumes"],
): string {
  const { t } = context;
  const names = volumes.map(({ name }) => name);
  const wanted = textFlag(context, "volume");
  const [only, ...others] = names;
  if (only === undefined) {
    throw new ClientError("volume_missing", t("import.noVolume", { target: label(target) }), 409);
  }
  if (wanted === undefined) {
    if (others.length > 0) {
      throw usage(t("usage.importVolume", { names: names.join(", ") }));
    }
    return only;
  }
  if (!names.includes(wanted)) {
    throw new ClientError(
      "unknown_volume",
      t("import.unknownVolume", { name: wanted, target: label(target), names: names.join(", ") }),
      404,
    );
  }
  return wanted;
}

async function importFiles(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, api, flags } = context;
  const { target, value: archive } = await serviceBefore(context, next, "<archive>");
  if (!isSupportedArchiveName(archive)) {
    throw usage(t("usage.archive", { file: archive }));
  }
  const options = await api.importOptions(target);
  const volumeName = volumeOf(context, target, options.volumes);
  const folder = textFlag(context, "folder") ?? "";
  const stripTopFolder = flags["strip-top-folder"] === true;
  const safetyBackup = flags["no-safety-backup"] !== true;
  confirmName(
    context,
    volumeName,
    t(safetyBackup ? "confirm.importFiles" : "confirm.importFilesNoBackup", {
      file: basename(archive),
      name: volumeName,
      place: folder === "" ? volumeName : `${volumeName}/${folder.replace(/^\/+/, "")}`,
      target: label(target),
    }),
  );

  const provider = textFlag(context, "provider");
  const common = { volumeName, folder, confirm: volumeName };
  if (provider !== undefined) {
    const storageProviderId = await providerNamed(context, target, provider);
    const action = await api.importFiles(target, {
      ...common,
      storageProviderId,
      path: archive,
      stripTopFolder,
      safetyBackup,
    });
    return started(context, action, "import.queued", label(target), { file: basename(archive) });
  }
  const body = await fileToSend(context, archive, options.maxUploadBytes);
  sayWhatIsSent(context, archive, body, target);
  const action = await api.uploadFiles(
    target,
    body,
    {
      ...common,
      fileName: basename(archive),
      stripTopFolder: stripTopFolder ? "true" : "false",
      safetyBackup: safetyBackup ? "true" : "false",
    },
    context.signal,
  );
  return started(context, action, "import.queued", label(target), { file: basename(archive) });
}

const FORMS: Readonly<Record<string, Form>> = {
  "": { run: showOptions },
  sql: { flags: ["database", "empty-first", "provider", "confirm", "wait"], run: importSql },
  files: {
    flags: ["volume", "folder", "strip-top-folder", "no-safety-backup", "provider", "confirm", "wait"],
    run: importFiles,
  },
};

export const IMPORT_COMMAND: Command = {
  name: "import",
  group: "everyday",
  verbs: ["sql", "files"],
  args: "[<project>/<service>]",
  more: [
    "import sql [<project>/<service>] <file> [--database <name>] [--empty-first] [--provider <name>] --confirm <database> [--wait]",
    "import files [<project>/<service>] <archive> [--volume <name>] [--folder <path>] [--strip-top-folder] [--no-safety-backup] [--provider <name>] --confirm <volume> [--wait]",
  ],
  options: {
    database: { type: "string", description: "flag.importDatabase" },
    "empty-first": { type: "boolean", description: "flag.emptyFirst" },
    volume: { type: "string", description: "flag.importVolume" },
    folder: { type: "string", description: "flag.importFolder" },
    "strip-top-folder": { type: "boolean", description: "flag.stripTopFolder" },
    "no-safety-backup": { type: "boolean", description: "flag.noSafetyBackup" },
    provider: { type: "string", description: "flag.provider" },
    confirm: { type: "string", description: "flag.confirmImport" },
    ...waitOption,
  },
  run: (context) => runForm(context, "import", FORMS),
};
