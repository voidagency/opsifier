import { createRoute } from "@hono/zod-openapi";
import {
  actionEntry,
  addNodeRequest,
  bringInRequest,
  giveCredentialsRequest,
  MAIN_NODE,
  managedNode,
  managedNodeList,
  nodeCommand,
  nodeJoinCheck,
  nodeJoinPath,
  nodeJoinStepPath,
  nodePath,
  panelServer,
  removedNode,
  removeNodeRequest,
  signedJoinMessage,
  updateNodeRequest,
  updatePanelServerRequest,
} from "@opsifier/contract";
import type { Context } from "hono";
import { toActionEntry } from "../../core/actions";
import { requestMeta, requestScheme } from "../../core/auth";
import type { AppDeps, AppEnv, Feature } from "../../core/context";
import { LINK_PREFIX } from "../../core/link/protocol";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { requestAccess } from "../access/guard";
import { endStreams, registerEngine, stampActivity } from "./engine";
import { answerJoin, checkJoin } from "./join";
import { createTopicRelay } from "./live";
import { nodesOf } from "./manager";
import { updatePanelServer } from "./panel-server";
import {
  addNode,
  bringIn,
  bringToVersion,
  type Caller,
  getNode,
  giveCredentials,
  listNodes,
  reconnectNode,
  removeNode,
  renewCommand,
  updateNode,
} from "./service";
import { createNodeConsoleRoute } from "./sockets";
import { nodeUpdates } from "./updates";

const tags = ["Nodes"];
const BASE = "/api/v1/nodes";
const JOIN = "/api/v1/node-join";
const NODE = `${BASE}/{node}`;
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const forbidden = errorResponse("Only an administrator, signed in, can do this.");
const missing = errorResponse("No such node.");

const listRoute = createRoute({
  method: "get",
  path: BASE,
  tags,
  description:
    "The servers this panel manages beside its own. An administrator sees them all with their details; anyone else, those that hold a service they can see.",
  responses: { 200: jsonResponse(managedNodeList, "The nodes, by name."), 401: denied },
});

const getRoute = createRoute({
  method: "get",
  path: NODE,
  tags,
  request: { params: nodePath },
  responses: { 200: jsonResponse(managedNode, "The node."), 401: denied, 404: missing },
});

const addRoute = createRoute({
  method: "post",
  path: BASE,
  tags,
  description:
    "Takes a name for another server and gives the command to run on it, valid for one hour and once. The command is only shown here.",
  request: { body: jsonBody(addNodeRequest) },
  responses: {
    201: jsonResponse(nodeCommand, "The node, waiting for its command to be run."),
    400: invalid,
    401: denied,
    403: forbidden,
    409: errorResponse("The name is taken, or there are as many nodes as a panel manages."),
  },
});

const updateMainRoute = createRoute({
  method: "patch",
  path: `${BASE}/${MAIN_NODE}`,
  tags,
  description:
    "What people call the panel's own server, where it is, and whether it takes new services. A closed server goes on with what it runs.",
  request: { body: jsonBody(updatePanelServerRequest) },
  responses: {
    200: jsonResponse(panelServer, "The server as it is now."),
    400: invalid,
    401: denied,
    403: forbidden,
  },
});

const updateRoute = createRoute({
  method: "patch",
  path: NODE,
  tags,
  request: { params: nodePath, body: jsonBody(updateNodeRequest) },
  responses: {
    200: jsonResponse(managedNode, "The node as it is now."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
    409: errorResponse("The name is taken."),
  },
});

const commandRoute = createRoute({
  method: "post",
  path: `${NODE}/join`,
  tags,
  description:
    "A new command for a node that has not joined, or whose server has to say again who it is. The one before stops working.",
  request: { params: nodePath },
  responses: {
    200: jsonResponse(nodeCommand, "The command."),
    401: denied,
    403: forbidden,
    404: missing,
    409: errorResponse("The node is connected."),
  },
});

const reconnectRoute = createRoute({
  method: "post",
  path: `${NODE}/reconnect`,
  tags,
  description: "Tries the node again at once, also after something a person had to look at first.",
  request: { params: nodePath },
  responses: {
    200: jsonResponse(managedNode, "The node, being connected."),
    401: denied,
    403: forbidden,
    404: missing,
    409: errorResponse("No server has joined as this node yet."),
  },
});

const versionRoute = createRoute({
  method: "post",
  path: `${NODE}/update`,
  tags,
  description:
    "Has the node run the version of this panel. It does so by itself once the panel was updated, one node after the other: this is for one that could not, or for not waiting.",
  request: { params: nodePath },
  responses: {
    202: jsonResponse(actionEntry, "The Action the node does it in. Nothing it runs is stopped."),
    401: denied,
    403: forbidden,
    404: missing,
    409: errorResponse("It already runs that version or a newer one, or something else is under way there."),
    503: errorResponse("The node can't be reached, or could not start the update."),
  },
});

const bringInRoute = createRoute({
  method: "post",
  path: `${NODE}/projects`,
  tags,
  description:
    "Takes in what the node runs in these projects, which `details.strays` lists, and makes the ones this panel doesn't have. The node is told the variables and the members each project has here.",
  request: { params: nodePath, body: jsonBody(bringInRequest) },
  responses: {
    200: jsonResponse(managedNode, "The node, with what is still left out."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
    409: errorResponse("The node runs nothing left out in one of them, or there is no room for a project."),
    503: errorResponse("The node can't be reached."),
  },
});

const credentialsRoute = createRoute({
  method: "put",
  path: `${NODE}/credentials`,
  tags,
  description:
    "Says what the node holds of this panel's own credentials: its GitHub account and its backup destinations, which `details.credentials` lists. They are copied to its server, and what is left out is taken back.",
  request: { params: nodePath, body: jsonBody(giveCredentialsRequest) },
  responses: {
    200: jsonResponse(managedNode, "The node, with what it holds from now on."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
    409: errorResponse("This panel has no GitHub account to give."),
  },
});

const removeRoute = createRoute({
  method: "delete",
  path: NODE,
  tags,
  description:
    "Lets go of the server. Its services go on running there, out of this panel's sight. This panel's key and the credentials the node was given are taken out of it when it can be reached.",
  request: { params: nodePath, body: jsonBody(removeNodeRequest) },
  responses: {
    200: jsonResponse(removedNode, "What is left to do on the server."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
    409: errorResponse("The confirmation does not match."),
  },
});

const joinCheckRoute = createRoute({
  method: "get",
  path: `${JOIN}/{id}`,
  tags,
  security: [],
  description: "Whether a command that adds a server still works. Asked before anything is installed.",
  request: { params: nodeJoinPath },
  responses: {
    200: jsonResponse(nodeJoinCheck, "It does, for this node."),
    404: errorResponse("No such command."),
    409: errorResponse("It was already used."),
    410: errorResponse("It has expired."),
  },
});

const joinStepRoute = createRoute({
  method: "post",
  path: `${JOIN}/{id}/{step}`,
  tags,
  security: [],
  description:
    "One step of the exchange between a server and the panel it joins. Both messages are signed with the one-time code of the command, which is never sent.",
  request: { params: nodeJoinStepPath, body: jsonBody(signedJoinMessage) },
  responses: {
    200: jsonResponse(signedJoinMessage, "The answer, signed the same way."),
    400: invalid,
    401: errorResponse("It was not signed with the command's code."),
    404: errorResponse("No such command."),
    409: errorResponse("It was already used, or another server is using it."),
    410: errorResponse("It has expired."),
  },
});

const originOf = (c: Context<AppEnv>, deps: AppDeps): string =>
  `${requestScheme(c, deps.config)}://${c.req.header("host") ?? new URL(c.req.url).host}`;

const callerOf = (c: Context<AppEnv>, deps: AppDeps): Caller => ({
  access: requestAccess(deps, c),
  origin: originOf(c, deps),
});

export const feature: Feature = {
  // Both check a credential of their own: the socket a request came through, or its signature.
  isPublicPath: (path) => path.startsWith(`${LINK_PREFIX}/`) || path.startsWith(`${JOIN}/`),

  // Holds the variables of every project a node has a part in, which can be more than a request usually may.
  readsOwnBody: (path) => path === `${LINK_PREFIX}/state`,

  ready(deps) {
    if (deps.config.link === null && deps.config.demo === null) {
      nodeUpdates(deps).boot();
      nodesOf(deps).boot();
    }
  },

  async shutdown(deps) {
    endStreams(deps);
    nodeUpdates(deps).shutdown();
    await nodesOf(deps).shutdown();
  },

  register(app, deps) {
    if (deps.config.link !== null) {
      // A node manages nothing but itself: it answers the panel it belongs to instead.
      app.use("/api/v1/*", stampActivity(deps));
      registerEngine(app, deps, deps.config.link);
      return;
    }
    if (deps.config.demo === null) {
      deps.realtime.setRelay(createTopicRelay(deps));
      deps.realtime.route(createNodeConsoleRoute(deps));
    }

    app.openapi(listRoute, (c) => c.json(listNodes(deps, requestAccess(deps, c)), 200));
    app.openapi(getRoute, (c) =>
      c.json(getNode(deps, c.req.valid("param").node, requestAccess(deps, c)), 200),
    );
    app.openapi(addRoute, async (c) =>
      c.json(await addNode(deps, c.req.valid("json"), callerOf(c, deps)), 201),
    );
    // Before the route with a name in its place, which refuses this one.
    app.openapi(updateMainRoute, (c) =>
      c.json(updatePanelServer(deps, c.req.valid("json"), requestAccess(deps, c)), 200),
    );
    app.openapi(updateRoute, async (c) =>
      c.json(await updateNode(deps, c.req.valid("param").node, c.req.valid("json"), callerOf(c, deps)), 200),
    );
    app.openapi(commandRoute, async (c) =>
      c.json(await renewCommand(deps, c.req.valid("param").node, callerOf(c, deps)), 200),
    );
    app.openapi(reconnectRoute, (c) =>
      c.json(reconnectNode(deps, c.req.valid("param").node, callerOf(c, deps)), 200),
    );
    app.openapi(versionRoute, async (c) =>
      c.json(toActionEntry(await bringToVersion(deps, c.req.valid("param").node, callerOf(c, deps))), 202),
    );
    app.openapi(bringInRoute, async (c) =>
      c.json(await bringIn(deps, c.req.valid("param").node, c.req.valid("json"), callerOf(c, deps)), 200),
    );
    app.openapi(credentialsRoute, (c) =>
      c.json(giveCredentials(deps, c.req.valid("param").node, c.req.valid("json"), callerOf(c, deps)), 200),
    );
    app.openapi(removeRoute, async (c) =>
      c.json(
        await removeNode(deps, c.req.valid("param").node, c.req.valid("json").confirm, callerOf(c, deps)),
        200,
      ),
    );

    app.openapi(joinCheckRoute, (c) => c.json(checkJoin(deps, c.req.valid("param").id), 200));
    app.openapi(joinStepRoute, async (c) => {
      const { id, step } = c.req.valid("param");
      const { ip } = requestMeta(c, deps.config);
      return c.json(await answerJoin(deps, id, step, c.req.valid("json"), ip), 200);
    });
  },
};
