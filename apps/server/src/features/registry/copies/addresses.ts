import { REGISTRY_PORT } from "@opsifier/contract";
import { nanoid } from "nanoid";
import type { AppDeps } from "../../../core/context";
import type { DbHandle } from "../../../core/db";
import { conflict } from "../../../core/errors";
import { isReservedForPanel } from "../../server/panel-host";
import {
  type DomainRow,
  deleteDomain,
  insertDomain,
  listServiceDomains,
  routeConflicts,
} from "../../service-tabs/domains/repo";
import { type ServiceTarget, writeProxyConfig } from "../../services/service";
import { findRegistry, keyOf, targetOf } from "../record";
import type { StoredAddress } from "../spec";

/** A registry answers at the root of a hostname, and on nothing else. */
export const claimOf = ({ host }: Pick<StoredAddress, "host">) => ({ host, path: "/", wildcard: false });

export const toAddress = ({
  host,
  https,
  certificateResolver,
  isPrimary,
}: Pick<DomainRow, "host" | "https" | "certificateResolver" | "isPrimary">): StoredAddress => ({
  host,
  https,
  certificateResolver,
  isPrimary,
});

/** Makes these the whole list of what a registry of this server answers on. Says whether that changed anything. */
export function setAddresses(
  db: DbHandle,
  { projectName, serviceName }: ServiceTarget,
  addresses: readonly StoredAddress[],
  now: Date,
): boolean {
  const rows = listServiceDomains(db, projectName, serviceName);
  if (JSON.stringify(rows.map(toAddress)) === JSON.stringify(addresses)) {
    return false;
  }
  for (const { id } of rows) {
    deleteDomain(db, id);
  }
  for (const address of addresses) {
    insertDomain(db, {
      ...claimOf(address),
      ...address,
      id: nanoid(),
      projectName,
      serviceName,
      port: REGISTRY_PORT,
      createdAt: now,
      updatedAt: now,
    });
  }
  return true;
}

/** Has registries of this server answer on these addresses and no others, those that get some first. */
export async function assignAddresses(
  deps: AppDeps,
  registries: ReadonlyArray<{ id: string; addresses: readonly StoredAddress[] }>,
): Promise<void> {
  const now = new Date(deps.now());
  const here = registries.flatMap(({ id, addresses }) => {
    const record = findRegistry(deps, id);
    return record === undefined ? [] : [{ target: targetOf(record), spec: record.spec, addresses }];
  });
  deps.db.transaction((tx) => {
    const own = new Set(here.map(({ target }) => keyOf(target)));
    for (const { target, addresses } of here) {
      assertFree(deps, tx, addresses, target.projectName, own);
    }
    for (const { target } of here) {
      setAddresses(tx, target, [], now);
    }
    for (const { target, addresses } of here) {
      setAddresses(tx, target, addresses, now);
    }
  });
  for (const { target, spec } of [...here].sort((a, b) => b.addresses.length - a.addresses.length)) {
    await writeProxyConfig(deps, target, spec);
  }
}

/**
 * The addresses come from the server of one of the two, which may not be trusted with more than its own:
 * none may be somebody else's by now, nor the panel's.
 */
export function assertFree(
  deps: AppDeps,
  db: DbHandle,
  addresses: readonly StoredAddress[],
  project: string,
  own: ReadonlySet<string>,
): void {
  for (const address of addresses) {
    const holder = routeConflicts(db, claimOf(address), project).find(
      (route) => !own.has(`${route.project}/${route.service}`),
    );
    if (holder !== undefined || isReservedForPanel(deps, address.host, false)) {
      const who =
        holder === undefined
          ? "this panel"
          : holder.project === null
            ? "a custom destination"
            : `${holder.project}/${holder.service}`;
      throw conflict("registry_address_taken", `${address.host} is an address of ${who} by now.`);
    }
  }
}
