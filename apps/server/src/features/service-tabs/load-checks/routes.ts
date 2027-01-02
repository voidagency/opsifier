import { createRoute } from "@hono/zod-openapi";
import {
  actionEntry,
  loadCheck,
  loadCheckPath,
  serviceLoadChecks,
  servicePath,
  startLoadCheckRequest,
} from "@opsifier/contract";
import { toActionEntry } from "../../../core/actions";
import { requirePrincipal } from "../../../core/auth";
import type { Feature } from "../../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../../core/openapi";
import { finishInterrupted, readLoadCheck, readLoadChecks, startLoadCheck } from "./service";

const PATH = "/api/v1/projects/{project}/services/{service}/load-checks";
const tags = ["Service tests"];
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");

const listRoute = createRoute({
  method: "get",
  path: PATH,
  tags,
  description:
    "Whether an app can be measured under load and why not, what it is measured with when nothing else is said, and the measures that are kept, the newest first.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(serviceLoadChecks, "The measures of the service."),
    400: invalid,
    401: denied,
    404: errorResponse("No such service."),
  },
});

const startRoute = createRoute({
  method: "post",
  path: PATH,
  tags,
  description:
    "Has many visitors ask an app for its pages, with one number of copies after another, and says how many pages a second it gives, how long they take and what it uses. Then one copy ends at once, as in a crash, and four visitors say what they see of it. The visitors ask each copy on the project's own network, as the proxy would, and come through the proxy to see one end. Only Docker is told how many copies to run: what is saved of the service stays as it is, and as many run as before once the measure is over, however it ends. Never in production: a service that is declared so is refused, and so is one on a server in production, unless its project has a date to go.",
  request: { params: servicePath, body: jsonBody(startLoadCheckRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action that measures. What it finds has the same id."),
    400: invalid,
    401: denied,
    404: errorResponse("No such service."),
    409: errorResponse(
      "The service can't be measured, or not with more than one copy, or its name was not typed right.",
    ),
  },
});

const getRoute = createRoute({
  method: "get",
  path: `${PATH}/{check}`,
  tags,
  description: "One measure. While it goes on, what it has found so far.",
  request: { params: loadCheckPath },
  responses: {
    200: jsonResponse(loadCheck, "The measure."),
    400: invalid,
    401: denied,
    404: errorResponse("No such service, or no such measure kept."),
  },
});

const targetOf = ({ project, service }: { project: string; service: string }) => ({
  projectName: project,
  serviceName: service,
});

export const feature: Feature = {
  ready: finishInterrupted,

  register(app, deps) {
    app.openapi(listRoute, (c) => c.json(readLoadChecks(deps, targetOf(c.req.valid("param"))), 200));

    app.openapi(startRoute, (c) => {
      const principal = requirePrincipal(c);
      const actorEmail = principal.kind === "session" ? principal.user.email : undefined;
      const action = startLoadCheck(deps, targetOf(c.req.valid("param")), c.req.valid("json"), actorEmail);
      return c.json(toActionEntry(action), 202);
    });

    app.openapi(getRoute, (c) => {
      const params = c.req.valid("param");
      return c.json(readLoadCheck(deps, targetOf(params), params.check), 200);
    });
  },
};
