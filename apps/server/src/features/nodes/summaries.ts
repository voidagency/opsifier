import type { ServiceSummary } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { type ActionIndex, indexActiveActions } from "../services/status";
import { listNodeServices } from "./directory";
import { nodesOf } from "./manager";
import { findNode } from "./repo";

/**
 * The services of a project that run on nodes, as this panel last knew them. What is under way there is
 * read from this panel's own copy of their activity, which is never behind what it shows elsewhere. A
 * node out of reach keeps its services in the list, with since when nothing was heard of them.
 */
export function remoteSummaries(deps: AppDeps, project: string): ServiceSummary[] {
  const nodes = nodesOf(deps);
  const active = new Map<string, ActionIndex>();
  const underWayOn = (node: string): ActionIndex => {
    const index = active.get(node) ?? indexActiveActions(deps, node);
    active.set(node, index);
    return index;
  };
  return listNodeServices(deps.db, { project }).map(({ nodeId, nodeName, summary }) => {
    if (nodes.find(nodeId)?.connectedNow === true) {
      const action = underWayOn(nodeName).get(`${summary.projectName}/${summary.name}`);
      return {
        ...summary,
        activeAction: action === undefined ? null : { id: action.id, type: action.type },
        node: nodeName,
        staleSince: null,
      };
    }
    const row = findNode(deps.db, nodeId);
    const since = row?.lastSeenAt ?? row?.createdAt ?? new Date(deps.now());
    return { ...summary, activeAction: null, node: nodeName, staleSince: since.toISOString() };
  });
}
