import {
  type AddNodeRequest,
  actionEntry,
  type GiveCredentialsRequest,
  MAIN_NODE,
  managedNode,
  managedNodeList,
  nodeCommand,
  panelServer,
  removedNode,
  type UpdateNodeRequest,
  type UpdatePanelServerRequest,
} from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";

export const nodesKey = ["nodes"] as const;

/**
 * The servers the panel manages beside its own. Every row that names one reads this, so only the top
 * bar and the page of the nodes ask again on a timer.
 */
export const nodesQuery = queryOptions({
  queryKey: nodesKey,
  queryFn: ({ signal }) => api.get("/nodes", { schema: managedNodeList, signal }),
  staleTime: 10_000,
});

export const nodesApi = {
  add: (body: AddNodeRequest) => api.post("/nodes", { body, schema: nodeCommand }),
  /** A new command for a node, in place of the one it had. */
  command: (name: string) => api.post(`/nodes/${name}/join`, { schema: nodeCommand }),
  update: (name: string, body: UpdateNodeRequest) =>
    api.patch(`/nodes/${name}`, { body, schema: managedNode }),
  /** The panel's own server: what people call it, where it is, and whether it takes new services. */
  updateMain: (body: UpdatePanelServerRequest) =>
    api.patch(`/nodes/${MAIN_NODE}`, { body, schema: panelServer }),
  reconnect: (name: string) => api.post(`/nodes/${name}/reconnect`, { schema: managedNode }),
  /** Has it run the version of the panel, without waiting for its turn. */
  followPanel: (name: string) => api.post(`/nodes/${name}/update`, { schema: actionEntry }),
  /** Takes in what it runs in these projects, and makes the ones the panel doesn't have. */
  bringIn: (name: string, projects: string[]) =>
    api.post(`/nodes/${name}/projects`, { body: { projects }, schema: managedNode }),
  /** What it holds of this panel's GitHub account and backup destinations from now on, and nothing else. */
  giveAccess: (name: string, body: GiveCredentialsRequest) =>
    api.put(`/nodes/${name}/credentials`, { body, schema: managedNode }),
  remove: (name: string, confirm: string) =>
    api.delete(`/nodes/${name}`, { body: { confirm }, schema: removedNode }),
};
