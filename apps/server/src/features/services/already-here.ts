import type { AppDeps } from "../../core/context";
import { rightTo, typedPrint } from "../registry/projects/right";
import { listReleaseImages } from "../releases/repo";
import type { StoredSource } from "../service-tabs/source/stored";
import { repositoryOf } from "./image-identity";
import { findService } from "./repo";
import type { ServiceTarget } from "./service";

const digestOf = (reference: string): string | null => reference.split("@", 2)[1] ?? null;

/** Whether both are written with the digest of one image, under the same name of the same registry. */
export const isSameImage = (one: string, other: string): boolean =>
  digestOf(one) !== null && digestOf(one) === digestOf(other) && repositoryOf(one) === repositoryOf(other);

/**
 * Whether this server has the very image a reference names, which only one with its digest can say. A digest
 * can stand for several builds, and `platform` is the one that is wanted, such as `linux/amd64`.
 */
export async function isOnServer(
  deps: Pick<AppDeps, "docker">,
  reference: string,
  platform?: string,
): Promise<boolean> {
  if (digestOf(reference) === null) {
    return false;
  }
  const image = await deps.docker.inspectImage(reference);
  const isIt = image?.digests.some((digest) => isSameImage(digest, reference)) ?? false;
  return isIt && (platform === undefined || platform.split("/")[1] === image?.architecture);
}

/** Whether this very service ran that image before, or keeps it to go back to. */
function ranBefore(deps: Pick<AppDeps, "db">, target: ServiceTarget, asked: string): boolean {
  const record = findService(deps.db, target.projectName, target.serviceName);
  const deployed = record?.deployed?.digest ?? null;
  return (
    (deployed !== null && isSameImage(deployed, asked)) ||
    listReleaseImages(deps.db).some(
      ({ serviceId, digest }) => serviceId === record?.id && digest !== null && isSameImage(digest, asked),
    )
  );
}

/** Whether its registry gave this service that image before, for the very name and password it has now. */
function wasAccepted(
  deps: Pick<AppDeps, "db" | "secrets">,
  target: ServiceTarget,
  source: StoredSource,
  asked: string,
): boolean {
  const print = typedPrint(deps, source, asked);
  const record = findService(deps.db, target.projectName, target.serviceName);
  return print !== null && record?.deployed?.acceptedAs === print;
}

/**
 * Whether a deployment can do without the registry of an image: it is written with its digest, so it can only
 * be this one, this server has it, and the service has a right to it that the registry need not confirm. That
 * the server has it is no such right: another project may have pulled it with a password of its own. One is
 * that the panel opens the image to the project now. In a registry of this panel that doesn't, only a name and a
 * password it took before will do, since anything can be typed. In any other, that this service ran it before.
 */
export async function isAlreadyHere(
  deps: Pick<AppDeps, "db" | "docker" | "secrets">,
  target: ServiceTarget,
  source: Extract<StoredSource, { type: "image" }>,
  asked: string,
): Promise<boolean> {
  const { kind } = rightTo(deps, target.projectName, asked);
  const hasRight =
    kind === "open" ||
    (kind === "none" ? ranBefore(deps, target, asked) : wasAccepted(deps, target, source, asked));
  return hasRight && (await isOnServer(deps, asked));
}
