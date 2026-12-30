import {
  type CreateRegistryAccessFields,
  MAX_REGISTRY_ACCESSES,
  type RegistryAccess,
  type RegistryAccessList,
  type RegistryAccessWithPassword,
  type RemovedRegistryAccess,
  type SavedRegistryAccess,
  type UpdateRegistryAccessFields,
} from "@opsifier/contract";
import bcrypt from "bcryptjs";
import { nanoid } from "nanoid";
import type { AppDeps } from "../../core/context";
import { badRequest, conflict, notFound } from "../../core/errors";
import { generatePassword } from "../databases/service";
import { saveServiceSpec } from "../services/repo";
import type { ServiceTarget } from "../services/service";
import { applyRegistrySettings } from "./apply";
import { refuseCopy, requireRegistry } from "./record";
import { hasEnded, type StoredRegistryAccess } from "./spec";

/**
 * The least bcrypt takes. A registry checks it on every request, and one image is dozens of them. What makes
 * it slow is there for passwords people pick, and nobody picks these: they are drawn, and too long to guess.
 */
const BCRYPT_COST = 4;

export const hashPassword = (password: string): Promise<string> => bcrypt.hash(password, BCRYPT_COST);

function toAccess(deps: Pick<AppDeps, "now">, access: StoredRegistryAccess): RegistryAccess {
  const { passwordHash: _, ...shown } = access;
  return { ...shown, ended: hasEnded(access, deps.now()) };
}

const byName = (one: RegistryAccess, other: RegistryAccess): number =>
  one.name.localeCompare(other.name, "en");

export const listAccesses = (
  deps: Pick<AppDeps, "db" | "now">,
  target: ServiceTarget,
): RegistryAccessList => ({
  accesses: requireRegistry(deps, target)
    .spec.registry.accesses.map((access) => toAccess(deps, access))
    .sort(byName),
});

function assertStillToCome(deps: Pick<AppDeps, "now">, expiresAt: string | null): void {
  if (expiresAt !== null && Date.parse(expiresAt) <= deps.now()) {
    throw badRequest("validation_failed", "Some fields need attention.", {
      expiresAt: "Pick a date that is still to come",
    });
  }
}

function findAccess(accesses: readonly StoredRegistryAccess[], id: string): StoredRegistryAccess {
  const access = accesses.find((candidate) => candidate.id === id);
  if (access === undefined) {
    throw notFound("This access does not exist.");
  }
  return access;
}

/** Changes the accesses as they are saved now. Reads and writes in one go: nothing may come in between. */
function changeAccesses(
  deps: Pick<AppDeps, "db" | "now">,
  target: ServiceTarget,
  change: (accesses: readonly StoredRegistryAccess[]) => StoredRegistryAccess[],
): void {
  const record = requireRegistry(deps, target);
  refuseCopy(deps, record);
  const { spec } = record;
  const registry = { ...spec.registry, accesses: change(spec.registry.accesses) };
  saveServiceSpec(
    deps.db,
    target.projectName,
    target.serviceName,
    { ...spec, registry },
    new Date(deps.now()),
  );
}

function record(deps: AppDeps, target: ServiceTarget, title: string, actorEmail: string | undefined): void {
  deps.actions.record({
    type: "registry.access",
    title: `${title} of ${target.projectName}/${target.serviceName}`,
    ...target,
    actorEmail,
  });
}

const TAKEN = "This registry already has an access with this name";

function assertRoomFor(accesses: readonly StoredRegistryAccess[], name: string): void {
  if (accesses.some((access) => access.name === name)) {
    throw conflict("registry_access_exists", `${TAKEN}.`, { name: TAKEN });
  }
  if (accesses.length >= MAX_REGISTRY_ACCESSES) {
    throw conflict("too_many_registry_accesses", "This registry has as many accesses as it can hold.");
  }
}

export async function createAccess(
  deps: AppDeps,
  target: ServiceTarget,
  { name, images, level, expiresAt }: CreateRegistryAccessFields,
  actorEmail: string | undefined,
): Promise<RegistryAccessWithPassword> {
  assertRoomFor(requireRegistry(deps, target).spec.registry.accesses, name);
  assertStillToCome(deps, expiresAt);
  const password = generatePassword();
  const passwordHash = await hashPassword(password);

  const now = new Date(deps.now()).toISOString();
  const access: StoredRegistryAccess = {
    id: nanoid(),
    name,
    images,
    level,
    passwordHash,
    createdAt: now,
    createdBy: actorEmail ?? null,
    passwordSince: now,
    expiresAt,
  };
  changeAccesses(deps, target, (accesses) => {
    // Asked again: somebody else may have taken the name while this one's password was being hashed.
    assertRoomFor(accesses, name);
    return [...accesses, access];
  });
  record(deps, target, `Create the access ${name}`, actorEmail);
  return { access: toAccess(deps, access), password, settings: await applyRegistrySettings(deps, target) };
}

/** Replaces one access as it is saved now, and answers with what it became. */
async function changeAccess(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
  change: Partial<StoredRegistryAccess>,
): Promise<StoredRegistryAccess> {
  let changed: StoredRegistryAccess | undefined;
  changeAccesses(deps, target, (accesses) => {
    const next = { ...findAccess(accesses, id), ...change };
    changed = next;
    return accesses.map((access) => (access.id === id ? next : access));
  });
  return changed ?? findAccess([], id);
}

export async function updateAccess(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
  { images, level, expiresAt }: UpdateRegistryAccessFields,
  actorEmail: string | undefined,
): Promise<SavedRegistryAccess> {
  const { expiresAt: before } = findAccess(requireRegistry(deps, target).spec.registry.accesses, id);
  // One that has ended can have its images changed and stay as closed as it is.
  if (expiresAt !== before) {
    assertStillToCome(deps, expiresAt);
  }
  const access = await changeAccess(deps, target, id, { images, level, expiresAt });
  record(deps, target, `Change the access ${access.name}`, actorEmail);
  return { access: toAccess(deps, access), settings: await applyRegistrySettings(deps, target) };
}

/** Another password for an access, in place of the one it had, which stops working. */
export async function renewPassword(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
  actorEmail: string | undefined,
): Promise<RegistryAccessWithPassword> {
  findAccess(requireRegistry(deps, target).spec.registry.accesses, id);
  const password = generatePassword();
  const passwordHash = await hashPassword(password);
  const passwordSince = new Date(deps.now()).toISOString();
  const access = await changeAccess(deps, target, id, { passwordHash, passwordSince });
  record(deps, target, `Renew the password of the access ${access.name}`, actorEmail);
  return { access: toAccess(deps, access), password, settings: await applyRegistrySettings(deps, target) };
}

export async function removeAccess(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
  confirm: string,
  actorEmail: string | undefined,
): Promise<RemovedRegistryAccess> {
  const { name } = findAccess(requireRegistry(deps, target).spec.registry.accesses, id);
  if (confirm !== name) {
    throw conflict("confirmation_mismatch", "Type the access's exact name to confirm.", {
      confirm: "Does not match the access's name",
    });
  }
  changeAccesses(deps, target, (accesses) => accesses.filter((access) => access.id !== id));
  record(deps, target, `Remove the access ${name}`, actorEmail);
  return { id, settings: await applyRegistrySettings(deps, target) };
}
