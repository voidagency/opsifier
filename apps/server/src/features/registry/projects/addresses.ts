import type { AppDeps } from "../../../core/context";
import { conflict } from "../../../core/errors";
import { requireProjectLevel } from "../../access/guard";
import type { Access } from "../../access/rules";
import type { ServiceRecord } from "../../services/repo";
import { askAddress, NOBODY } from "../copies/source";
import { knownRegistries } from "./known";
import { DOCKER_HUB_NAMES } from "./right";

/** Somebody waits for what this decides. */
const PROBE_MS = 5_000;

/**
 * Every password for a registry goes where its addresses lead: those of its accesses, and the one the services of
 * this panel sign in with. So they are for whoever gives the accesses out, at a browser, and never for a key.
 */
export function requireAddressRight(
  access: Access,
  method: string,
  { projectName, spec }: Pick<ServiceRecord, "projectName" | "spec">,
): void {
  if (spec.registry !== null) {
    requireProjectLevel(access, method, projectName, "maintainer", { session: true });
  }
}

/** Whether a registry answers under a name, to anybody. */
async function isRegistryAt(deps: AppDeps, host: string): Promise<boolean> {
  const answer = await askAddress(deps, {
    host,
    path: "/v2/",
    method: "GET",
    as: NOBODY,
    timeoutMs: PROBE_MS,
  });
  return answer !== null && (answer.status === 200 || answer.status === 401) && answer.registry === true;
}

/**
 * Refuses a registry the name of another one, of this panel or of anybody else: every project here would have the
 * images of that one taken for those of this one. Nothing answers yet under most names a registry is given, whose
 * record often comes after, and those are fine.
 */
export async function assertNoOtherRegistry(
  deps: AppDeps,
  { id, spec }: Pick<ServiceRecord, "id" | "spec">,
  host: string,
): Promise<void> {
  if (spec.registry === null) {
    return;
  }
  const isTaken =
    DOCKER_HUB_NAMES.has(host) ||
    knownRegistries(deps).some(
      (other) => other.id !== id && other.addresses.some((address) => address.host === host),
    ) ||
    (await isRegistryAt(deps, host));
  if (isTaken) {
    throw conflict(
      "registry_address_taken",
      "Another registry answers at this address already. Its images would be taken for those of this one.",
      { host: "Another registry answers here already" },
    );
  }
}
