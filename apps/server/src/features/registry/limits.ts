import type { SaveDomainFields } from "@opsifier/contract";
import { REGISTRY_PORT } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { badRequest, conflict } from "../../core/errors";
import type { ServiceRecord } from "../services/repo";
import { isHeldAt } from "./spec";

/**
 * A registry runs one task of the image that comes with the panel, on the settings the panel writes for it,
 * and signs everyone in by itself. What else an App can be given would be ignored, or come between Docker
 * and the registry, so it is refused with the reason.
 */
export function assertNotRegistry({ spec }: Pick<ServiceRecord, "spec">, reason: string): void {
  if (spec.registry !== null) {
    throw conflict("registry_managed", reason);
  }
}

type RoutedFields = Pick<
  SaveDomainFields,
  "wildcard" | "path" | "stripPath" | "destinationPath" | "destinationProtocol" | "port" | "redirectTo"
>;

const REASONS: Record<keyof RoutedFields, string> = {
  wildcard: "A registry answers on one full hostname",
  path: "Docker only looks for a registry at the root of a hostname",
  stripPath: "Docker only looks for a registry at the root of a hostname",
  destinationPath: "Docker only looks for a registry at the root of a hostname",
  destinationProtocol: "A registry listens on HTTP. The proxy is what holds the certificate",
  port: `A registry listens on port ${REGISTRY_PORT}`,
  redirectTo: "Docker doesn't send its credentials on to another hostname",
};

/** The addresses of a registry whose place a copy is taking go to that one, and the copy's are not its own. */
export function assertAddressesStay(deps: Pick<AppDeps, "now">, { spec }: Pick<ServiceRecord, "spec">): void {
  const { registry } = spec;
  if (registry !== null && ((registry.copyOf?.serving ?? null) !== null || isHeldAt(registry, deps.now()))) {
    throw conflict(
      "registry_switching",
      "A copy is taking the place of its original, and its addresses with it. Try again in a few minutes.",
    );
  }
}

/** Docker decides where a registry is asked for, and the registry where it listens: a domain only picks a name. */
export function assertFitsRegistry({ spec }: Pick<ServiceRecord, "spec">, domain: RoutedFields): void {
  if (spec.registry === null) {
    return;
  }
  const { copyOf } = spec.registry;
  if (copyOf !== null) {
    throw conflict(
      "registry_is_copy",
      `This is a copy of ${copyOf.projectName}/${copyOf.serviceName}. It answers on no address until it takes its place, and then on those of that one.`,
    );
  }
  const only: Record<keyof RoutedFields, boolean> = {
    wildcard: !domain.wildcard,
    path: domain.path === "/",
    stripPath: !domain.stripPath,
    destinationPath: domain.destinationPath === "/",
    destinationProtocol: domain.destinationProtocol === "http",
    port: domain.port === REGISTRY_PORT,
    redirectTo: !domain.redirectTo,
  };
  const wrong = (Object.keys(only) as Array<keyof RoutedFields>).filter((field) => !only[field]);
  if (wrong.length > 0) {
    throw badRequest(
      "registry_domain",
      "Some fields need attention.",
      Object.fromEntries(wrong.map((field) => [field, REASONS[field]])),
    );
  }
}
