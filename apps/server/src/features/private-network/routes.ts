import { createRoute } from "@hono/zod-openapi";
import {
  privateNetworkState,
  privateServerPath,
  privateServerRequest,
  projectNetworkRequest,
  projectNetworkState,
  projectPath,
} from "@opsifier/contract";
import type { AppDeps, Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { requestAccess } from "../access/guard";
import { nodesOf } from "../nodes/manager";
import { privateNetworkOf } from "./network";
import { privateNetwork, projectNetwork, setProjectNetwork, setServerPort } from "./service";

const BASE = "/api/v1/private-network";
const PROJECT = "/api/v1/projects/{project}/private-network";
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const forbidden = errorResponse("Only an administrator can do this.");
const missing = errorResponse("No such project.");

const networkRoute = createRoute({
  method: "get",
  path: BASE,
  tags: ["Nodes"],
  description:
    "The private network between the servers of this panel: where each stands, the UDP port it is met on, and which of them meet.",
  responses: {
    200: jsonResponse(privateNetworkState, "Every server, and each pair that shares a project."),
    401: denied,
    403: forbidden,
  },
});

const portRoute = createRoute({
  method: "put",
  path: `${BASE}/servers/{server}`,
  tags: ["Nodes"],
  description:
    "Changes the UDP port the other servers look for one on. `main` is the panel's own server. Services stop reaching each other between it and the others until the new port is open.",
  request: { params: privateServerPath, body: jsonBody(privateServerRequest) },
  responses: {
    200: jsonResponse(privateNetworkState, "The network with the new port."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: errorResponse("No such server."),
  },
});

const projectRoute = createRoute({
  method: "get",
  path: PROJECT,
  tags: ["Projects"],
  description:
    "The name and the port each service of a project answers on inside the project, the server it runs on, and the servers its other services reach it from.",
  request: { params: projectPath },
  responses: {
    200: jsonResponse(projectNetworkState, "The private addresses of the project's services."),
    400: invalid,
    401: denied,
    403: errorResponse("Only an operator of the project can see this."),
    404: missing,
  },
});

const switchRoute = createRoute({
  method: "put",
  path: PROJECT,
  tags: ["Projects"],
  description:
    "Lets the services of a project that is on several servers call each other as if they were on one, under the same names, through an encrypted tunnel between those servers. Or stops that.",
  request: { params: projectPath, body: jsonBody(projectNetworkRequest) },
  responses: {
    200: jsonResponse(projectNetworkState, "The project's network as it is now set."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
    409: errorResponse("The project is moving to another server."),
  },
});

const unsubscribe = new WeakMap<AppDeps, () => void>();

/** Services that call each other from one server to another: see `docs/NODES.md`. */
export const feature: Feature = {
  ready(deps) {
    if (deps.config.demo !== null) {
      return;
    }
    const network = privateNetworkOf(deps);
    if (deps.config.link === null) {
      unsubscribe.set(
        deps,
        nodesOf(deps).onChanged(() => network.refresh()),
      );
    }
    network.boot();
  },

  async shutdown(deps) {
    unsubscribe.get(deps)?.();
    await privateNetworkOf(deps).shutdown();
  },

  register(app, deps) {
    if (deps.config.link !== null) {
      return;
    }
    app.openapi(networkRoute, async (c) => c.json(await privateNetwork(deps, requestAccess(deps, c)), 200));
    app.openapi(portRoute, async (c) =>
      c.json(
        await setServerPort(deps, c.req.valid("param").server, c.req.valid("json"), requestAccess(deps, c)),
        200,
      ),
    );
    app.openapi(projectRoute, async (c) =>
      c.json(await projectNetwork(deps, c.req.valid("param").project, requestAccess(deps, c)), 200),
    );
    app.openapi(switchRoute, async (c) =>
      c.json(
        await setProjectNetwork(
          deps,
          c.req.valid("param").project,
          c.req.valid("json"),
          requestAccess(deps, c),
        ),
        200,
      ),
    );
  },
};
