import { join } from "node:path";
import type { RegistryDisk } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { volumeName } from "../services/compile/mounts";
import { deviceOf, hasDiskOfItsOwn } from "../services/own-disk";
import { serviceDir } from "../services/service";
import { type RegistryRecord, targetOf } from "./record";

export interface ImagesFolder {
  path: string;
  /** Null for a registry that never ran: there is no folder yet, and none is missing. */
  disk: RegistryDisk | null;
}

/**
 * Where the images of a registry are, as this panel sees it. Docker still knows the volume of one that ran:
 * when its folder has gone all the same, a disk is not where it was.
 */
export async function findImages(
  deps: Pick<AppDeps, "config" | "docker">,
  record: RegistryRecord,
): Promise<ImagesFolder | null> {
  const mount = record.spec.mounts.find(({ type }) => type === "volume");
  if (mount?.type !== "volume") {
    return null;
  }
  const { projectName, serviceName } = targetOf(record);
  const folder = serviceDir(deps, projectName, serviceName);
  const path = join(folder, "volumes", mount.name);
  if ((await deviceOf(path)) !== null) {
    return { path, disk: (await hasDiskOfItsOwn(folder)) ? "own" : "server" };
  }
  const isKnown =
    (await deps.docker.inspectVolume(volumeName(projectName, serviceName, mount.name))) !== null;
  return { path, disk: isKnown ? "missing" : null };
}
