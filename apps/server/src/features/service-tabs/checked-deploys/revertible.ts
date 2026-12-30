import type { CheckedDatabase } from "@opsifier/contract";
import type { AppDeps } from "../../../core/context";
import { conflict } from "../../../core/errors";
import { findBackup, listUnresolvedRestores } from "../../backups/repo";
import { findReleaseRow } from "../../releases/repo";
import { listServiceRecords, type ServiceRecord } from "../../services/repo";
import { type CheckedDeployRow, listCheckedDeploys } from "./repo";
import { deployedSince } from "./sharers";

/** A copy that is still there to be put back. */
function hasCopy(deps: Pick<AppDeps, "db">, { backupId }: CheckedDatabase): boolean {
  const backup = backupId === null ? undefined : findBackup(deps.db, backupId);
  return backup?.status === "succeeded" && backup.deletedAt === null;
}

/**
 * A restore of it by its own way back did not end, there or forward again, and nobody knows what it holds. One
 * that a person asked for since is known by another safety copy, and is theirs to settle.
 */
export const isBroken = (
  deps: Pick<AppDeps, "db">,
  project: string,
  { service, heldBackupIds }: Pick<CheckedDatabase, "service" | "heldBackupIds">,
): boolean =>
  listUnresolvedRestores(deps.db, project, service).some(
    ({ safetyBackupId }) => safetyBackupId !== null && heldBackupIds.includes(safetyBackupId),
  );

/** Whether its copy still has to be put back, for the version from before to find what it left. */
export const isWaiting = (deps: Pick<AppDeps, "db">, project: string, database: CheckedDatabase): boolean =>
  database.backupId !== null && (!database.restored || isBroken(deps, project, database));

/** Whether a version is the one that runs, for certain. One that was put back runs under a number of its own. */
export function isActive(deps: Pick<AppDeps, "db">, record: ServiceRecord, release: number | null): boolean {
  const active = record.deployed?.release ?? null;
  if (record.runtimeUncertain !== null || active === null || record.id === null) {
    return false;
  }
  return active === release || findReleaseRow(deps.db, record.id, active)?.rollbackOf === release;
}

/** Whether its way back touched the databases already: only going on makes sense of what they hold. */
export const hasBegun = (
  deps: Pick<AppDeps, "db">,
  project: string,
  databases: readonly CheckedDatabase[],
): boolean =>
  databases.some(
    (database) => database.backupId !== null && (database.restored || isBroken(deps, project, database)),
  );

/**
 * Whether it can still be undone: what runs is what it put in place, and the version and the copies from
 * before are still there. Whatever was deployed since is not its to undo, and the same goes for a worker that
 * was: with the databases from before, it would run on data it does not know.
 */
export function canRevert(deps: Pick<AppDeps, "db">, record: ServiceRecord, row: CheckedDeployRow): boolean {
  const { previousRelease, databases, internal } = row.record;
  if (row.status === "running" || row.status === "reverted" || row.status === "failed") {
    return false;
  }
  if (record.id === null || previousRelease === null) {
    return false;
  }
  if (findReleaseRow(deps.db, record.id, previousRelease) === undefined) {
    return false;
  }
  const waiting = databases.filter((database) => isWaiting(deps, record.projectName, database));
  if (!waiting.every((database) => hasCopy(deps, database))) {
    return false;
  }
  if (
    waiting.length > 0 &&
    !hasBegun(deps, record.projectName, databases) &&
    deployedSince(deps, internal.sharers)
  ) {
    return false;
  }
  const active = record.deployed?.release ?? null;
  const running = active === null ? undefined : findReleaseRow(deps.db, record.id, active);
  if (running?.actionId === row.id && running.rollbackOf === null) {
    return true;
  }
  // One that never got to its end may have left the version from before in place, or put it back, and stopped
  // there: with other data, or with what works with it still asleep.
  return (
    row.status !== "kept" &&
    (active === previousRelease || running?.rollbackOf === previousRelease) &&
    (waiting.length > 0 ||
      internal.paused.length > 0 ||
      record.spec.stopped ||
      record.runtimeUncertain !== null)
  );
}

/** Whether its copies may still have to be put back, by undoing it or by hand. */
export const isOfUse = (deps: Pick<AppDeps, "db">, record: ServiceRecord, row: CheckedDeployRow): boolean =>
  canRevert(deps, record, row) ||
  ((row.status === "stuck" || row.status === "interrupted") &&
    row.record.databases.some((database) => hasCopy(deps, database)));

/**
 * What a way back that never got to its end left undone: its databases, which don't all hold what they held
 * before, or only the version that goes with them.
 */
export function leftUndone(
  deps: Pick<AppDeps, "db">,
  record: ServiceRecord,
  row: CheckedDeployRow,
): "databases" | "version" | null {
  const { databases, previousRelease } = row.record;
  if (row.status === "kept" || !hasBegun(deps, record.projectName, databases)) {
    return null;
  }
  if (databases.some((database) => isWaiting(deps, record.projectName, database))) {
    return "databases";
  }
  return isActive(deps, record, previousRelease) ? null : "version";
}

/** Whether this service stops while the databases of that deployment go back, since it works with them too. */
const worksWithThem = ({ id }: ServiceRecord, { record: { internal } }: CheckedDeployRow): boolean =>
  id !== null && (internal.paused.includes(id) || internal.sharers.some((sharer) => sharer.id === id));

/** Whether that deployment looks after one of these databases, whoever is told to connect to them. */
const looksAfter = (used: ReadonlySet<string>, { record: { databases } }: CheckedDeployRow): boolean =>
  databases.some(({ service, backupId }) => backupId !== null && used.has(service));

interface HalfWay {
  /** Whose deployment it is. */
  service: ServiceRecord;
  undone: "databases" | "version";
}

/** The ways back of a project that never got to their end, for as long as somebody can still finish them. */
function* waysBackLeftHalfWay(
  deps: Pick<AppDeps, "db">,
  projectName: string,
  isAsked: (service: ServiceRecord, row: CheckedDeployRow) => boolean,
): Iterable<HalfWay> {
  for (const service of listServiceRecords(deps.db, projectName)) {
    for (const row of listCheckedDeploys(deps.db, { projectName, serviceName: service.name })) {
      const undone =
        isAsked(service, row) && canRevert(deps, service, row) ? leftUndone(deps, service, row) : null;
      if (undone !== null) {
        yield { service, undone };
      }
    }
  }
}

/**
 * Refuses to run a service on databases that a way back left half way: its version would write in what is not
 * its own any more, and a site on one that is half loaded can offer whoever comes first to install it. Only
 * for as long as that way back can be finished. `asItIs` says that the version in place would run, and `used`
 * which databases it would work with, for one that had no part in it.
 */
function assertNotHalfWay(
  deps: Pick<AppDeps, "db">,
  record: ServiceRecord,
  asItIs: boolean,
  used: ReadonlySet<string> = new Set(),
): void {
  const isOwn = (service: ServiceRecord) => service.id === record.id;
  const itsOwn = (service: ServiceRecord, row: CheckedDeployRow) =>
    isOwn(service) || worksWithThem(record, row) || looksAfter(used, row);
  for (const { service, undone } of waysBackLeftHalfWay(deps, record.projectName, itsOwn)) {
    if (undone === "version" && !(isOwn(service) && asItIs)) {
      continue;
    }
    if (isOwn(service)) {
      throw conflict(
        "undo_unfinished",
        "The last checked deployment of this service was being undone, and that did not get to its end: its version and its databases do not go together. Undo it again, among its deployments, to finish.",
      );
    }
    throw conflict(
      "undo_unfinished_elsewhere",
      `The databases this service works with were being put back as they were before the last checked deployment of ${service.name}, and that did not get to its end. Undo that deployment again to finish: what it had stopped starts again with it.`,
      undefined,
      { service: service.name },
    );
  }
}

export const assertMayStart = (deps: Pick<AppDeps, "db">, record: ServiceRecord): void =>
  assertNotHalfWay(deps, record, true);

/**
 * The service whose checked deployment was being undone and still is half way, when this one takes part in it:
 * its own, one of its databases, or something that works with them. It can only be finished where it began.
 */
export function halfWayWith(deps: Pick<AppDeps, "db">, record: ServiceRecord): string | null {
  const takesPart = (service: ServiceRecord, row: CheckedDeployRow) =>
    service.id === record.id ||
    worksWithThem(record, row) ||
    row.record.databases.some((database) => database.service === record.name);
  for (const { service } of waysBackLeftHalfWay(deps, record.projectName, takesPart)) {
    return service.name;
  }
  return null;
}

/** A deployment may start from databases that all went back: it finds what the version from before left. */
export const assertMayDeploy = (
  deps: Pick<AppDeps, "db">,
  record: ServiceRecord,
  used?: ReadonlySet<string>,
): void => assertNotHalfWay(deps, record, false, used);
