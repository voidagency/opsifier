import { duplicateActionType } from "@opsifier/contract";
import { and, desc, eq, gt, isNull, ne } from "drizzle-orm";
import type { ActionContext, ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { actions } from "../../core/db/schema";
import { findAction } from "../actions/repo";
import { type DatabaseRecord, isDatabaseRecord, requireDatabase } from "../databases/service";
import type { StoredDatabase } from "../databases/spec";
import { runStart, runStop } from "../services/lifecycle";
import { inspectOwnedService } from "../services/ownership";
import { listServiceRecords, saveServiceSpec } from "../services/repo";
import type { ServiceTarget } from "../services/service";
import { untilDatabaseAnswers } from "./restore";
import { describeFailure } from "./run";
import { hasRunningTask } from "./service";

/**
 * How a database stands for what has to read all that it holds: it runs, it is down and holds something, it is
 * down and never held anything here, or it should run and does not, which somebody has to look at first.
 */
export type DatabaseState = "running" | "down" | "empty" | "troubled";

export async function databaseStateOf(deps: AppDeps, record: DatabaseRecord): Promise<DatabaseState> {
  const target = { projectName: record.projectName, serviceName: record.name };
  if (await hasRunningTask(deps, target)) {
    return "running";
  }
  const swarm = await inspectOwnedService(deps, target);
  if ((swarm?.spec.Mode?.Replicated?.Replicas ?? 0) > 0) {
    return "troubled";
  }
  // One that was copied or moved here and never started has its data already.
  return (await deps.docker.inspectVolume(record.spec.database.volume)) === null ? "empty" : "down";
}

const STOP_TYPE = "service.stop";

function noteAwake(deps: AppDeps, target: ServiceTarget, awake: StoredDatabase["awake"]): void {
  const { projectName, serviceName } = target;
  const { spec } = requireDatabase(deps, target);
  const database = { ...spec.database, awake };
  saveServiceSpec(deps.db, projectName, serviceName, { ...spec, database }, new Date(deps.now()));
}

/** Never in the way of how the work itself ended. A note that stays is settled by the next start of the panel. */
function forgetAwake(deps: AppDeps, target: ServiceTarget): void {
  try {
    noteAwake(deps, target, null);
  } catch (error) {
    deps.logger.warn({ err: error, ...target }, "Could not note that a database no longer runs to be read");
  }
}

/**
 * Has a database that is down run for as long as its data is read, and stops it again, however that ends. Any other
 * is left alone: one that is to run is never stopped for having been away for a moment. Whoever calls this holds
 * the service, so that nobody starts or removes it meanwhile.
 *
 * It is noted before it starts, for {@link finishInterrupted}. A move has no Action of its own on the service, and
 * sees by itself to what it was cut short in.
 */
export async function whileAwake<T>(
  deps: AppDeps,
  target: ServiceTarget,
  ctx: ActionContext,
  read: () => Promise<T>,
): Promise<T> {
  const { serviceName } = target;
  if ((await databaseStateOf(deps, requireDatabase(deps, target))) !== "down") {
    return read();
  }
  ctx.log(`${serviceName}: not running, so it is started for as long as its data is read`);
  const isNoted = findAction(deps.db, ctx.id) !== undefined;
  if (isNoted) {
    noteAwake(deps, target, { actionId: ctx.id });
  }
  try {
    await runStart(deps, target, ctx);
    await untilDatabaseAnswers(deps, target);
    return await read();
  } finally {
    // Cancelled or not, it goes back to how it was.
    const isStopped = await runStop(deps, target, { ...ctx, signal: new AbortController().signal }).then(
      () => {
        ctx.log(`${serviceName}: stopped again, as it was`);
        return true;
      },
      (error: unknown) => {
        ctx.log(`${serviceName}: could not be stopped again, so it may still run: ${describeFailure(error)}`);
        return false;
      },
    );
    // Only a panel that is stopping leaves it to its next start. Otherwise people were told, and may use it by then.
    if (isNoted && (isStopped || !deps.actions.isStopping())) {
      forgetAwake(deps, target);
    }
  }
}

/** What somebody last asked of a service since an Action on it. What the panel does by itself doesn't count. */
function askedSince(deps: AppDeps, target: ServiceTarget, { seq }: ActionRow): ActionRow | undefined {
  return deps.db
    .select()
    .from(actions)
    .where(
      and(
        eq(actions.projectName, target.projectName),
        eq(actions.serviceName, target.serviceName),
        isNull(actions.node),
        gt(actions.seq, seq),
        ne(actions.type, duplicateActionType),
        ne(actions.origin, "system"),
      ),
    )
    .orderBy(desc(actions.seq))
    .limit(1)
    .get();
}

/** Why a database that was only started to be read is not the panel's to stop any more. Null when it still is. */
function reasonToLeave(deps: AppDeps, target: ServiceTarget, actionId: string): string | null {
  const reading = findAction(deps.db, actionId);
  if (reading === undefined) {
    return "nothing says any more whether somebody asked for it since";
  }
  const asked = askedSince(deps, target, reading);
  // What was waiting went with the panel, and still says what its people wanted.
  return asked === undefined || asked.type === STOP_TYPE ? null : `« ${asked.title} » was asked for since`;
}

async function stopAgain(deps: AppDeps, target: ServiceTarget, ctx: ActionContext): Promise<void> {
  const { serviceName } = target;
  const { awake } = requireDatabase(deps, target).spec.database;
  if (awake === null) {
    ctx.log("It has been seen to meanwhile: there is nothing left to do.");
    return;
  }
  ctx.log(`The panel stopped while ${serviceName} ran only for its data to be read`);
  const reason = reasonToLeave(deps, target, awake.actionId);
  if (reason !== null) {
    noteAwake(deps, target, null);
    throw new Error(leftRunning(serviceName, reason));
  }
  try {
    await runStop(deps, target, ctx);
  } catch (error) {
    if (!deps.actions.isStopping()) {
      forgetAwake(deps, target);
    }
    throw new Error(leftRunning(serviceName, `it could not be stopped: ${describeFailure(error)}`), {
      cause: error,
    });
  }
  noteAwake(deps, target, null);
}

const leftRunning = (service: string, reason: string): string =>
  `${service} was started only for its data to be read, and may still run, for ${reason}. Stop it if nobody needs it.`;

/** Whether nothing of a database is there to be stopped. */
async function isAsleep(deps: AppDeps, target: ServiceTarget): Promise<boolean> {
  const swarm = await inspectOwnedService(deps, target);
  return (
    swarm === null ||
    ((swarm.spec.Mode?.Replicated?.Replicas ?? 0) === 0 && requireDatabase(deps, target).spec.stopped)
  );
}

/**
 * After a panel that stopped while it had a database run to read it: stops it again, in an Action of its own, so
 * that its people see what happened. One that somebody asked for since is left running, and so is one nobody can
 * tell this of: that Action then fails, which is how its people are told.
 */
export async function finishInterrupted(deps: AppDeps): Promise<void> {
  for (const record of listServiceRecords(deps.db)) {
    if (!isDatabaseRecord(record) || record.spec.database.awake === null) {
      continue;
    }
    const target = { projectName: record.projectName, serviceName: record.name };
    const label = `${record.projectName}/${record.name}`;
    try {
      if (await isAsleep(deps, target)) {
        noteAwake(deps, target, null);
        continue;
      }
      deps.actions.enqueue({
        type: STOP_TYPE,
        title: `Stop again ${label}`,
        ...target,
        run: (ctx) => stopAgain(deps, target, ctx),
      });
    } catch (error) {
      // Left as it is, for the next start to try again.
      deps.logger.warn(
        { err: error, service: label },
        "Could not stop a database again that only ran for its data to be read",
      );
    }
  }
}
