import {
  databaseEngineInfo,
  isDatabaseEngine,
  MAILBOX_PORT,
  MAILBOX_TYPE,
  REGISTRY_PORT,
  REGISTRY_TYPE,
} from "@opsifier/contract";
import type { DbHandle } from "../../core/db";
import type { ServiceEndpoint } from "../../core/db/schema";
import { listServiceDomains, mainDomain } from "../service-tabs/domains/repo";
import { formerNames } from "../services/compile/names";
import type { ServiceRecord } from "../services/repo";

/** The port of a database, of a registry or of a mailbox, or the one an app's visitors are sent to. */
function portOf(db: DbHandle, record: ServiceRecord): number | null {
  if (isDatabaseEngine(record.type)) {
    return databaseEngineInfo[record.type].port;
  }
  if (record.type === REGISTRY_TYPE) {
    return REGISTRY_PORT;
  }
  if (record.type === MAILBOX_TYPE) {
    return MAILBOX_PORT;
  }
  return mainDomain(listServiceDomains(db, record.projectName, record.name))?.port ?? null;
}

/**
 * What a service of this server answers to among its project. Null for a Compose stack: its name leads
 * nowhere, only those of its children do, and they are Docker Compose's to give.
 */
export const endpointOf = (db: DbHandle, record: ServiceRecord): ServiceEndpoint | null =>
  record.spec.compose !== null
    ? null
    : { formerNames: formerNames(record.spec.copyOf), port: portOf(db, record) };
