import type { AppDeps } from "../../../core/context";
import type { RegistryAuth } from "../../../core/docker";
import { type AppError, conflict } from "../../../core/errors";
import { type Access, canSeeProject } from "../../access/rules";
import { imageRepository } from "../../compose/images";
import type { StoredSource } from "../../service-tabs/source/stored";
import { REGISTRY_SERVICES_USER } from "../../services/compile/registry";
import { repositoryOf } from "../../services/image-identity";
import { REGISTRY_PASSWORD_CONTEXT } from "../../services/spec";
import { covers, hostsOf, type KnownRegistry, knownRegistries, openTo } from "./known";

/** The base Docker Hub expects credentials to name, for images with no registry in their reference. */
const DOCKER_HUB = "https://index.docker.io/v1/";
/** Somebody waits for what this decides. */
const PROBE_MS = 10_000;

/** An image of a registry of this panel, and that registry. */
export interface FromPanel {
  registry: KnownRegistry;
  /** As the reference has it. */
  address: string;
  /** Its name in the registry. */
  image: string;
}

/**
 * What a project may do with an image it has no password for. `none`: it is not in a registry of this panel,
 * which has nothing to say of it. The panel decides this by project: the registry only knows one account for
 * all of them.
 */
export type Right =
  | { kind: "none" }
  | ({ kind: "open" } & FromPanel & { password: string | null })
  | ({ kind: "closed" } & FromPanel);

/** Null for an image that names no registry, which is one of Docker Hub's. */
export function addressOf(reference: string): { address: string; image: string } | null {
  const slash = reference.indexOf("/");
  const address = reference.slice(0, Math.max(0, slash));
  const isHost = address.includes(".") || address.includes(":") || address === "localhost";
  return isHost ? { address, image: imageRepository(reference.slice(slash + 1)) } : null;
}

/** The names Docker Hub goes by in a reference, which mostly leaves it out. */
export const DOCKER_HUB_NAMES = new Set(["docker.io", "index.docker.io", "registry-1.docker.io"]);

/** An address as a registry is known by: Docker takes it in any case, and 443 is where it looks anyway. */
export const hostOf = (address: string): string => address.toLowerCase().replace(/:443$/, "");

/** The registry a reference names, the same however it is written. */
function registryNamed(reference: string): string {
  const host = hostOf(addressOf(reference)?.address ?? "docker.io");
  return DOCKER_HUB_NAMES.has(host) ? "docker.io" : host;
}

type Reading = Pick<AppDeps, "db" | "secrets">;

export function rightTo(deps: Reading, project: string, reference: string): Right {
  const named = addressOf(reference);
  if (named === null) {
    return { kind: "none" };
  }
  const { address, image } = named;
  const host = hostOf(address);
  const registry = knownRegistries(deps).find((known) => hostsOf(known).includes(host));
  if (registry === undefined) {
    return { kind: "none" };
  }
  return covers(openTo(deps.db, registry, project), image)
    ? { kind: "open", registry, address, image, password: registry.password }
    : { kind: "closed", registry, address, image };
}

/** Who a project of this panel takes an image as, when nobody gave a password for it. */
export function sharedIdentity(deps: Reading, project: string, reference: string): RegistryAuth | undefined {
  const right = rightTo(deps, project, reference);
  return right.kind === "open" && right.password !== null
    ? { username: REGISTRY_SERVICES_USER, password: right.password, serveraddress: right.address }
    : undefined;
}

/** An image a server knows by its ID alone is in no registry. */
const IMAGE_ID = /^sha256:[0-9a-f]+$/;

/** The name and the password typed on a service, for an image of the registry they were typed for. */
function typedFor(deps: Reading, source: StoredSource | null, reference: string): RegistryAuth | undefined {
  if (
    source?.type !== "image" ||
    source.username === null ||
    source.sealedPassword === null ||
    registryNamed(source.image) !== registryNamed(reference)
  ) {
    return undefined;
  }
  return {
    username: source.username,
    password: deps.secrets.unseal(source.sealedPassword, REGISTRY_PASSWORD_CONTEXT),
    serveraddress: addressOf(reference)?.address ?? DOCKER_HUB,
  };
}

/**
 * Who Docker asks for `reference` as, for a service of a project: whoever was typed on the service for that
 * registry, and else as this panel lets the project into it. Undefined for anybody. Docker sends what it is given
 * to the registry the reference names, without a look at the address that comes with it. What runs, what is
 * saved and what ran before can each be in another one, so this is asked about the very image Docker is about to
 * be given.
 */
export function registryAuthFor(
  deps: Reading,
  { projectName }: { projectName: string },
  source: StoredSource | null,
  reference: string,
): RegistryAuth | undefined {
  if (IMAGE_ID.test(reference)) {
    return undefined;
  }
  return typedFor(deps, source, reference) ?? sharedIdentity(deps, projectName, reference);
}

/**
 * Stands for the name and the password a service asks for an image with, when somebody typed them. It is made
 * with the key of this server, so that it gives nothing away.
 */
export function typedPrint(deps: Reading, source: StoredSource | null, reference: string): string | null {
  const typed = typedFor(deps, source, reference);
  return typed === undefined
    ? null
    : deps.secrets.fingerprint(
        JSON.stringify([repositoryOf(reference), typed.username, typed.password]),
        "registry-identity",
      );
}

export const IMAGE_NOT_SHARED = "image_not_shared";

/** `access` is whoever is told: they only hear which service the registry is when they see its project. */
export function notShared(
  { registry, address, image }: FromPanel,
  project: string,
  { access, field }: { access?: Access; field?: string } = {},
): AppError {
  const name =
    access !== undefined && canSeeProject(access, registry.project)
      ? `${registry.project}/${registry.service} (${address})`
      : address;
  return conflict(
    IMAGE_NOT_SHARED,
    `${name} is a registry of this panel, and ${image} is not open to the project ${project} there. Whoever maintains that registry can open it, on its Accesses tab, under Projects of this panel. Or give a username and a password.`,
    field === undefined ? undefined : { [field]: "Not open to this project" },
    { registry: name, image, project },
  );
}

/**
 * Refuses an image of a registry of this panel that is not open to the project, before it is saved. An address
 * says nothing by itself: somebody can have given their registry the name of one that lets anybody in, so what
 * answers there is asked first.
 */
export async function assertShared(
  deps: Pick<AppDeps, "db" | "docker" | "secrets">,
  project: string,
  reference: string,
  told: { access: Access; field: string },
): Promise<void> {
  const right = rightTo(deps, project, reference);
  if (right.kind !== "closed") {
    return;
  }
  const signal = AbortSignal.timeout(PROBE_MS);
  const isForAnybody = await deps.docker.publishedPlatforms(reference, { signal }).then(
    () => true,
    () => false,
  );
  if (!isForAnybody) {
    throw notShared(right, project, told);
  }
}

/** The refusal a failed pull stands for, when that is why it failed. Null for any other failure. */
export function refusalOf(deps: Reading, project: string, reference: string): AppError | null {
  const right = rightTo(deps, project, reference);
  return right.kind === "closed" ? notShared(right, project) : null;
}
