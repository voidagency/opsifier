import {
  type createImageDestinationRequest,
  DOCKER_HUB,
  type ImageDestination,
  type updateImageDestinationRequest,
} from "@opsifier/contract";
import { nanoid } from "nanoid";
import type { z } from "zod";
import type { AppDeps } from "../../core/context";
import { type AppError, badRequest, conflict, notFound } from "../../core/errors";
import type { BuildRegistryAccount } from "../service-tabs/source/build/environment";
import { RegistryError, type RegistrySession } from "./oci/client";
import { registrySession } from "./oci/reach";
import { failure, problemOf } from "./problems";
import {
  type DestinationRow,
  deleteDestination,
  findDestination,
  findDestinationByName,
  findTrouble,
  insertDestination,
  listBuilders,
  listDestinations,
  listImages,
  updateDestination,
} from "./repo";
import { DESTINATION_PASSWORD_CONTEXT } from "./sealing";
import { endTrouble, noteTrouble } from "./troubles";

/** Docker Hub names an image by its account and one word. Any other registry takes as many as there are. */
export const fitsRegistry = (address: string, repository: string): boolean =>
  address !== DOCKER_HUB || /^[^/]+\/[^/]+$/.test(repository);

export function requireDestination(deps: Pick<AppDeps, "db">, id: string): DestinationRow {
  const row = findDestination(deps.db, id);
  if (row === undefined) {
    throw notFound("No such registry.");
  }
  return row;
}

/** What is needed to sign in there, the password in the clear: only for the time of what asks for it. */
export const accountOf = (deps: Pick<AppDeps, "secrets">, row: DestinationRow): BuildRegistryAccount => ({
  address: row.address,
  username: row.username,
  password: deps.secrets.unseal(row.sealedPassword, DESTINATION_PASSWORD_CONTEXT),
});

export const sessionOf = (deps: AppDeps, row: DestinationRow, signal?: AbortSignal): RegistrySession =>
  registrySession(deps, accountOf(deps, row), signal);

/** What a registry answered, in the words kept with a build. */
export function registryProblem(error: RegistryError): AppError {
  const code =
    error.kind === "access"
      ? "registry_access"
      : error.kind === "silent"
        ? "registry_no_answer"
        : "registry_refused";
  return failure(code, error.message, { registry: error.address, reason: error.message });
}

/** Runs what talks to a registry, and says what became of it as the rest of the feature does. */
export async function withRegistry<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw error instanceof RegistryError ? registryProblem(error) : error;
  }
}

/** How many images are sent to each destination or read from it. */
function usage(deps: Pick<AppDeps, "db">): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { targets, reads } of listImages(deps.db)) {
    for (const id of new Set([...targets.map(({ destinationId }) => destinationId), ...reads])) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return counts;
}

const toDestination = (deps: Pick<AppDeps, "db">, row: DestinationRow, images: number): ImageDestination => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  address: row.address,
  username: row.username,
  images,
  lastCheckAt: row.lastCheckAt?.toISOString() ?? null,
  problem: findTrouble(deps.db, "registry", row.id)?.problem ?? null,
  createdAt: row.createdAt.toISOString(),
});

export function describeDestinations(deps: Pick<AppDeps, "db">): ImageDestination[] {
  const counts = usage(deps);
  return listDestinations(deps.db).map((row) => toDestination(deps, row, counts.get(row.id) ?? 0));
}

const describe = (deps: Pick<AppDeps, "db">, row: DestinationRow): ImageDestination =>
  toDestination(deps, row, usage(deps).get(row.id) ?? 0);

function assertNameFree(deps: Pick<AppDeps, "db">, name: string, id?: string): void {
  const taken = findDestinationByName(deps.db, name);
  if (taken !== undefined && taken.id !== id) {
    throw conflict("destination_exists", "Another registry has this name.", {
      name: "Another registry has this name",
    });
  }
}

/** Signs in before anything is kept, and points at the field to look at when that fails. */
async function assertSignsIn(deps: AppDeps, account: BuildRegistryAccount): Promise<void> {
  try {
    await registrySession(deps, account).signIn();
  } catch (error) {
    if (!(error instanceof RegistryError)) {
      throw error;
    }
    const { code, message, params } = registryProblem(error);
    throw badRequest(
      code,
      message,
      error.kind === "access"
        ? { password: "The registry refused this account" }
        : { address: "No registry answers at this address" },
      params,
    );
  }
}

/**
 * An address decides which registry its images go to, and a build has one account for each: refuses one that
 * would give an image two, that wants another kind of name than those it has, or that would have two images
 * in one place.
 */
function assertAddressFits(
  deps: Pick<AppDeps, "db">,
  { id, address }: { id: string; address: string },
): void {
  const all = listImages(deps.db);
  /** Where every image goes that is not sent to this registry. */
  const taken = new Set(
    all.flatMap(({ targets }) =>
      targets
        .filter(({ destinationId }) => destinationId !== id)
        .map(
          ({ destinationId, repository }) =>
            `${findDestination(deps.db, destinationId)?.address}/${repository}`,
        ),
    ),
  );
  for (const image of all) {
    const goesHere = image.targets.filter(({ destinationId }) => destinationId === id);
    if (goesHere.length === 0 && !image.reads.includes(id)) {
      continue;
    }
    const others = [...image.targets.map(({ destinationId }) => destinationId), ...image.reads];
    const twice = others.some((each) => each !== id && findDestination(deps.db, each)?.address === address);
    const lost = ({ repository }: { repository: string }) =>
      !fitsRegistry(address, repository) || taken.has(`${address}/${repository}`);
    if (twice || goesHere.some(lost)) {
      const name = `${image.projectName}/${image.name}`;
      throw conflict(
        "destination_address_clash",
        `${name} uses this registry, and could not with this address. Change that image first.`,
        { address: `${name} could not use this address` },
        { image: name },
      );
    }
  }
}

const record = (deps: AppDeps, title: string): void => {
  deps.actions.record({ type: "image.destination", title });
};

export async function createDestination(
  deps: AppDeps,
  { name, address, username, password }: z.output<typeof createImageDestinationRequest>,
): Promise<ImageDestination> {
  assertNameFree(deps, name);
  await assertSignsIn(deps, { address, username, password });
  assertNameFree(deps, name);
  const now = new Date(deps.now());
  const row = insertDestination(deps.db, {
    id: nanoid(),
    name,
    address,
    username,
    sealedPassword: deps.secrets.seal(password, DESTINATION_PASSWORD_CONTEXT),
    lastCheckAt: now,
    createdAt: now,
    updatedAt: now,
  });
  record(deps, `Add the image registry ${name}`);
  return toDestination(deps, row, 0);
}

export async function changeDestination(
  deps: AppDeps,
  id: string,
  { name, address, username, password }: z.output<typeof updateImageDestinationRequest>,
): Promise<ImageDestination> {
  const row = requireDestination(deps, id);
  assertNameFree(deps, name, id);
  if (password === undefined && address !== row.address) {
    // Kept as it is, it would be shown to whoever answers at the new address.
    throw badRequest("password_required", "Enter the password again to use another address.", {
      password: "Enter it again to use another address",
    });
  }
  assertAddressFits(deps, { id, address });
  const account = { address, username, password: password ?? accountOf(deps, row).password };
  await assertSignsIn(deps, account);
  assertNameFree(deps, name, id);
  assertAddressFits(deps, { id, address });
  const now = new Date(deps.now());
  const updated = updateDestination(deps.db, id, {
    name,
    address,
    username,
    sealedPassword: deps.secrets.seal(account.password, DESTINATION_PASSWORD_CONTEXT),
    lastCheckAt: now,
    updatedAt: now,
  });
  if (updated === undefined) {
    throw notFound("No such registry.");
  }
  endTrouble(deps, "registry", id);
  record(deps, `Change the image registry ${name}`);
  return describe(deps, updated);
}

/** Signs in again, and keeps what came of it: images wait for one that doesn't let the panel in. */
export async function checkDestination(deps: AppDeps, id: string): Promise<ImageDestination> {
  const row = requireDestination(deps, id);
  const problem = await sessionOf(deps, row)
    .signIn()
    .then(
      () => null,
      (error: unknown) => problemOf(error instanceof RegistryError ? registryProblem(error) : error),
    );
  const updated = updateDestination(deps.db, id, { lastCheckAt: new Date(deps.now()) });
  if (updated === undefined) {
    throw notFound("No such registry.");
  }
  if (problem === null) {
    endTrouble(deps, "registry", id);
  } else {
    noteTrouble(deps, "registry", id, problem);
  }
  return describe(deps, updated);
}

export function removeDestination(deps: AppDeps, id: string): void {
  const row = requireDestination(deps, id);
  const images = listImages(deps.db).filter(
    ({ targets, reads }) => reads.includes(id) || targets.some(({ destinationId }) => destinationId === id),
  );
  const [first] = images;
  if (first !== undefined) {
    throw conflict(
      "destination_in_use",
      images.length === 1
        ? `${first.projectName}/${first.name} uses ${row.name}. Change that image first.`
        : `${images.length} images use ${row.name}, such as ${first.projectName}/${first.name}. Change them first.`,
      undefined,
      { count: images.length, image: `${first.projectName}/${first.name}` },
    );
  }
  if (listBuilders(deps.db).some(({ mirrorId }) => mirrorId === id)) {
    throw conflict(
      "destination_is_mirror",
      `A server that builds asks ${row.name} before Docker Hub. Change that server first.`,
    );
  }
  deleteDestination(deps.db, id);
  endTrouble(deps, "registry", id);
  record(deps, `Remove the image registry ${row.name}`);
}
