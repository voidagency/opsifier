import { nanoid } from "nanoid";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { generatePassword } from "../databases/service";
import { asksEverybody } from "../server-purpose/asked";
import { mainDomain } from "../service-tabs/domains/repo";
import { listDomainRows } from "../service-tabs/domains/service";
import { protectPassword } from "../service-tabs/security/service";
import type { ServiceRecord } from "../services/repo";
import type { AppServiceSpec } from "../services/spec";

/** Who the visitors of a copy sign in as. */
const USERNAME = "copy";

/**
 * Whether the copy of a service would be open to anyone who finds its address: it gets one, this server asks
 * nobody for a password, and neither does the service. What is copied may well be what people must not see.
 */
export const wouldBeOpen = (db: DbHandle, { projectName, name, spec }: ServiceRecord): boolean =>
  spec.registry === null &&
  spec.basicAuth.length === 0 &&
  !asksEverybody(db) &&
  mainDomain(listDomainRows(db, { projectName, serviceName: name })) !== undefined;

/**
 * Closes what a copy opens on this server: one name and one password, made here, for all of its services there.
 * Whoever may change the copy reads them in its Security tab, or takes them off.
 */
export async function closedToOthers(
  deps: AppDeps,
  records: readonly ServiceRecord[],
): Promise<(record: ServiceRecord, spec: AppServiceSpec) => void> {
  const open = new Set(records.filter((record) => wouldBeOpen(deps.db, record)).map(({ name }) => name));
  const secret = open.size === 0 ? null : await protectPassword(deps, generatePassword());
  return ({ name }, spec) => {
    if (secret !== null && open.has(name)) {
      spec.basicAuth = [{ id: nanoid(), username: USERNAME, ...secret }];
      // What was let through a password that was taken off since has nothing to do with this one.
      spec.basicAuthExceptions = [];
    }
  };
}
