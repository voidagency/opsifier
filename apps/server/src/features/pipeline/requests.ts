import {
  type CheckedDeployStatus,
  checkedDeployActionType,
  checkedDeployStatus,
  checkedRevertActionType,
  MAIN_NODE,
  type PipelineStop,
  type PipelineStopReason,
  rollbackActionType,
} from "@opsifier/contract";
import { nanoid } from "nanoid";
import type { ActionRow } from "../../core/actions";
import { runAs } from "../../core/actions/source";
import type { Principal } from "../../core/auth";
import type { AppDeps } from "../../core/context";
import type { PipelineOutcome } from "../../core/db/schema";
import { LINK_PREFIX, linkCheckedOutcome } from "../../core/link/protocol";
import { findAction, listActions } from "../actions/repo";
import { dropPipelineBuilds } from "../images/builds";
import { findNodeService } from "../nodes/directory";
import { nodesOf } from "../nodes/manager";
import { findNode } from "../nodes/repo";
import { emitEvent } from "../notifications/service";
import { getAddressState } from "../opsifier-address/service";
import { findCheckedStatus } from "../service-tabs/checked-deploys/repo";
import type { ServiceTarget } from "../services/service";
import type { PipelineAct } from "./calls";
import { environmentsIn } from "./known";
import {
  deleteRequest,
  findPipelineProject,
  findRequestOf,
  insertRequest,
  listOpenRequests,
  type PipelineRequestRow,
  pruneRequests,
  updateRequest,
  writeStop,
} from "./repo";

/** On a panel: what pipelines asked for, what became of it, and what follows from that. */

const DAY_MS = 24 * 60 * 60 * 1000;
const KEPT_MS = 90 * DAY_MS;
/** How long a node that answers again has to tell of what it was asked right before the link went. */
const HEARD_MS = 60_000;
/** Past this, what nobody could tell the end of will never be told. */
const LOST_MS = DAY_MS;

/** Those whose answer has yet to come, however long it takes: nobody else can say what became of them. */
const asking = new WeakMap<AppDeps, Set<string>>();

const askingNow = (deps: AppDeps): Set<string> => {
  const known = asking.get(deps) ?? new Set<string>();
  asking.set(deps, known);
  return known;
};

export const OUTCOME_PATH = `${LINK_PREFIX}/pipeline/outcomes`;
const OUTCOME_LIMITS = { timeoutMs: 5000, maxBytes: 4096 };

const ENDED = new Set(["succeeded", "failed", "cancelled", "uncertain"]);
/** What ends well when a version was taken back. */
const WAYS_BACK = new Set<string>([checkedRevertActionType, rollbackActionType]);
const STOPS: Partial<Record<PipelineOutcome, PipelineStopReason>> = {
  reverted: "reverted",
  stuck: "stuck",
  interrupted: "interrupted",
};

const SAID: Record<PipelineStopReason, string> = {
  reverted: "a version it had put in place did not hold and was taken back",
  stuck: "a version it had put in place could not be taken back to the end",
  interrupted: "nobody knows what a version it had put in place is worth",
  asked: "a version was taken back",
};

/** They wait for somebody to look, who has to hear of it. */
async function tellPeople(
  deps: AppDeps,
  { projectName, serviceName }: ServiceTarget,
  { reason, at }: PipelineStop,
): Promise<void> {
  const { panelUrl } = await getAddressState(deps);
  emitEvent(deps, {
    id: `pipeline-stop:${projectName}:${at}`,
    name: "pipelineStopped",
    title: `Delivery pipelines are stopped in ${projectName}`,
    body: [
      `${serviceName}: ${SAID[reason]}.`,
      `They wait for an administrator to look, and to turn them on again: ${panelUrl ?? ""}/projects/${projectName}/settings`,
    ].join("\n"),
  });
}

/** Pipelines do nothing more in the project from now on, until an administrator turns them on again. */
export function stopPipelines(
  deps: AppDeps,
  { projectName, serviceName }: ServiceTarget,
  reason: PipelineStopReason,
  actionId: string | null,
  /** What a pipeline had begun: whoever turned them off meanwhile has yet to hear how it ended. */
  { evenOff = false }: { evenOff?: boolean } = {},
): void {
  const stop: PipelineStop = { reason, serviceName, actionId, at: new Date(deps.now()).toISOString() };
  if (!writeStop(deps.db, projectName, stop, { evenOff })) {
    return;
  }
  dropPipelineBuilds(deps, projectName);
  // The panel's own doing, whoever's request it is found out in.
  runAs({ origin: "system" }, () =>
    deps.actions.record({
      type: "pipeline.stop",
      title: `Stop the delivery pipelines of ${projectName}: ${SAID[reason]} (${serviceName})`,
      projectName,
      serviceName,
    }),
  );
  nodesOf(deps).changed();
  void tellPeople(deps, { projectName, serviceName }, stop).catch((error: unknown) => {
    deps.logger.warn(
      { err: error, project: projectName },
      "Could not tell anyone that pipelines are stopped",
    );
  });
}

/** Written before it is asked, so that nothing can be under way that this panel knows nothing of. */
export function openRequest(
  deps: AppDeps,
  principal: Extract<Principal, { kind: "token" }>,
  target: ServiceTarget,
  {
    kind,
    serviceId,
    nodeId,
  }: { kind: Exclude<PipelineAct, "build">; serviceId: string; nodeId: string | null },
): string {
  const now = deps.now();
  pruneRequests(deps.db, new Date(now - KEPT_MS));
  const id = nanoid();
  insertRequest(deps.db, {
    id,
    ...target,
    serviceId,
    kind,
    tokenId: principal.tokenId,
    tokenName: principal.tokenName,
    nodeId,
    askedAt: new Date(now),
  });
  askingNow(deps).add(id);
  return id;
}

/** What was begun all the same, though this panel stopped, or lost the node, before it heard so. */
function lostAction(deps: AppDeps, request: PipelineRequestRow): ActionRow | undefined {
  const node = request.nodeId === null ? { name: MAIN_NODE } : findNode(deps.db, request.nodeId);
  if (node === undefined) {
    return undefined;
  }
  const { projectName, serviceName, askedAt, tokenName } = request;
  const { rows } = listActions(
    deps.db,
    {
      limit: 20,
      node: node.name,
      projectName,
      serviceName,
      types: [checkedDeployActionType, checkedRevertActionType],
    },
    // Its clock is not quite this one's.
    new Date(askedAt.getTime() - HEARD_MS),
  );
  return rows.find(
    ({ id, origin, originDetail }) =>
      origin === "api_key" && originDetail === tokenName && findRequestOf(deps.db, id) === undefined,
  );
}

/** What a server knows of a checked deployment, which has the id of its Action. Undefined when it won't say. */
async function statusOf(
  deps: AppDeps,
  { nodeId }: PipelineRequestRow,
  id: string,
): Promise<CheckedDeployStatus | null | undefined> {
  if (nodeId === null) {
    return findCheckedStatus(deps.db, id) ?? null;
  }
  const remote = nodesOf(deps).find(nodeId);
  if (remote === undefined || !remote.connectedNow) {
    return undefined;
  }
  try {
    const { status } = await remote.client.json(linkCheckedOutcome, {
      path: `${OUTCOME_PATH}/${id}`,
      ...OUTCOME_LIMITS,
    });
    const read = checkedDeployStatus.safeParse(status);
    return read.success ? read.data : null;
  } catch (error) {
    deps.logger.warn({ err: error, node: nodeId }, "A node did not say what became of a deployment");
    return undefined;
  }
}

/** The Action a request became, even one that this panel was never told of. Null when there is none so far. */
function actionOf(deps: AppDeps, request: PipelineRequestRow): string | null {
  if (request.actionId !== null) {
    return request.actionId;
  }
  const actionId = lostAction(deps, request)?.id ?? null;
  if (actionId !== null) {
    updateRequest(deps.db, request.id, { actionId });
  }
  return actionId;
}

/** Null for as long as somebody may still tell. */
async function outcomeOf(
  deps: AppDeps,
  request: PipelineRequestRow,
  actionId: string | null,
): Promise<PipelineOutcome | null> {
  const { nodeId } = request;
  if (nodeId !== null && findNode(deps.db, nodeId) === undefined) {
    // Its server left this panel, with the answer.
    return "interrupted";
  }
  const age = deps.now() - request.askedAt.getTime();
  const untold = age > LOST_MS ? "interrupted" : null;
  if (actionId === null) {
    // Its server has told everything it did since, and this isn't in it: it was never begun.
    const hasTold = nodeId === null || nodesOf(deps).find(nodeId)?.hasToldAll === true;
    return hasTold && age > HEARD_MS ? "failed" : untold;
  }
  const action = findAction(deps.db, actionId);
  if (action === undefined) {
    return untold;
  }
  if (!ENDED.has(action.status)) {
    return null;
  }
  if (action.status === "succeeded") {
    return request.kind === "revert" ? "reverted" : "kept";
  }
  if (request.kind === "revert") {
    // One that never began has left everything as it was.
    return action.startedAt === null ? "failed" : action.status === "uncertain" ? "interrupted" : "stuck";
  }
  const status = await statusOf(deps, request, actionId);
  if (status === undefined || status === "running") {
    return untold;
  }
  // One that was refused when its turn came never got as far as being written down.
  return status ?? "failed";
}

/**
 * Asking for a way back is what stopped them, and whoever turned them on again since knew of it: that it went well is
 * nothing to stop them for once more.
 */
function isKnownOf(
  deps: Pick<AppDeps, "db">,
  { kind, projectName, askedAt }: PipelineRequestRow,
  outcome: PipelineOutcome,
): boolean {
  const project = findPipelineProject(deps.db, projectName);
  return (
    kind === "revert" &&
    outcome === "reverted" &&
    project?.isOn === true &&
    project.stop === null &&
    project.changedAt > askedAt
  );
}

async function settle(deps: AppDeps, request: PipelineRequestRow): Promise<void> {
  const actionId = actionOf(deps, request);
  const outcome = await outcomeOf(deps, request, actionId);
  if (outcome === null) {
    return;
  }
  updateRequest(deps.db, request.id, { outcome, endedAt: new Date(deps.now()) });
  const reason = STOPS[outcome];
  if (reason !== undefined && !isKnownOf(deps, request, outcome)) {
    stopPipelines(deps, request, reason, actionId, { evenOff: true });
  }
}

/** Finds out what became of all that was asked for in a project, or anywhere, as far as can be known now. */
export async function settleRequests(deps: AppDeps, projectName?: string): Promise<void> {
  const waiting = askingNow(deps);
  await Promise.all(
    listOpenRequests(deps.db, projectName)
      .filter(({ id }) => !waiting.has(id))
      .map((request) => settle(deps, request)),
  );
}

/** What a request came to: the Action that does it, or nothing at all. */
export async function closeRequest(
  deps: AppDeps,
  id: string,
  target: ServiceTarget,
  kind: PipelineAct,
  came: { actionId: string } | "refused" | "unknown",
): Promise<void> {
  askingNow(deps).delete(id);
  if (came === "refused") {
    deleteRequest(deps.db, id);
    return;
  }
  const actionId = came === "unknown" ? null : came.actionId;
  if (actionId !== null) {
    updateRequest(deps.db, id, { actionId });
  }
  if (kind === "revert") {
    // Whatever comes of it, and even when no answer did: something was wrong enough to go back.
    stopPipelines(deps, target, "asked", actionId, { evenOff: true });
  }
  // It may have ended before its id was known here, and nobody will say so again.
  await settleRequests(deps, target.projectName);
}

/**
 * Hears of the end of what pipelines asked for, wherever it ran, and of every version somebody went to take back in a
 * project they work in, whether it could be or not: what they would do next is what somebody wants undone.
 */
export function followPipelines(deps: AppDeps): () => void {
  const heard = (action: ActionRow): void => {
    const request = findRequestOf(deps.db, action.id);
    if (request !== undefined) {
      if (request.outcome !== null) {
        return;
      }
      settle(deps, request).catch((error: unknown) => {
        deps.logger.warn({ err: error, actionId: action.id }, "Could not tell what became of a deployment");
      });
      return;
    }
    const { projectName, serviceName, startedAt } = action;
    if (
      WAYS_BACK.has(action.type) &&
      startedAt !== null &&
      projectName !== null &&
      serviceName !== null &&
      environmentsIn(deps, projectName).get(serviceName) === "staging"
    ) {
      stopPipelines(deps, { projectName, serviceName }, "asked", action.id);
    }
  };
  const settleAll = () => {
    settleRequests(deps).catch((error: unknown) => {
      deps.logger.warn({ err: error }, "Could not tell what became of the deployments of pipelines");
    });
  };
  const stops = [
    deps.actions.onFinished(heard),
    deps.actions.onEndedElsewhere(heard),
    // Once it is gone, which is when the transaction that removes it ends.
    nodesOf(deps).onRemoved(() => void setImmediate(settleAll)),
  ];
  return () => {
    for (const stop of stops) {
      stop();
    }
  };
}

/** Where a service runs, as this panel files it. Null for its own server. */
export const nodeIdOf = (deps: Pick<AppDeps, "db">, { projectName, serviceName }: ServiceTarget) =>
  findNodeService(deps.db, projectName, serviceName)?.nodeId ?? null;
