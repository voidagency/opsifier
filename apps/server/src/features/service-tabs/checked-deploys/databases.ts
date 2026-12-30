import type { CheckedDatabase, DatabaseEngine } from "@opsifier/contract";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { engineHasBackups } from "../../backups/engines";
import { findBackup, settleRestores, updateBackup } from "../../backups/repo";
import { performDatabaseRestore } from "../../backups/restore";
import { removeStoredFile, takeDatabaseBackup } from "../../backups/run";
import { hasRunningTask, listDatabaseNames, recordedSource } from "../../backups/service";
import { type Mention, stackMentions } from "../../compose/inspect";
import { type DatabaseRecord, isDatabaseRecord } from "../../databases/service";
import { usesIn, usesOf } from "../../project-move/uses";
import type { AskedUses } from "../../project-move/wire";
import { mentionsOf } from "../../projects/isolation";
import { readApplied } from "../../services/applied";
import { projectAliases, qualifiedName } from "../../services/compile/names";
import { listServiceRecords, type ServiceRecord } from "../../services/repo";
import type { ServiceTarget } from "../../services/service";
import { findProviderRow } from "../../storage-providers/repo";
import { BUILT_IN_PROVIDER_ID } from "../../storage-providers/service";
import { databaseWords } from "./names";
import { listCheckedDeploys } from "./repo";

export interface ProjectDatabase {
  service: string;
  engine: DatabaseEngine;
  /** The service is told to connect to it. */
  used: boolean;
  /** It can be copied, and put back. */
  copied: boolean;
  /** Somebody stopped it: nothing writes in it, and nothing can be copied from it. */
  stopped: boolean;
  /** The other services that work with it. */
  sharedWith: string[];
}

export const databaseRecords = (deps: Pick<AppDeps, "db">, project: string): DatabaseRecord[] =>
  listServiceRecords(deps.db, project).filter(isDatabaseRecord);

/** The names each of these databases answers to, to look for in what a service is told to connect to. */
export const askedAbout = (project: string, databases: readonly DatabaseRecord[]): AskedUses => ({
  project,
  services: databases.map(({ name, spec }) => ({
    name,
    names: [qualifiedName(project, name), ...projectAliases(project, name, spec.copyOf)],
  })),
});

/** The databases of the service's project on this server, and which of them it is told to connect to. */
export async function projectDatabases(
  deps: AppDeps,
  { projectName }: ServiceTarget,
  record: ServiceRecord,
): Promise<ProjectDatabase[]> {
  const found = databaseRecords(deps, projectName);
  const asked = askedAbout(projectName, found);
  const { uses } = await usesOf(deps, record, asked);
  const others: { name: string; uses: Set<string> }[] = [];
  for (const other of neighbours(deps, projectName, record.name)) {
    const { uses } = await usesOf(deps, other, asked);
    const running = usesIn(deployedMentions(deps, projectName, other), [], projectName, asked.services);
    others.push({ name: other.name, uses: new Set([...uses, ...running]) });
  }
  return found.map(({ name, spec }) => ({
    service: name,
    engine: spec.database.engine,
    used: uses.has(name),
    copied: engineHasBackups(spec.database.engine),
    stopped: spec.stopped,
    sharedWith: others.filter((other) => other.uses.has(name)).map((other) => other.name),
  }));
}

/**
 * Whether a service is of those that work in another one's databases, as a worker does. A box is left out: what
 * runs there is somebody's work in progress, and theirs to stop.
 */
export const canShare = (record: ServiceRecord): boolean =>
  !isDatabaseRecord(record) && record.spec.box === null;

/** The project's other services that can be at work in a database of it. */
export const neighbours = (deps: Pick<AppDeps, "db">, project: string, service: string): ServiceRecord[] =>
  listServiceRecords(deps.db, project).filter(
    (other) => other.name !== service && canShare(other) && other.applied !== null,
  );

interface Deployed {
  swarm?: { TaskTemplate?: { ContainerSpec?: { Env?: string[]; Command?: string[]; Args?: string[] } } };
  env?: Mention[];
  source?: { type: string; content?: string };
}

/** What it was told when it was deployed, which is what runs, whatever was saved since. */
function deployedMentions(deps: AppDeps, projectName: string, record: ServiceRecord): Mention[] {
  const { swarm, env, source } = (readApplied(deps, { projectName, serviceName: record.name }, record) ??
    {}) as Deployed;
  const { Env = [], Command = [], Args = [] } = swarm?.TaskTemplate?.ContainerSpec ?? {};
  return [
    ...Env.map((line) => {
      const [key = "", ...value] = line.split("=");
      return { key, value: value.join("=") };
    }),
    ...[...Command, ...Args].map((value) => ({ key: null, value })),
    ...(env ?? []).map(({ key, value }) => ({ key, value })),
    ...(source?.content === undefined ? [] : stackMentions(source.content)),
  ];
}

/**
 * Which databases of a server the service uses: those it names. A server that others use too has databases
 * that are none of its business, and putting those back would undo somebody else's work. One that names none
 * of them says nothing, and then all of them are looked after.
 */
async function databasesOf(
  deps: AppDeps,
  target: ServiceTarget,
  record: ServiceRecord,
  server: DatabaseRecord,
): Promise<{ names: string[]; others: string[] }> {
  const { databases } = await listDatabaseNames(deps, {
    projectName: target.projectName,
    serviceName: server.name,
  });
  const words = databaseWords(await mentionsOf(deps, target, record), record);
  if (Object.values(record.spec.references.databases).some(({ service }) => service === server.name)) {
    words.add(server.spec.database.databaseName ?? "");
  }
  const named = databases.filter((name) => words.has(name));
  return named.length === 0
    ? { names: databases, others: [] }
    : { names: named, others: databases.filter((name) => !words.has(name)) };
}

const COPY_NAME = "Before a checked deployment";

/** Copies what the service keeps in these databases, one after the other, telling of each as it is done. */
export async function copyDatabases(
  deps: AppDeps,
  ctx: ActionContext,
  target: ServiceTarget,
  record: ServiceRecord,
  services: readonly string[],
  done: (database: CheckedDatabase) => void,
): Promise<void> {
  const provider = findProviderRow(deps.db, BUILT_IN_PROVIDER_ID);
  if (provider === undefined) {
    throw new Error("The built-in Local Disk is missing, so no database can be copied.");
  }
  const { projectName } = target;
  for (const server of databaseRecords(deps, projectName).filter(({ name }) => services.includes(name))) {
    const database = { projectName, serviceName: server.name };
    const { engine } = server.spec.database;
    const without = (skipped: CheckedDatabase["skipped"]): CheckedDatabase => ({
      service: server.name,
      engine,
      databaseName: null,
      backupId: null,
      sizeBytes: null,
      skipped,
      restored: false,
      heldBackupIds: [],
    });
    if (!engineHasBackups(engine)) {
      ctx.log(`${server.name} has no copies to give: what it holds stays as it is.`);
      done(without("no-copies"));
      continue;
    }
    if (server.spec.stopped) {
      ctx.log(`${server.name} is stopped: nothing is copied from it, and nothing writes in it.`);
      done(without("not-running"));
      continue;
    }
    if (!(await hasRunningTask(deps, database))) {
      // It may be back in a moment, for the new version to change what it holds.
      throw new Error(`${server.name} should be running and is not.`);
    }
    const { names, others } = await databasesOf(deps, target, record, server);
    if (others.length > 0) {
      ctx.log(
        `Of the databases of ${server.name}, ${target.serviceName} names ${names.join(", ")}. Left alone: ${others.join(", ")}.`,
      );
    }
    for (const databaseName of names) {
      ctx.log(`Copying ${databaseName} of ${server.name}`);
      const { id, sizeBytes } = await takeDatabaseBackup(
        deps,
        {
          target: database,
          scope: "database",
          databaseName,
          provider,
          directory: `safety/${projectName}/${server.name}`,
          origin: "safety",
          configId: null,
          name: COPY_NAME,
          rights: true,
        },
        ctx,
      );
      done({ ...without(null), databaseName, backupId: id, sizeBytes });
    }
  }
}

export interface PuttingBack {
  project: string;
  database: Pick<CheckedDatabase, "service" | "databaseName">;
  backupId: string;
  actorEmail: string | undefined;
  /** Told of the copy taken of what it holds until now, whatever becomes of the rest. */
  onHeld: (backupId: string) => void;
  /** Told that it holds what the copy says, in the same stroke as the end of that restore. */
  onBack: () => void;
}

/**
 * Makes one database exactly what its copy says. A restore of it that was left unfinished is settled by this
 * one, which replaced all of it.
 */
export async function putBack(
  deps: AppDeps,
  ctx: ActionContext,
  { project, database: { service, databaseName }, backupId, actorEmail, onHeld, onBack }: PuttingBack,
): Promise<void> {
  const target = { projectName: project, serviceName: service };
  const backup = findBackup(deps.db, backupId);
  const provider =
    backup?.storageProviderId == null ? undefined : findProviderRow(deps.db, backup.storageProviderId);
  if (backup === undefined || backup.deletedAt !== null || provider === undefined) {
    throw new Error(`The copy of ${databaseName} of ${service} is no longer there.`);
  }
  await performDatabaseRestore(
    deps,
    {
      target,
      scope: "database",
      databaseName,
      source: recordedSource(backup, provider),
      actorEmail,
      exact: true,
      onSafetyCopy: onHeld,
      onRestored: () => {
        if (databaseName !== null && settleRestores(deps.db, project, service, databaseName) > 0) {
          ctx.log("What an earlier restore left unfinished is settled.");
        }
        onBack();
      },
    },
    ctx,
  );
}

/** The copies to go back with. */
export const copiesOf = (databases: readonly CheckedDatabase[]): string[] =>
  databases.flatMap(({ backupId }) => backupId ?? []);

/** The same, with what the databases held each time one was put back. */
export const allCopiesOf = (databases: readonly CheckedDatabase[]): string[] =>
  databases.flatMap(({ backupId, heldBackupIds }) => [
    ...(backupId === null ? [] : [backupId]),
    ...heldBackupIds,
  ]);

/**
 * What the checked deployments of a service kept to go back with, when the service itself is going. One that
 * never got to its end may have left its databases without what they held: what was kept of that stays.
 */
export async function dropCheckedCopies(
  deps: AppDeps,
  target: ServiceTarget,
  log: (line: string) => void,
): Promise<void> {
  for (const { status, record } of listCheckedDeploys(deps.db, target)) {
    const copies = allCopiesOf(record.databases);
    if (status === "stuck" || status === "interrupted") {
      if (copies.length > 0) {
        log(
          "A checked deployment never got to its end: the copies of its databases stay among their backups",
        );
      }
    } else {
      await dropCopies(deps, copies, log);
    }
  }
}

/** Gives back the room copies take. One that can't be removed is only worth a line: it is listed too. */
export async function dropCopies(
  deps: AppDeps,
  backupIds: readonly string[],
  log: (line: string) => void,
): Promise<void> {
  for (const backupId of backupIds) {
    const backup = findBackup(deps.db, backupId);
    if (backup === undefined || backup.deletedAt !== null) {
      continue;
    }
    const { databaseName, serviceName } = backup;
    try {
      await removeStoredFile(deps, backup);
      updateBackup(deps.db, backup.id, { deletedAt: new Date(deps.now()) });
    } catch (error) {
      log(
        `Could not remove a copy of ${databaseName} of ${serviceName}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
