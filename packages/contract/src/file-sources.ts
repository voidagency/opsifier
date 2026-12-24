import { z } from "zod";
import { typedConfirmation } from "./backups";
import { resourceName } from "./common";
import { volumeFolder } from "./data-import";
import { sshHost, sshPort } from "./known-hosts";
import { servicePath } from "./services";

/**
 * A folder of another server that a volume takes its files from, over SSH. It only ever goes that way,
 * and the key made for it opens nothing on that server but reading that one folder.
 */

/** Other servers a service can take files from. */
export const MAX_FILE_SOURCES = 10;
const MAX_EXCLUDED = 50;
/** Files named of each kind, to show what the counts are made of. */
export const FILE_SOURCE_EXAMPLES = 10;

/** Of the files here, how many a copy may delete before it stops, unless it is told otherwise. */
export const DEFAULT_DELETE_LIMIT_PERCENT = 10;

const sourceUser = z
  .string()
  .trim()
  .min(1, "Required")
  .max(64, "This is too long")
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/, "Use the name of an account, such as deploy");

/**
 * The folder on the other server. It is written in the line that limits the key, inside two kinds of
 * quotes, so none of what would end them can be in it.
 */
const sourceFolder = z
  .string()
  .trim()
  .min(1, "Required")
  .max(512, "This is too long")
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects
  .regex(/^\/[^\u0000-\u001f\u007f'"\\]*$/, "Use a full path, such as /var/www/site/files, with no quotes")
  .transform((path) => path.replace(/\/+/g, "/").replace(/(?<=.)\/$/, ""))
  .refine((path) => path !== "/", "Use a folder, not the whole server")
  .refine(
    (path) => path.split("/").every((segment) => segment !== "." && segment !== ".."),
    "Use the path of a folder, with no . or .. in it",
  );

const excludedFolder = volumeFolder.refine(
  (folder) => folder !== "" && !/[*?[\]]/.test(folder),
  "Use the path of a folder, such as cache/images",
);

const excludedFolders = z
  .array(excludedFolder)
  .max(MAX_EXCLUDED, `At most ${MAX_EXCLUDED} folders`)
  .transform((folders) => [...new Set(folders)]);

/** POST and PUT .../file-sources: where the files are, and where they go. */
export const saveFileSourceRequest = z.object({
  host: sshHost,
  port: sshPort.default(22),
  user: sourceUser,
  sourceFolder,
  volumeName: resourceName,
  /** Inside the volume. Empty for its root. */
  folder: volumeFolder.default(""),
  /** Folders of the source that are neither copied nor deleted here, counted from the folder copied. */
  exclude: excludedFolders.default([]),
});
export type SaveFileSourceRequest = z.input<typeof saveFileSourceRequest>;
export type FileSourceSettings = z.output<typeof saveFileSourceRequest>;

/** `new`: only there. `changed`: in both, and not the same. `extra`: only here. */
export const fileChange = z.enum(["new", "changed", "extra"]);
export type FileChange = z.infer<typeof fileChange>;

export const fileExample = z.object({ change: fileChange, path: z.string() });
export type FileExample = z.infer<typeof fileExample>;

/** What the two folders have and don't have in common, with the excluded folders left out of every count. */
export const fileComparison = z.object({
  comparedAt: z.iso.datetime(),
  /** Files there, and what they weigh. */
  sourceFiles: z.number().int(),
  sourceBytes: z.number(),
  /** Files here. Null when `extraFiles` is, as they are among them. */
  localFiles: z.number().int().nullable(),
  newFiles: z.number().int(),
  changedFiles: z.number().int(),
  /**
   * Files here that aren't there. They stay, unless a copy is asked to delete them. Null when some folder
   * could not be read: what is only here can't be told then, and a copy asked to delete it is refused.
   */
  extraFiles: z.number().int().nullable(),
  /** What the new and the changed ones weigh. */
  copyBytes: z.number(),
  /** Symbolic links and other things that aren't files. They are never copied. */
  leftOut: z.number().int(),
  /** Folders that could not be read, there or here. What is in them is in none of the counts. */
  problems: z.array(z.string()),
  examples: z.array(fileExample),
});
export type FileComparison = z.infer<typeof fileComparison>;

export const fileCopy = z.object({
  actionId: z.string(),
  /** When it ended, or when it began for one that has not. */
  finishedAt: z.iso.datetime(),
  /**
   * `partial`: some files could not be read there or written here, and the others were copied.
   * `unfinished`: it is under way, or the panel stopped in the middle of it.
   */
  outcome: z.enum(["succeeded", "partial", "failed", "cancelled", "unfinished"]),
  copiedFiles: z.number().int(),
  copiedBytes: z.number(),
  deletedFiles: z.number().int(),
});
export type FileCopy = z.infer<typeof fileCopy>;

/** GET .../file-sources */
export const fileSource = z.object({
  id: z.string(),
  host: z.string(),
  port: z.number().int(),
  user: z.string(),
  sourceFolder: z.string(),
  volumeName: z.string(),
  folder: z.string(),
  exclude: z.array(z.string()),
  /** The one line to add to the account's `~/.ssh/authorized_keys`: the key, and all that it may do. */
  authorizedKey: z.string(),
  /** As `ssh-keygen -lf` prints it. */
  keyFingerprint: z.string(),
  /** Whether somebody has confirmed the identity of that server, under Known hosts. */
  hostKnown: z.boolean(),
  /** Whether the service still has the volume the files go to. */
  volumeMounted: z.boolean(),
  lastComparison: fileComparison.nullable(),
  lastCopy: fileCopy.nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type FileSource = z.infer<typeof fileSource>;

export const fileSourceList = z.object({
  items: z.array(fileSource),
  /** The volumes the deployed version mounts, with where. */
  volumes: z.array(z.object({ name: z.string(), path: z.string() })),
});
export type FileSourceList = z.infer<typeof fileSourceList>;

const AFTER_COPY = {
  failed: "copy-failed",
  partial: "copy-partial",
  cancelled: "copy-cancelled",
  unfinished: "copy-unfinished",
  succeeded: "copied",
} as const satisfies Record<FileCopy["outcome"], string>;

/** `same` and `differs` are what the last comparison found, and `unread` that it could not see everything. */
export type FileSourceStanding =
  | "no-volume"
  | "unconfirmed"
  | "never"
  | (typeof AFTER_COPY)[FileCopy["outcome"]]
  | "unread"
  | "same"
  | "differs";

type Known = Pick<FileSource, "hostKnown" | "volumeMounted" | "lastComparison" | "lastCopy">;

/** Whether the figures of the last comparison still describe the two folders: a copy has changed one since. */
export const isComparisonCurrent = ({
  lastComparison,
  lastCopy,
}: Pick<Known, "lastComparison" | "lastCopy">): boolean =>
  lastComparison !== null && (lastCopy === null || lastCopy.finishedAt < lastComparison.comparedAt);

/** How one source stands: what keeps it from working comes first, then the last thing that was done. */
export function fileSourceStanding(source: Known): FileSourceStanding {
  const { lastComparison, lastCopy } = source;
  if (!source.volumeMounted) {
    return "no-volume";
  }
  if (!source.hostKnown) {
    return "unconfirmed";
  }
  if (lastCopy !== null && !isComparisonCurrent(source)) {
    return AFTER_COPY[lastCopy.outcome];
  }
  if (lastComparison === null) {
    return "never";
  }
  if (lastComparison.problems.length > 0) {
    return "unread";
  }
  return lastComparison.newFiles + lastComparison.changedFiles === 0 ? "same" : "differs";
}

/** POST .../file-sources/{source}/copy */
export const copyFilesRequest = z.object({
  /** Deletes the files here that aren't there, once every other one has arrived. */
  deleteExtra: z.boolean().default(false),
  /** Stops before anything is changed when more than this share of the files here would be deleted. */
  deleteLimitPercent: z
    .number()
    .int()
    .min(1, "Between 1 and 100")
    .max(100, "Between 1 and 100")
    .default(DEFAULT_DELETE_LIMIT_PERCENT),
  /** Stores a copy of the volume first, when a file of it is to be replaced or deleted. */
  safetyBackup: z.boolean().default(true),
  /** The name of the volume. */
  confirm: typedConfirmation,
});
export type CopyFilesRequest = z.input<typeof copyFilesRequest>;
export type CopyFilesFields = z.output<typeof copyFilesRequest>;

export const fileSourcePath = servicePath.extend({ source: z.string().min(1).max(64) });

export const fileSourceActionTypes = {
  settings: "service.file-source",
  compare: "service.files-compare",
  copy: "service.files-copy",
} as const;

/** Folders worth leaving alone in a kind of folder that can be told by its path. */
const PRESETS: ReadonlyArray<{ folder: RegExp; exclude: readonly string[] }> = [
  // Where Drupal keeps what people send it: it makes four of these again by itself, and the fifth is private.
  { folder: /\/sites\/[^/]+\/files\/?$/, exclude: ["private", "css", "js", "styles", "php"] },
];

/** The folders to propose leaving out of a copy. Only ever a proposal, which whoever sets it up can change. */
export const suggestedExclusions = (folder: string): string[] => [
  ...(PRESETS.find((preset) => preset.folder.test(folder.trim()))?.exclude ?? []),
];
