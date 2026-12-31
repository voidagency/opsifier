import type { AppDeps } from "../../core/context";
import { type SwarmServiceSpec, waitForRollout } from "../../core/docker";
import { imageNamesOf, neverTwoAtOnce } from "../services/compile/database-folder";
import { identityFor } from "../services/lifecycle";
import { inspectOwnedService } from "../services/ownership";
import { findService } from "../services/repo";
import type { ServiceTarget } from "../services/service";
import type { MoveContext } from "./context";

/** On a service that was shut off: the networks and ports it had, to be given back to it. */
const SHUT_OFF_LABEL = "opsifier.move.shut-off";

/** The names its settings give to its image, which can run under its id. */
const imagesOf = (deps: Pick<AppDeps, "db">, { projectName, serviceName }: ServiceTarget): string[] => {
  const record = findService(deps.db, projectName, serviceName);
  return record === undefined ? [] : imageNamesOf(record.spec);
};

type Reach = Pick<SwarmServiceSpec, "EndpointSpec"> & Pick<SwarmServiceSpec["TaskTemplate"], "Networks">;

async function update(
  deps: AppDeps,
  target: ServiceTarget,
  { name, spec }: { name: string; spec: SwarmServiceSpec },
  { Networks, EndpointSpec }: Reach,
  Labels: Record<string, string>,
  ctx: MoveContext,
): Promise<void> {
  const desired = spec.Mode?.Replicated?.Replicas ?? 0;
  const previous = new Set((await deps.docker.listTasks({ service: name })).map(({ id }) => id));
  const next = neverTwoAtOnce(
    { ...spec, Labels, TaskTemplate: { ...spec.TaskTemplate, Networks }, EndpointSpec },
    imagesOf(deps, target),
  );
  await deps.docker.updateService(name, next, { registryAuth: identityFor(deps, target, next) });
  if (desired > 0) {
    await waitForRollout({
      docker: deps.docker,
      timing: deps.rollout,
      service: name,
      desired,
      previousTaskIds: previous,
      signal: ctx.signal,
      log: ctx.log,
    });
  }
}

/**
 * Takes a service off every network it is on and closes its ports. What runs of it goes on, on the network
 * Docker gives whatever has none, where nothing knows its address: a database can be read from beginning to
 * end without anybody writing to it meanwhile, and its names are free for whatever answers to them on
 * another server. Asked twice, it does it once.
 */
export async function shutOff(deps: AppDeps, target: ServiceTarget, ctx: MoveContext): Promise<void> {
  const swarm = await inspectOwnedService(deps, target);
  if (swarm === null || swarm.spec.Labels?.[SHUT_OFF_LABEL] !== undefined) {
    return;
  }
  const { spec } = swarm;
  const had: Reach = { Networks: spec.TaskTemplate.Networks, EndpointSpec: spec.EndpointSpec };
  await update(
    deps,
    target,
    swarm,
    { Networks: [], EndpointSpec: { Mode: spec.EndpointSpec?.Mode ?? "vip" } },
    { ...spec.Labels, [SHUT_OFF_LABEL]: JSON.stringify(had) },
    ctx,
  );
}

export const isShutOff = async (deps: AppDeps, target: ServiceTarget): Promise<boolean> =>
  (await inspectOwnedService(deps, target))?.spec.Labels?.[SHUT_OFF_LABEL] !== undefined;

/** Gives a service that was shut off its networks and ports back. Any other stays as it is. */
export async function letBackIn(deps: AppDeps, target: ServiceTarget, ctx: MoveContext): Promise<void> {
  const swarm = await inspectOwnedService(deps, target);
  const kept = swarm?.spec.Labels?.[SHUT_OFF_LABEL];
  if (swarm === null || kept === undefined) {
    return;
  }
  const { [SHUT_OFF_LABEL]: _, ...labels } = swarm.spec.Labels ?? {};
  await update(deps, target, swarm, JSON.parse(kept) as Reach, labels, ctx);
}
