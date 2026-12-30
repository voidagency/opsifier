import { setTimeout as sleep } from "node:timers/promises";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { usesOf } from "../../project-move/uses";
import type { AskedUses } from "../../project-move/wire";
import { isBusy } from "../../services/busy";
import { listServiceRecords } from "../../services/repo";
import { requireService, type ServiceTarget } from "../../services/service";
import { askedAbout, canShare, databaseRecords } from "./databases";
import { assertMayDeploy } from "./revertible";

/**
 * What comes to work with databases that a checked deployment looks after, and was not there when that began:
 * nothing would stop it while they go back, and what it wrote would go with the rest.
 */

/** The services that never ran and would work with these databases once they do. */
export async function newcomersTo(
  deps: AppDeps,
  { projectName, serviceName }: ServiceTarget,
  databases: readonly string[],
): Promise<string[]> {
  const looked = databaseRecords(deps, projectName).filter(({ name }) => databases.includes(name));
  const asked = askedAbout(projectName, looked);
  const names: string[] = [];
  for (const record of listServiceRecords(deps.db, projectName)) {
    if (record.name === serviceName || !canShare(record) || record.applied !== null) {
      continue;
    }
    if ((await usesOf(deps, record, asked)).uses.size > 0) {
      names.push(record.name);
    }
  }
  return names;
}

/** Those that something is at work on. The others wait once they are deployed, see {@link awaitItsDatabases}. */
export const onTheirWay = (
  deps: Pick<AppDeps, "db" | "actions">,
  { projectName }: ServiceTarget,
  names: readonly string[],
): string[] => names.filter((serviceName) => isBusy(deps, { projectName, serviceName }));

/**
 * Called by whatever is about to run a version of a service. Waits for the end of the checked deployment that
 * looks after a database it is told to connect to, then refuses one that a way back left half way. `kept` says
 * what a version that comes back was told, in place of what is saved.
 */
export async function awaitItsDatabases(
  deps: AppDeps,
  ctx: ActionContext,
  target: ServiceTarget,
  kept?: (asked: AskedUses) => ReadonlySet<string>,
): Promise<void> {
  const { projectName } = target;
  for (let told = false; ; told = true) {
    // Read again each time: what is saved meanwhile is what will run.
    const record = requireService(deps, target);
    if (!canShare(record)) {
      return;
    }
    const asked = askedAbout(projectName, databaseRecords(deps, projectName));
    const uses = kept?.(asked) ?? (await usesOf(deps, record, asked)).uses;
    const [holder] = [...uses].flatMap(
      (serviceName) => deps.actions.heldBy({ projectName, serviceName }, ctx.id) ?? [],
    );
    if (holder === undefined) {
      assertMayDeploy(deps, record, uses);
      return;
    }
    if (!told) {
      ctx.log(`Waiting for the end of "${holder}", which looks after a database this works with`);
    }
    await sleep(deps.rollout.pollMs, undefined, { signal: ctx.signal });
  }
}
