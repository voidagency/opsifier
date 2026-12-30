import { createHash } from "node:crypto";
import type { CheckedDeployInternals } from "@opsifier/contract";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { runComposeStart, runComposeStop } from "../../compose/lifecycle";
import { runStart, runStop } from "../../services/lifecycle";
import { inspectOwnedService } from "../../services/ownership";
import { findService, findServiceById, type ServiceRecord } from "../../services/repo";
import type { ServiceTarget } from "../../services/service";

/**
 * The other services that work with the databases of the one that is deployed, such as its worker. They stop
 * while those go back: what they would write meanwhile would be lost or in the way, and what they hold open
 * can keep a table from being replaced.
 */

type Marked = CheckedDeployInternals["sharers"][number];

/** Tells one deployment of a service from the next. What is sealed is never twice the same. */
const markOf = ({ applied }: Pick<ServiceRecord, "applied">): string | null =>
  applied === null ? null : createHash("sha256").update(applied).digest("hex").slice(0, 16);

export const marked = (deps: Pick<AppDeps, "db">, project: string, names: readonly string[]): Marked[] =>
  names.flatMap((name) => {
    const record = findService(deps.db, project, name);
    return record === undefined || record.id === null ? [] : [{ id: record.id, mark: markOf(record) }];
  });

/** Whether one of them was deployed since: what runs of it may count on what the databases hold now. */
export const deployedSince = (deps: Pick<AppDeps, "db">, sharers: readonly Marked[]): boolean =>
  sharers.some(({ id, mark }) => {
    const record = findServiceById(deps.db, id);
    return record !== undefined && markOf(record) !== mark;
  });

/**
 * Whether one of those that work with its databases today came to them since: what it wrote there is its own,
 * and would go with the rest. One that was only given other settings runs as it did.
 */
export const joinedSince = (
  deps: Pick<AppDeps, "db">,
  project: string,
  today: readonly string[],
  { sharers, others }: CheckedDeployInternals,
): boolean =>
  marked(deps, project, today).some(
    ({ id, mark }) =>
      !sharers.some((one) => one.id === id) && !others.some((one) => one.id === id && one.mark === mark),
  );

const targetOf = ({ projectName, name }: ServiceRecord): ServiceTarget => ({
  projectName,
  serviceName: name,
});

/** By what Docker is to run of an app, since the panel can have stopped between that and writing it down. */
export async function isUp(deps: AppDeps, record: ServiceRecord): Promise<boolean> {
  if (record.spec.compose !== null) {
    return !record.spec.stopped;
  }
  const swarm = await inspectOwnedService(deps, targetOf(record));
  return (swarm?.spec.Mode?.Replicated?.Replicas ?? 0) > 0;
}

/** Whether starting it has something to change, in Docker or in what the panel says of it. */
export const isAsleep = async (deps: AppDeps, record: ServiceRecord): Promise<boolean> =>
  record.spec.stopped || !(await isUp(deps, record));

export interface Pausing {
  internal: CheckedDeployInternals;
  /** Called each time one is stopped, or runs again. */
  save: () => void;
}

/** Stops those of these services that run, and remembers which. */
export async function pause(
  deps: AppDeps,
  ctx: ActionContext,
  project: string,
  names: readonly string[],
  { internal, save }: Pausing,
): Promise<void> {
  for (const name of names) {
    const record = findService(deps.db, project, name);
    if (record === undefined || record.id === null) {
      continue;
    }
    // Nobody knows how much of a stack runs that an earlier try was starting again.
    const halfUp = record.spec.compose !== null && internal.paused.includes(record.id);
    if (!halfUp && !(await isUp(deps, record))) {
      continue;
    }
    ctx.log(`Stopping ${name}, which works with the same databases`);
    // Written first: whoever finishes this later has to know what to start again.
    internal.paused = [...new Set([...internal.paused, record.id])];
    save();
    await (record.spec.compose === null ? runStop : runComposeStop)(deps, targetOf(record), ctx);
  }
}

/** Starts again what was stopped, by this Action or by one that was cut short. Answers with what did not. */
export async function resume(
  deps: AppDeps,
  ctx: ActionContext,
  { internal, save }: Pausing,
): Promise<string | null> {
  const failures: string[] = [];
  for (const id of [...internal.paused]) {
    const record = findServiceById(deps.db, id);
    try {
      // A stack that did not stop to the end counts as running, with a part of it down.
      if (record !== undefined && (record.spec.compose !== null || (await isAsleep(deps, record)))) {
        ctx.log(`Starting ${record.name} again`);
        await (record.spec.compose === null ? runStart : runComposeStart)(deps, targetOf(record), ctx);
      }
      internal.paused = internal.paused.filter((one) => one !== id);
      save();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      failures.push(`${record?.name} could not be started again: ${reason}`);
    }
  }
  return failures.length === 0 ? null : failures.join(" ");
}
