import { REGISTRY_PORT } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { notFound } from "../../core/errors";
import { qualifiedName } from "../services/compile";
import { REGISTRY_PANEL_USER } from "../services/compile/registry";
import { listServiceRecords, type ServiceRecord } from "../services/repo";
import { requireService, type ServiceTarget } from "../services/service";
import type { AskRegistry } from "./client";
import { REGISTRY_PANEL_PASSWORD_CONTEXT, type StoredRegistry } from "./spec";
import { askRegistry } from "./transport";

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

export const listRegistries = (deps: Pick<AppDeps, "db">): RegistryRecord[] =>
  listServiceRecords(deps.db).filter(isRegistryRecord);

export const targetOf = ({ projectName, name }: ServiceRecord): ServiceTarget => ({
  projectName,
  serviceName: name,
});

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
