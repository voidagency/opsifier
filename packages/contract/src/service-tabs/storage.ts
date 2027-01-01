import { z } from "zod";
import { resourceName, wholeNumber } from "../common";
import { servicePath } from "../services";

const MAX_PATH_CHARS = 4096;
/** Below the API's body limit, so the content of a large file still fits in one request. */
const MAX_FILE_CHARS = 900 * 1024;
export const MAX_MOUNTS = 64;

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** `/a/b` and nothing that spells the same place differently: no `.`, `..`, `//` or trailing slash. */
export function isCleanAbsolutePath(path: string): boolean {
  if (!path.startsWith("/") || hasControlCharacter(path)) {
    return false;
  }
  return (
    path === "/" ||
    path
      .slice(1)
      .split("/")
      .every((segment) => segment !== "" && segment !== "." && segment !== "..")
  );
}

/** The kernel's own filesystems. Docker refuses to cover them, so the mistake is caught at save time. */
const isContainerMountable = (path: string): boolean =>
  !["/", "/proc", "/sys", "/dev"].includes(path) && !path.startsWith("/proc/") && !path.startsWith("/sys/");

const cleanAbsolutePath = z
  .string()
  .min(1, "Required")
  .max(MAX_PATH_CHARS, "This is too long")
  .refine(isCleanAbsolutePath, "Use an absolute path such as /data, with no . or .. in it");

/** Where something is mounted in a container. */
export const containerPath = cleanAbsolutePath.refine(
  isContainerMountable,
  "Docker can't mount over this path",
);

export const bindMountSpec = z.object({
  type: z.literal("bind"),
  hostPath: cleanAbsolutePath,
  mountPath: containerPath,
  /**
   * Set once a person has confirmed that this mount exposes the panel's data directory or the Docker
   * socket, which hands the container control of the server.
   */
  acknowledgeRisk: z.boolean().default(false),
});

export const volumeMountSpec = z.object({
  type: z.literal("volume"),
  name: resourceName,
  mountPath: containerPath,
});

export const fileMountSpec = z.object({
  type: z.literal("file"),
  mountPath: containerPath,
  content: z.string().max(MAX_FILE_CHARS, "This is too long").default(""),
});

/** A host directory, a named Docker volume, or a file whose content the panel keeps. */
export const mountSpec = z.discriminatedUnion("type", [bindMountSpec, volumeMountSpec, fileMountSpec]);
export type MountSpec = z.infer<typeof mountSpec>;

/** One mount of a service, by its position in the list. */
export const mountItemPath = servicePath.extend({ index: wholeNumber(0, 999) });

/** What a bind mount would expose. Null when it is an ordinary host path. */
export const mountRisk = z.enum(["docker-socket", "data-directory"]);
export type MountRisk = z.infer<typeof mountRisk>;

export const mountEntry = z.discriminatedUnion("type", [
  bindMountSpec.extend({ risk: mountRisk.nullable() }),
  volumeMountSpec,
  fileMountSpec,
]);
export type MountEntry = z.infer<typeof mountEntry>;

/** GET /api/v1/projects/{project}/services/{service}/storage, and the answer to every change. */
export const storageDocument = z.object({ mounts: z.array(mountEntry) });
export type StorageDocument = z.infer<typeof storageDocument>;

/** A folder no mount holds, where a service wrote something since it started. */
export const unkeptFolder = z.object({
  path: z.string(),
  files: z.number().int().positive(),
  bytes: z.number().int().nonnegative(),
  lastWrittenAt: z.string(),
  /** The image has this folder too. On a volume, what a later version changes there no longer shows. */
  inImage: z.boolean(),
});
export type UnkeptFolder = z.infer<typeof unkeptFolder>;

/**
 * GET /api/v1/projects/{project}/services/{service}/storage/unkept: what goes with the container that runs, at the
 * next deployment, restart or stop. Temporary files, caches and logs are left out, and so is what it wrote while it
 * started.
 */
export const unkeptFiles = z.object({
  /** Null when there was nothing to look at: a service that isn't running, or one that is not an app. */
  lookedAt: z.string().nullable(),
  folders: z.array(unkeptFolder),
  /** How many more folders there are. */
  others: z.number().int().nonnegative(),
  /** It wrote too many files for all of them to be looked at: there can be more of them than this says. */
  partial: z.boolean(),
  /** Folders the image keeps apart for its data, with nothing mounted there: they start empty each time. */
  dataFolders: z.array(z.string()),
});
export type UnkeptFiles = z.infer<typeof unkeptFiles>;
