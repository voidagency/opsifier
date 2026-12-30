import { REGISTRY_PORT } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { type AppError, conflict, notFound, serviceUnavailable } from "../../core/errors";
import { qualifiedName } from "../services/compile";
import { REGISTRY_PANEL_USER } from "../services/compile/registry";
import { findServiceById, listServiceRecords, type ServiceRecord } from "../services/repo";
import { requireService, type ServiceTarget } from "../services/service";
import type { AskRegistry } from "./client";
import { isHeldAt, REGISTRY_PANEL_PASSWORD_CONTEXT, type StoredRegistry } from "./spec";
import { askRegistry, RegistryUnreachableError } from "./transport";

export type RegistryRecord = ServiceRecord & {
  spec: ServiceRecord["spec"] & { registry: StoredRegistry };
};

export const isRegistryRecord = (record: ServiceRecord): record is RegistryRecord =>
  record.spec.registry !== null;

export function requireRegistry(deps: Pick<AppDeps, "db">, target: ServiceTarget): RegistryRecord {
  const record = requireService(deps, target);
  if (!isRegistryRecord(record)) {
    throw notFound("This service is not a registry.");
  }
  return record;
}

/** By the service's own id, which stays through a rename and a move. Undefined for one that is not here. */
export function findRegistry(deps: Pick<AppDeps, "db">, id: string): RegistryRecord | undefined {
  const record = findServiceById(deps.db, id);
  return record !== undefined && isRegistryRecord(record) ? record : undefined;
}

export const listRegistries = (deps: Pick<AppDeps, "db">): RegistryRecord[] =>
  listServiceRecords(deps.db).filter(isRegistryRecord);

export const targetOf = ({ projectName, name }: ServiceRecord): ServiceTarget => ({
  projectName,
  serviceName: name,
});

export const keyOf = ({ projectName, serviceName }: ServiceTarget): string => `${projectName}/${serviceName}`;

export const registrySwitching = (project: string, service: string): AppError =>
  conflict(
    "registry_switching",
    `A copy is taking the place of ${project}/${service}, with all it has. Nothing can be changed in it until that is done: try again in a few minutes.`,
    undefined,
    { service },
  );

/** What is changed now would not be in the copy that is taking its place. */
export function refuseWhileHeld(
  deps: Pick<AppDeps, "now">,
  { projectName, name, spec: { registry } }: RegistryRecord,
): void {
  if (isHeldAt(registry, deps.now())) {
    throw registrySwitching(projectName, name);
  }
}

/** Refuses to change on a copy what it takes over from its original, along with its place. */
export function refuseCopy(deps: Pick<AppDeps, "now">, record: RegistryRecord): void {
  refuseWhileHeld(deps, record);
  const { projectName, name, spec } = record;
  const { copyOf } = spec.registry;
  if (copyOf !== null) {
    const original = `${copyOf.projectName}/${copyOf.serviceName}`;
    throw conflict(
      "registry_is_copy",
      `${projectName}/${name} is a copy of ${original}, and has what that one has. Change it there: the copy goes by the same once it takes its place.`,
      undefined,
      { service: name, original },
    );
  }
}

/** Asks a registry as one of the two accounts that go by the panel's own password. */
export function askingAs(
  deps: Pick<AppDeps, "docker" | "secrets">,
  { projectName, name, spec }: RegistryRecord,
  user: string = REGISTRY_PANEL_USER,
): AskRegistry {
  const host = qualifiedName(projectName, name);
  const password = deps.secrets.unseal(spec.registry.sealedPanelPassword, REGISTRY_PANEL_PASSWORD_CONTEXT);
  return (requests, options) =>
    askRegistry(deps, { host, port: REGISTRY_PORT }, { user, password }, requests, options);
}

/** What a registry could not be asked is said as that, and never as a fault of the panel's. */
export async function answered<T>(
  deps: Pick<AppDeps, "logger">,
  target: ServiceTarget,
  ask: () => Promise<T>,
): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    if (!(error instanceof RegistryUnreachableError)) {
      throw error;
    }
    deps.logger.info({ err: error, target }, "A registry did not answer");
    throw serviceUnavailable(
      "registry_unreachable",
      "The registry does not answer. Check that it is running, then try again.",
    );
  }
}
