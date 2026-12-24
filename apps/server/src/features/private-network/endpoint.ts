import { databaseEngineInfo, isDatabaseEngine } from "@opsifier/contract";
import { and, eq } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { domains, type ServiceEndpoint } from "../../core/db/schema";
import { formerNames } from "../services/compile/names";
import type { ServiceRecord } from "../services/repo";

/** The port of a database, or the one an app's visitors are sent to. */
function portOf(db: DbHandle, record: ServiceRecord): number | null {
  if (isDatabaseEngine(record.type)) {
    return databaseEngineInfo[record.type].port;
  }
  const rows = db
    .select({ port: domains.port, primary: domains.isPrimary })
    .from(domains)
    .where(and(eq(domains.projectName, record.projectName), eq(domains.serviceName, record.name)))
    .all();
  return (rows.find(({ primary }) => primary) ?? rows[0])?.port ?? null;
}

/**
 * What a service of this server answers to among its project. Null for a Compose stack: its name leads
 * nowhere, only those of its children do, and they are Docker Compose's to give.
 */
export const endpointOf = (db: DbHandle, record: ServiceRecord): ServiceEndpoint | null =>
  record.spec.compose !== null
    ? null
    : { formerNames: formerNames(record.spec.copyOf), port: portOf(db, record) };
