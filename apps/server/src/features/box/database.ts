import { type BOX_DATABASE_VARIABLES, databaseEngineInfo } from "@opsifier/contract";
import type { StoredDatabase } from "../databases/spec";
import type { AppServiceSpec } from "../services/spec";
import { databaseAddress } from "../templates/references";

/** What a box calls the database it was made with, in `$(db.db.password)`. */
const ALIAS = "db";

/** Lets a box's variables refer to a database of its project. */
export const databaseReference = (service: string): AppServiceSpec["references"] => ({
  secrets: {},
  databases: { [ALIAS]: { service } },
});

/**
 * What a box is told of its database. The password, and the URL that holds it, are references: each
 * deployment fills them in with what they are then, and nobody who reads the variables sees either.
 */
export const databaseVariables = (
  project: string,
  service: string,
  { engine, databaseName, user }: Pick<StoredDatabase, "engine" | "databaseName" | "user">,
): Record<(typeof BOX_DATABASE_VARIABLES)[number], string> => ({
  DB_HOST: databaseAddress(project, service),
  DB_PORT: String(databaseEngineInfo[engine].port),
  DB_NAME: databaseName ?? "",
  DB_USER: user,
  DB_PASSWORD: `$(db.${ALIAS}.password)`,
  DATABASE_URL: `$(db.${ALIAS}.url)`,
});
