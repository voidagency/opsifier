import { isProtectedPurpose, type PasswordAskedBy } from "@opsifier/contract";
import type { DbHandle } from "../../core/db";
import type { AppServiceSpec } from "../services/spec";
import { heldRelay } from "../site-relay/node-routes";
import { protectionInForce } from "./shared";

/** What decides who asks for a password at an address. */
export interface AskedAddress {
  id: string;
  host: string;
  wildcard: boolean;
  redirectTo: string | null;
}

/** Whether this server asks the visitors of all its sites for a password, whatever each of them asks for. */
export const asksEverybody = (db: DbHandle): boolean => isProtectedPurpose(protectionInForce(db).purpose);

/** Whether a name only comes here through the panel's server, which asks for its own password on the way. */
function isAskedOnTheWay(db: DbHandle, { host, wildcard }: AskedAddress): boolean {
  const relay = heldRelay(db);
  return (
    relay?.gated === true &&
    relay.hosts.some((known) => known.host === host && known.wildcard === wildcard && !known.direct)
  );
}

/**
 * Who asks for a password before an address shows anything: the server, with the one that holds for all its sites,
 * or the service, with its own. Null when nobody does, so that whoever has the address is in, and for an address
 * that only sends people on to another one.
 */
export function passwordAskedBy(
  db: DbHandle,
  { registry, basicAuth, basicAuthExceptions }: AppServiceSpec,
  address: AskedAddress,
): PasswordAskedBy | null {
  if (address.redirectTo !== null) {
    return null;
  }
  // A registry asks everyone for an access of its own, and is asked for nothing else.
  if (registry !== null) {
    return "service";
  }
  if (asksEverybody(db) || isAskedOnTheWay(db, address)) {
    return "server";
  }
  const isLetThrough = basicAuthExceptions.some(
    ({ kind, value }) => kind === "domain" && value === address.id,
  );
  return basicAuth.length > 0 && !isLetThrough ? "service" : null;
}
