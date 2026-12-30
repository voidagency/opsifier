import type { AppDeps } from "../../../core/context";
import { generatePassword } from "../../databases/service";
import { hashPassword } from "../accesses";
import { REGISTRY_SERVICES_PASSWORD_CONTEXT, type StoredRegistry, type StoredShare } from "../spec";

/**
 * The account the services of the panel take their images with. Nobody is ever shown its password, which is
 * drawn here unless the registry stands in for another, whose services go on with the one they have.
 */
export async function servicesAccount(
  deps: Pick<AppDeps, "secrets">,
  password: string = generatePassword(),
): Promise<NonNullable<StoredRegistry["services"]>> {
  return {
    sealedPassword: deps.secrets.seal(password, REGISTRY_SERVICES_PASSWORD_CONTEXT),
    passwordHash: await hashPassword(password),
  };
}

/** What a registry opens, and the account its services come in with, which there is none of without a share. */
export const openedTo = (
  shares: StoredShare[],
  account: StoredRegistry["services"],
): Pick<StoredRegistry, "shares" | "services"> => ({
  shares,
  services: shares.length === 0 ? null : account,
});
