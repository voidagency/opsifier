import { join } from "node:path";
import { engineImportsSql } from "@opsifier/contract";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { backupOpsFor, systemDatabaseFilter } from "../backups/engines";
import { probeAfterRestore, undoImport, untilAnswering } from "../backups/restore";
import { credentialsOf, humanSize, queryEngine, secretsOf, takeDatabaseBackup } from "../backups/run";
import { requireDatabase } from "../databases/service";
import { qualifiedName } from "../services/compile";
import type { ServiceTarget } from "../services/service";
import { openRecord } from "./record";
import { assertRoomFor, type ImportSource, localFileOf, nameOf, safetyProvider } from "./source";
import { checkSqlFile } from "./sql-file";
import { mysqlLoader, postgresLoader } from "./sql-loaders";

export interface SqlImportRequest {
  target: ServiceTarget;
  databaseName: string;
  emptyFirst: boolean;
  source: ImportSource;
  /** Holds the files of this import, and is removed with it. */
  folder: string;
  actorEmail: string | undefined;
}

/**
 * Runs a SQL file made elsewhere in one database. The whole file is read before anything is touched,
 * and a safety backup comes first: whatever the file does, a failure leaves the data as it was.
 */
export async function performSqlImport(
  deps: AppDeps,
  request: SqlImportRequest,
  ctx: ActionContext,
): Promise<void> {
  const { target, databaseName, emptyFirst, source, folder, actorEmail } = request;
  const record = requireDatabase(deps, target);
  const { engine } = record.spec.database;
  const ops = backupOpsFor(engine);
  if (ops === null || !engineImportsSql(engine)) {
    throw new Error("This engine does not read SQL files.");
  }
  const credentials = credentialsOf(deps, record);
  const service = qualifiedName(target.projectName, target.serviceName);
  const entry = openRecord(deps, ctx, { kind: "database", target, source, databaseName, actorEmail });
  const loader = (engine === "postgres" ? postgresLoader : mysqlLoader)({
    deps,
    service,
    ops,
    credentials,
    databaseName,
    ctx,
  });
  let loading = false;
  const safetyFile = join(folder, `safety${ops.extension}`);

  try {
    ctx.log(`Import of ${nameOf(source)} into database ${databaseName}`);
    const databases = systemDatabaseFilter(
      engine,
      await queryEngine(
        deps,
        service,
        ops.listDatabases(credentials),
        "Could not list the databases on this server",
        secretsOf(credentials),
        ctx.signal,
      ),
    );
    if (!databases.includes(databaseName)) {
      throw new Error(`This server has no database named ${databaseName}.`);
    }

    const path = await localFileOf(deps, source, folder, ctx);
    ctx.log("Reading the whole file before anything is changed");
    const file = await checkSqlFile(path, engine, databaseName, databases, ctx.signal);
    ctx.log(`The file is complete: ${humanSize(file.bytes)} of SQL`);
    await assertRoomFor(deps, file.bytes);

    entry.enter("safety");
    ctx.log("Taking a safety backup of the current data");
    const safety = await takeDatabaseBackup(
      deps,
      {
        target,
        scope: "database",
        databaseName,
        provider: safetyProvider(deps),
        directory: `safety/${target.projectName}/${target.serviceName}`,
        origin: "safety",
        configId: null,
        name: "Before import",
        localCopy: safetyFile,
      },
      ctx,
    );

    entry.enter("importing", { safetyBackupId: safety.id });
    ctx.log("Importing the file");
    loading = true;
    await loader.load(file, emptyFirst);
    loading = false;

    entry.enter("checking");
    ctx.log("Checking the database");
    await probeAfterRestore(deps, target, engine, credentials, databaseName, ctx);
    entry.succeed();
    ctx.log(`Imported ${nameOf(source)} into ${databaseName}`);
  } catch (error) {
    if (loading && !(await loader.untouched())) {
      const putBack = async () => {
        await untilAnswering(deps, target, ops, credentials);
        await loader.putBack(safetyFile);
        await probeAfterRestore(deps, target, engine, credentials, databaseName, ctx);
      };
      throw await undoImport(deps, entry.row, error, putBack, ctx);
    }
    if (loading) {
      ctx.log("The import failed and changed nothing: the database is as it was before.");
    }
    entry.fail(error);
    throw error;
  }
}
