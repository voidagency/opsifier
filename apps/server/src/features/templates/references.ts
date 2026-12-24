import { databaseEngineInfo } from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { DATABASE_PASSWORD_CONTEXT, DATABASE_ROOT_PASSWORD_CONTEXT } from "../databases/spec";
import { findProject } from "../projects/repo";
import { connectionUrl, percentEncode } from "../services/compile/database/connection";
import { openEnv } from "../services/env-store";
import { findService } from "../services/repo";
import type { ServiceTarget } from "../services/service";
import type { AppServiceSpec } from "../services/spec";
import { TEMPLATE_SECRET_CONTEXT } from "./spec";

/** How a service reaches a database in its own project: the name stays valid in any client's URL parser. */
export const databaseAddress = (project: string, service: string): string => `${project}-${service}`;

/** Thrown when a service refers to something that has been removed: the deploy says so and stops. */
export class MissingReferenceError extends Error {
  override readonly name = "MissingReferenceError";
}

/** What each `$(db.x.…)` stands for, by what comes last. Null for a database that is not on this server. */
function valuesHere(
  deps: Pick<AppDeps, "db" | "secrets">,
  project: string,
  service: string,
): Record<string, string> | null {
  const database = findService(deps.db, project, service)?.spec.database ?? null;
  if (database === null) {
    return null;
  }
  const password = deps.secrets.unseal(database.sealedPassword, DATABASE_PASSWORD_CONTEXT);
  return {
    password,
    passwordEncoded: percentEncode(password),
    url: connectionUrl(
      {
        engine: database.engine,
        host: databaseAddress(project, service),
        port: databaseEngineInfo[database.engine].port,
        user: database.user,
        databaseName: database.databaseName,
      },
      password,
    ),
    ...(database.sealedRootPassword === null
      ? {}
      : { rootPassword: deps.secrets.unseal(database.sealedRootPassword, DATABASE_ROOT_PASSWORD_CONTEXT) }),
  };
}

const remembered = z.record(z.string(), z.string());

/**
 * Everything `$(secret.x)` and `$(db.x.y)` can stand for in this service's environment. Unsealed only
 * here, and only for the length of one deploy. Nothing that comes back is ever stored.
 */
export function resolveReferences(
  deps: Pick<AppDeps, "db" | "secrets">,
  target: ServiceTarget,
  spec: AppServiceSpec,
): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [name, secret] of Object.entries(spec.references.secrets)) {
    resolved[`secret.${name}`] = deps.secrets.unseal(secret.sealed, TEMPLATE_SECRET_CONTEXT);
  }

  for (const [alias, { service, sealedValues }] of Object.entries(spec.references.databases)) {
    const values =
      valuesHere(deps, target.projectName, service) ??
      (sealedValues === undefined
        ? null
        : remembered.parse(JSON.parse(deps.secrets.unseal(sealedValues, TEMPLATE_SECRET_CONTEXT))));
    if (values === null) {
      throw new MissingReferenceError(
        `This service needs the database ${service}, which no longer exists in this project.`,
      );
    }
    for (const [field, value] of Object.entries(values)) {
      resolved[`db.${alias}.${field}`] = value;
    }
  }
  return resolved;
}

/**
 * The same settings, with what these databases are to the service noted in them: they are about to be on
 * another server than it, and a database is only ever looked up on one's own. The password that opens all of
 * a database's server only comes along for a service that uses it.
 */
export function rememberDatabases(
  deps: Pick<AppDeps, "db" | "secrets">,
  project: string,
  spec: AppServiceSpec,
  leaving: (service: string) => boolean,
): AppServiceSpec {
  const variables = [findProject(deps.db, project)?.sealedEnv, spec.sealedEnv]
    .map((sealed) => (sealed === undefined ? "" : openEnv(deps, sealed)))
    .join("\n");
  const databases = Object.entries(spec.references.databases).map(([alias, reference]) => {
    const values = leaving(reference.service) ? valuesHere(deps, project, reference.service) : null;
    if (values !== null && !variables.includes(`$(db.${alias}.rootPassword)`)) {
      delete values.rootPassword;
    }
    return [
      alias,
      values === null
        ? reference
        : {
            ...reference,
            sealedValues: deps.secrets.seal(JSON.stringify(values), TEMPLATE_SECRET_CONTEXT),
          },
    ] as const;
  });
  return { ...spec, references: { ...spec.references, databases: Object.fromEntries(databases) } };
}

/** The same settings, without what was noted of databases that are on this server again. */
export function forgetDatabases(spec: AppServiceSpec, isHere: (service: string) => boolean): AppServiceSpec {
  const databases = Object.entries(spec.references.databases).map(
    ([alias, reference]) =>
      [alias, isHere(reference.service) ? { service: reference.service } : reference] as const,
  );
  return { ...spec, references: { ...spec.references, databases: Object.fromEntries(databases) } };
}
