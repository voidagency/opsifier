import { createRoute } from "@hono/zod-openapi";
import {
  directNamePath,
  directServerPath,
  directVisitorsState,
  setDirectNameRequest,
  setDirectVisitorsRequest,
} from "@opsifier/contract";
import { requireSessionPrincipal } from "../../core/auth";
import type { Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { directVisitorsOf } from "./visitors";

const BASE = "/api/v1/direct-visitors";
const tags = ["Nodes"];
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const refused = errorResponse("Only an administrator who signed in can do this.");
const stands = jsonResponse(directVisitorsState, "Every node, with the way the visitors of its sites take.");
const inTheWay = errorResponse(
  "The sites would open without the password they ask for now, or this name can't be sent there from here.",
);

const stateRoute = createRoute({
  method: "get",
  path: BASE,
  tags,
  summary: "See which way visitors take to the sites of each node",
  description:
    "Straight to the node, or through the panel's server, which passes them on. With what stands in the way of the first for a server or a name.",
  responses: { 200: stands, 401: denied, 403: refused },
});

const serverRoute = createRoute({
  method: "put",
  path: `${BASE}/{node}`,
  tags,
  summary: "Send the visitors of a node straight to it, or through the panel's server",
  description:
    "For all of its sites, those to come included. The panel points their names itself, when a DNS account it holds has them, and only once the node shows the certificate of each. Actions do the work: the answer says which one is under way.",
  request: { params: directServerPath, body: jsonBody(setDirectVisitorsRequest) },
  responses: {
    200: stands,
    400: invalid,
    401: denied,
    403: refused,
    404: errorResponse("No such node."),
    409: inTheWay,
  },
});

const nameRoute = createRoute({
  method: "put",
  path: `${BASE}/{node}/names/{name}`,
  tags,
  summary: "Send the visitors of one site straight to its node, or through the panel's server",
  description: "Whatever its node does for the others.",
  request: { params: directNamePath, body: jsonBody(setDirectNameRequest) },
  responses: {
    200: stands,
    400: invalid,
    401: denied,
    403: refused,
    404: errorResponse("No such node, or nothing on it answers on this name."),
    409: inTheWay,
  },
});

/** Visitors who go straight to the server of a site instead of through the panel's: see `docs/NODES.md`. */
export const feature: Feature = {
  ready(deps) {
    if (deps.config.link === null) {
      directVisitorsOf(deps).boot();
    }
  },

  async shutdown(deps) {
    await directVisitorsOf(deps).shutdown();
  },

  register(app, deps) {
    app.openapi(stateRoute, async (c) => c.json(await directVisitorsOf(deps).state(), 200));

    app.openapi(serverRoute, async (c) => {
      const { email } = requireSessionPrincipal(c).user;
      const { node } = c.req.valid("param");
      return c.json(await directVisitorsOf(deps).setServer(node, c.req.valid("json"), email), 200);
    });

    app.openapi(nameRoute, async (c) => {
      const { email } = requireSessionPrincipal(c).user;
      const { node, name } = c.req.valid("param");
      return c.json(await directVisitorsOf(deps).setName(node, name, c.req.valid("json"), email), 200);
    });
  },
};
