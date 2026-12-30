import type { AppDeps } from "../../core/context";
import { listActiveServiceActions } from "./repo";
import type { ServiceTarget } from "./service";

/**
 * The services that something waits for or is at work on, as `project/service`: what was asked for each, and
 * what another one has to itself meanwhile, as a checked deployment does with the databases it copies.
 */
export const busyServices = (deps: Pick<AppDeps, "db" | "actions">): Set<string> =>
  new Set([
    ...listActiveServiceActions(deps.db).map(
      ({ projectName, serviceName }) => `${projectName}/${serviceName}`,
    ),
    ...deps.actions.engaged(),
  ]);

export const isBusy = (
  deps: Pick<AppDeps, "db" | "actions">,
  { projectName, serviceName }: ServiceTarget,
): boolean => busyServices(deps).has(`${projectName}/${serviceName}`);
