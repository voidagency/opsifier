import { createRoute } from "@hono/zod-openapi";
import {
  imagesToPull,
  imagesToPullQuery,
  projectPath,
  registryShares,
  savedRegistryShares,
  saveRegistryShareRequest,
  servicePath,
  tagsToPull,
  tagsToPullQuery,
} from "@opsifier/contract";
import { requirePrincipal } from "../../../core/auth";
import type { ApiApp, AppDeps } from "../../../core/context";
import { notFound } from "../../../core/errors";
import { errorResponse, jsonBody, jsonResponse } from "../../../core/openapi";
import { requestAccess } from "../../access/guard";
import { assertPanel, readBody } from "../../nodes/engine";
import type { Operation } from "../copies/operations";
import { OPERATIONS, type OperationName, PROJECTS_PATH } from "./operations";
import { listImagesToPull, listShares, listTagsToPull, saveShare } from "./service";

const tags = ["Registries"];
const BASE = "/api/v1/projects/{project}/services/{service}/registry/projects";
const PULL = "/api/v1/projects/{project}/images-to-pull";
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const missing = errorResponse("No such registry.");
const away = errorResponse("The server it is on can't be reached.");

const sharesRoute = createRoute({
  method: "get",
  path: BASE,
  tags,
  description:
    "The projects of this panel whose services take images from this registry with no password, on every server, and how many of them do. Projects the caller has no part in are counted and not named.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(registryShares, "Who it is open to."),
    401: denied,
    404: missing,
    503: away,
  },
});

const saveShareRoute = createRoute({
  method: "put",
  path: BASE,
  tags,
  description:
    "Opens the images named to one project, or to every project with null, in place of what it could take before. Without an image, it is closed again: its services go on running, and their next deployment is refused.",
  request: { params: servicePath, body: jsonBody(saveRegistryShareRequest) },
  responses: {
    200: jsonResponse(savedRegistryShares, "Who it is open to now."),
    400: invalid,
    401: denied,
    403: errorResponse(
      "Only a maintainer of the registry's project can do this, signed in, and only for projects they work on.",
    ),
    404: errorResponse("No such registry, or no such project."),
    409: errorResponse(
      "This is a copy of another registry, or its server runs another version of the panel.",
    ),
    503: away,
  },
});

const imagesToPullRoute = createRoute({
  method: "get",
  path: PULL,
  tags,
  description:
    "The images this project can take from the registries of its panel with no password, the last sent first. A registry that is not open to it is not mentioned.",
  request: { params: projectPath, query: imagesToPullQuery },
  responses: {
    200: jsonResponse(imagesToPull, "One page of them, and the registries they are in."),
    400: invalid,
    401: denied,
    404: errorResponse("No such project."),
  },
});

const tagsToPullRoute = createRoute({
  method: "get",
  path: `${PULL}/tags`,
  tags,
  description: "The versions of one of these images, the last sent first.",
  request: { params: projectPath, query: tagsToPullQuery },
  responses: {
    200: jsonResponse(tagsToPull, "One page of them."),
    400: invalid,
    401: denied,
    404: errorResponse("No such project, or no such image for it."),
    503: errorResponse("The registry does not answer."),
  },
});

/** On a node: what its panel has it do for the projects its registries are open to. */
function registerEngine(app: ApiApp, deps: AppDeps): void {
  app.post(`${PROJECTS_PATH}/:operation`, async (c) => {
    assertPanel(c);
    const name = c.req.param("operation");
    if (!Object.hasOwn(OPERATIONS, name)) {
      throw notFound();
    }
    const { input, run } = OPERATIONS[name as OperationName] as unknown as Operation<unknown, unknown>;
    return c.json((await run(deps, await readBody(c, input))) as object);
  });
}

export function registerProjects(app: ApiApp, deps: AppDeps): void {
  if (deps.config.link !== null) {
    registerEngine(app, deps);
  }

  app.openapi(sharesRoute, async (c) => {
    const { project, service } = c.req.valid("param");
    const target = { projectName: project, serviceName: service };
    return c.json(await listShares(deps, requestAccess(deps, c), target), 200);
  });

  app.openapi(saveShareRoute, async (c) => {
    const { project, service } = c.req.valid("param");
    const principal = requirePrincipal(c);
    const saved = await saveShare(
      deps,
      requestAccess(deps, c),
      { projectName: project, serviceName: service },
      c.req.valid("json"),
      principal.kind === "session" ? principal.user.email : undefined,
    );
    return c.json(saved, 200);
  });

  app.openapi(imagesToPullRoute, async (c) => {
    const { project } = c.req.valid("param");
    return c.json(await listImagesToPull(deps, requestAccess(deps, c), project, c.req.valid("query")), 200);
  });

  app.openapi(tagsToPullRoute, async (c) =>
    c.json(await listTagsToPull(deps, c.req.valid("param").project, c.req.valid("query")), 200),
  );
}
