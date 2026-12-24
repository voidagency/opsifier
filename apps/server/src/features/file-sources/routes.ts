import { createRoute } from "@hono/zod-openapi";
import {
  actionEntry,
  copyFilesRequest,
  fileSource,
  fileSourceList,
  fileSourcePath,
  saveFileSourceRequest,
  servicePath,
} from "@opsifier/contract";
import type { Context } from "hono";
import { toActionEntry } from "../../core/actions";
import { requirePrincipal } from "../../core/auth";
import type { AppDeps, AppEnv, Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { requestAccess } from "../access/guard";
import type { Requester } from "../data-import/service";
import { createSource, listSources, removeSource, startComparison, startCopy, updateSource } from "./service";

const BASE = "/api/v1/projects/{project}/services/{service}/file-sources";
const ONE = `${BASE}/{source}`;
const tags = ["Files from another server"];
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const notMaintainer = errorResponse("Only an administrator or a maintainer of the project can change this.");
const reachRefused = errorResponse(
  "The service reaches the server, and only an administrator can put files into it.",
);
const missingService = errorResponse("No such service.");
const missing = errorResponse("No such service or source.");
const refused = errorResponse("The service is not in a state that allows this, or the server is full.");
const accepted = jsonResponse(actionEntry, "The Action doing the work.");

const listRoute = createRoute({
  method: "get",
  path: BASE,
  tags,
  description:
    "The folders of other servers this service can take files from, each with the line that lets the panel read it and nothing else.",
  request: { params: servicePath },
  responses: { 200: jsonResponse(fileSourceList, "Oldest first."), 401: denied, 404: missingService },
});

const createSourceRoute = createRoute({
  method: "post",
  path: BASE,
  tags,
  description:
    "Adds one, with an SSH key of its own. Add `authorizedKey` to that account's `~/.ssh/authorized_keys`, whole: it holds the key to reading the one folder.",
  request: { params: servicePath, body: jsonBody(saveFileSourceRequest) },
  responses: {
    201: jsonResponse(fileSource, "The source, with the line to add on the other server."),
    400: invalid,
    401: denied,
    403: notMaintainer,
    404: missingService,
    409: refused,
  },
});

const updateRoute = createRoute({
  method: "put",
  path: ONE,
  tags,
  description:
    "Changes where the files are or where they go. The key stays the same, and the line it goes with changes with the folder.",
  request: { params: fileSourcePath, body: jsonBody(saveFileSourceRequest) },
  responses: {
    200: jsonResponse(fileSource, "The source as it is now."),
    400: invalid,
    401: denied,
    403: notMaintainer,
    404: missing,
    409: refused,
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: ONE,
  tags,
  description: "Forgets it and its key. The files already copied stay.",
  request: { params: fileSourcePath },
  responses: {
    204: { description: "Removed." },
    401: denied,
    403: notMaintainer,
    404: missing,
    409: refused,
  },
});

const compareRoute = createRoute({
  method: "post",
  path: `${ONE}/compare`,
  tags,
  description:
    "Counts what a copy would bring, replace and could delete, and changes nothing. The result is in `lastComparison` once the Action has ended.",
  request: { params: fileSourcePath },
  responses: {
    202: accepted,
    400: invalid,
    401: denied,
    403: reachRefused,
    404: missing,
    409: refused,
  },
});

const copyRoute = createRoute({
  method: "post",
  path: `${ONE}/copy`,
  tags,
  description:
    "Copies into the volume what is new or has changed there. Nothing is deleted unless `deleteExtra` asks for it, and then never more than `deleteLimitPercent` of the files here: past it, the copy stops before it has changed anything.",
  request: { params: fileSourcePath, body: jsonBody(copyFilesRequest) },
  responses: {
    202: accepted,
    400: invalid,
    401: denied,
    403: reachRefused,
    404: missing,
    409: refused,
  },
});

const target = (params: { project: string; service: string }) => ({
  projectName: params.project,
  serviceName: params.service,
});

const requesterOf = (deps: AppDeps, c: Context<AppEnv>): Requester => {
  const principal = requirePrincipal(c);
  return {
    access: requestAccess(deps, c),
    actorEmail: principal.kind === "session" ? principal.user.email : undefined,
  };
};

export const feature: Feature = {
  register(app, deps) {
    app.openapi(listRoute, (c) => c.json(listSources(deps, target(c.req.valid("param"))), 200));

    app.openapi(createSourceRoute, (c) =>
      c.json(
        createSource(
          deps,
          target(c.req.valid("param")),
          c.req.valid("json"),
          requesterOf(deps, c).actorEmail,
        ),
        201,
      ),
    );

    app.openapi(updateRoute, (c) => {
      const params = c.req.valid("param");
      return c.json(
        updateSource(
          deps,
          target(params),
          params.source,
          c.req.valid("json"),
          requesterOf(deps, c).actorEmail,
        ),
        200,
      );
    });

    app.openapi(deleteRoute, (c) => {
      const params = c.req.valid("param");
      removeSource(deps, target(params), params.source, requesterOf(deps, c).actorEmail);
      return c.body(null, 204);
    });

    app.openapi(compareRoute, async (c) => {
      const params = c.req.valid("param");
      return c.json(
        toActionEntry(await startComparison(deps, target(params), params.source, requesterOf(deps, c))),
        202,
      );
    });

    app.openapi(copyRoute, async (c) => {
      const params = c.req.valid("param");
      return c.json(
        toActionEntry(
          await startCopy(deps, target(params), params.source, c.req.valid("json"), requesterOf(deps, c)),
        ),
        202,
      );
    });
  },
};
