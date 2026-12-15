import { z } from "zod";
import { backupDatabaseName, storageProviderChoice, storedFilePath, typedConfirmation } from "./backups";
import { resourceName } from "./common";
import type { DatabaseEngine } from "./databases";
import { isSupportedArchiveName } from "./service-tabs/source";

/** The engines whose own client reads a plain SQL file. */
export const sqlImportEngines = ["postgres", "mysql", "mariadb"] as const satisfies readonly DatabaseEngine[];

export const engineImportsSql = (engine: DatabaseEngine): boolean =>
  (sqlImportEngines as readonly DatabaseEngine[]).includes(engine);

/** The largest file a browser may send. A larger one is read from a storage provider instead. */
export const MAX_IMPORT_UPLOAD_BYTES = 4 * 1024 ** 3;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects
const PLAIN_TEXT = /^[^\u0000-\u001f\u007f]*$/;

const importedFileName = z
  .string("Required")
  .min(1, "Required")
  .max(255, "This is too long")
  .regex(PLAIN_TEXT, "Must not contain control characters");

/** A choice in the address of an upload, whose body is the file itself. */
const queryFlag = (fallback: "true" | "false") => z.enum(["true", "false"]).default(fallback);

/** POST .../import/sql/upload. The body is the file: SQL text, as it is or compressed with gzip. */
export const uploadSqlQuery = z.object({
  fileName: importedFileName,
  /** The database the file goes into, which has to exist. */
  databaseName: backupDatabaseName,
  /** Removes what the database holds first, for a file that only creates and never replaces. */
  emptyFirst: queryFlag("false"),
  confirm: typedConfirmation,
});
export type UploadSqlQuery = z.input<typeof uploadSqlQuery>;

/** POST .../import/sql: the same, with a file already at a storage provider. */
export const importSqlRequest = z.object({
  storageProviderId: storageProviderChoice,
  path: storedFilePath,
  databaseName: backupDatabaseName,
  emptyFirst: z.boolean().default(false),
  confirm: typedConfirmation,
});
export type ImportSqlRequest = z.input<typeof importSqlRequest>;
export type ImportSqlFields = z.output<typeof importSqlRequest>;

const FOLDER_RULE = "Use the path of a folder, with no . or .. in it";

/** A folder inside a volume, counted from the volume's own root. Empty for the root itself. */
export const volumeFolder = z
  .string()
  .trim()
  .max(512, "This is too long")
  .regex(PLAIN_TEXT, "Must not contain control characters")
  .transform((value) => value.replace(/^\/+/, "").replace(/\/+$/, ""))
  .refine(
    (value) =>
      value === "" ||
      (!value.includes("\\") &&
        value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")),
    FOLDER_RULE,
  );

const ARCHIVE_RULE = "Use a zip, tar, 7z or rar archive";

/** POST .../import/files/upload. The body is the archive. */
export const uploadFilesQuery = z.object({
  fileName: importedFileName.refine(isSupportedArchiveName, ARCHIVE_RULE),
  volumeName: resourceName,
  folder: volumeFolder.default(""),
  /** Leaves out the one folder an archive often wraps everything in. */
  stripTopFolder: queryFlag("false"),
  /** Stores a copy of the volume first, when the folder already holds something. */
  safetyBackup: queryFlag("true"),
  confirm: typedConfirmation,
});
export type UploadFilesQuery = z.input<typeof uploadFilesQuery>;

/** POST .../import/files: the same, with an archive already at a storage provider. */
export const importFilesRequest = z.object({
  storageProviderId: storageProviderChoice,
  path: storedFilePath.refine(isSupportedArchiveName, ARCHIVE_RULE),
  volumeName: resourceName,
  folder: volumeFolder.default(""),
  stripTopFolder: z.boolean().default(false),
  safetyBackup: z.boolean().default(true),
  confirm: typedConfirmation,
});
export type ImportFilesRequest = z.input<typeof importFilesRequest>;
export type ImportFilesFields = z.output<typeof importFilesRequest>;

/** GET .../import: what can be brought into this service, and how. */
export const importOptions = z.object({
  /** The service is a database whose client reads SQL files. */
  sql: z.boolean(),
  /** The volumes the deployed version mounts, with where. Empty for a database. */
  volumes: z.array(z.object({ name: z.string(), path: z.string() })),
  /** The caller may name a file at a storage provider, where every project's files are. */
  fromStorage: z.boolean(),
  maxUploadBytes: z.number().int().positive(),
});
export type ImportOptions = z.infer<typeof importOptions>;
