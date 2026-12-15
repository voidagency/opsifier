import { createRoute } from "@hono/zod-openapi";
import { actionEntry, boxDependencies, servicePath, updateBoxDependenciesRequest } from "@opsifier/contract";
import { toActionEntry } from "../../../core/actions";
import { requirePrincipal } from "../../../core/auth";
import type { Feature } from "../../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../../core/openapi";
import { requestAccess } from "../../access/guard";
import { enqueueCheck, enqueueUpdate, readDependencies } from "./service";

const PATH = "/api/v1/projects/{project}/services/{service}/box/dependencies";
const tags = ["Box"];
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const missing = errorResponse("No such box.");
const refused = errorResponse("The box runs with access to the server, which takes an administrator.");

const getRoute = createRoute({
  method: "get",
  path: PATH,
  tags,
  request: { params: servicePath },
  responses: {
    200: jsonResponse(
      boxDependencies,
      "What the last check found in each project of the workspace, and what the last update did.",
    ),
    400: invalid,
    401: denied,
    404: missing,
  },
});

const checkRoute = createRoute({
  method: "post",
  path: `${PATH}/check`,
  tags,
  description:
    "Asks the package manager of each project in the workspace, in the running box, for newer versions and known vulnerabilities. Changes nothing.",
  request: { params: servicePath },
  responses: {
    202: jsonResponse(actionEntry, "The Action checking the box's dependencies."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: errorResponse("The box is not running."),
  },
});

const updateRoute = createRoute({
  method: "post",
  path: `${PATH}/update`,
  tags,
  description:
    "Updates the chosen packages one by one, to the versions the last check reported. One that can't be updated leaves the project as it was, and does not stop the others. Ends with a new check.",
  request: { params: servicePath, body: jsonBody(updateBoxDependenciesRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action updating the packages."),
    400: errorResponse("The request failed validation, or asks for an update the last check did not find."),
    401: denied,
    403: refused,
    404: missing,
    409: errorResponse("The box is not running, or this project was never checked."),
  },
});

/** API tokens are not people, so an Action started by one has no actor to show. */
const actorEmailOf = (principal: ReturnType<typeof requirePrincipal>) =>
  principal.kind === "session" ? principal.user.email : undefined;

export const feature: Feature = {
  register(app, deps) {
    app.openapi(getRoute, async (c) => {
      const { project, service } = c.req.valid("param");
      return c.json(await readDependencies(deps, { projectName: project, serviceName: service }), 200);
    });

    app.openapi(checkRoute, async (c) => {
      const { project, service } = c.req.valid("param");
      const action = await enqueueCheck(
        deps,
        { projectName: project, serviceName: service },
        requestAccess(deps, c),
        actorEmailOf(requirePrincipal(c)),
      );
      return c.json(toActionEntry(action), 202);
    });

    app.openapi(updateRoute, async (c) => {
      const { project, service } = c.req.valid("param");
      const action = await enqueueUpdate(
        deps,
        { projectName: project, serviceName: service },
        c.req.valid("json"),
        requestAccess(deps, c),
        actorEmailOf(requirePrincipal(c)),
      );
      return c.json(toActionEntry(action), 202);
    });
  },
};
