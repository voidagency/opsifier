import type { AppDeps } from "../../core/context";
import { type ExpiryRemoval, type ExpiryStep, expiryStep, LINK_PREFIX } from "../../core/link/protocol";
import { isOnNode, wasBrought } from "./directory";
import { hasJoined, nodesOf } from "./manager";
import { listNodeRows, type NodeRow } from "./repo";

const STEP_TIMEOUT_MS = 10_000;

/**
 * Has each node this project was brought to go one step further with removing what it holds of it. No other
 * has a say in when it goes. The date itself is never given to a node: one cut off from its panel would go
 * by a date that has changed since. So one that can't be asked keeps what it holds, and the project waits
 * for it.
 */
export function removeFromNodes(deps: AppDeps, removal: ExpiryRemoval): Promise<ExpiryStep[]> {
  const { project, deleteVolumes } = removal;
  const hasServices = (node: NodeRow) => isOnNode(deps.db, project, node.id);
  const ask = async (node: NodeRow): Promise<ExpiryStep> => {
    const remote = nodesOf(deps).find(node.id);
    if (remote?.connectedNow !== true) {
      // With no service left there, it can still have kept the volumes of one.
      return hasServices(node) || deleteVolumes
        ? { problems: [`${node.name} can't be reached.`], empty: false }
        : { problems: [], empty: true };
    }
    try {
      const { problems, empty } = await remote.client.json(expiryStep, {
        method: "POST",
        path: `${LINK_PREFIX}/expire`,
        body: removal,
        timeoutMs: STEP_TIMEOUT_MS,
      });
      if (empty && hasServices(node)) {
        // The last one has just gone, and this panel still lists it.
        await remote.refresh();
      }
      return {
        problems: problems.map((problem) => `${node.name}, ${problem}`),
        empty: empty && !hasServices(node),
      };
    } catch (error) {
      deps.logger.warn({ err: error, node: node.id }, "A node could not go on with an expired project");
      return { problems: [`${node.name} did not answer.`], empty: false };
    }
  };
  return Promise.all(
    listNodeRows(deps.db)
      .filter((node) => hasJoined(node) && wasBrought(deps.db, project, node.id))
      .map(ask),
  );
}
