import { createRoute } from "@hono/zod-openapi";
import {
  createSandboxRequest,
  sandbox,
  sandboxList,
  sandboxModel,
  sandboxModelPath,
  sandboxPath,
  sandboxRules,
  saveSandboxModelRequest,
  saveSandboxRulesRequest,
} from "@opsifier/contract";
import { requirePrincipal } from "../../core/auth";
import type { AppDeps, Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { requestAccess } from "../access/guard";
import {
  createSandbox,
  endSandbox,
  followSandboxes,
  readAll,
  readSandbox,
  removeModel,
  saveModel,
  saveRules,
} from "./service";

const tags = ["Sandboxes"];
const PATH = "/api/v1/sandboxes";
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const refused = errorResponse("Only an administrator can do this, or a key that was made for sandboxes.");
const personOnly = errorResponse("Only an administrator can do this, signed in: no key can.");
const missing = errorResponse("No such sandbox, or it is not one of this key's.");
const noModel = errorResponse("No such model, or this key may not have it copied.");

const listRoute = createRoute({
  method: "get",
  path: PATH,
  tags,
  summary: "The sandboxes, what may be copied into one, and the rules they follow",
  description:
    "A sandbox is a copy of a project, data included, made for a program to try something in. Its network is closed: nothing in it reaches the Internet, the server or another project. It goes by itself, with its services, its volumes and its addresses. A key that was made for sandboxes is told of the models it may have copied and of the sandboxes it asked for, and of no other.",
  responses: {
    200: jsonResponse(sandboxList, "All of it, as it is now."),
    401: denied,
    403: refused,
  },
});

const settingsRoute = createRoute({
  method: "put",
  path: `${PATH}/settings`,
  tags,
  summary: "Turn sandboxes on or off, and say how many there may be and for how long",
  description:
    "What is sent changes, and the rest stays. Off, which is how they start, no sandbox is made. Those there are go at their time.",
  request: { body: jsonBody(saveSandboxRulesRequest) },
  responses: {
    200: jsonResponse(sandboxRules, "The rules as they are now."),
    400: invalid,
    401: denied,
    403: personOnly,
  },
});

const saveModelRoute = createRoute({
  method: "put",
  path: `${PATH}/models/{project}`,
  tags,
  summary: "Let programs have a project copied into sandboxes",
  description:
    "Whatever the project holds is in each of its copies, where a program can read it: choose one that holds nothing it should not see. Its services have to run on one server. A project with a service in production, a Compose stack, an image registry, access to the server, or work done in a database out of the project is refused. Each service of a copy is held to `memoryMb` and `cpus`, unless it has a limit of its own. What is not sent stays as it was.",
  request: { params: sandboxModelPath, body: jsonBody(saveSandboxModelRequest) },
  responses: {
    200: jsonResponse(sandboxModel, "The model as it is now."),
    400: invalid,
    401: denied,
    403: personOnly,
    404: errorResponse("No such project."),
    409: errorResponse("No sandbox can be made of this project, and the message says why."),
    503: errorResponse("The server that runs it can't be reached."),
  },
});

const removeModelRoute = createRoute({
  method: "delete",
  path: `${PATH}/models/{project}`,
  tags,
  summary: "Have no other sandbox made of a project",
  description: "The project stays as it is, and the sandboxes there are of it go at their time.",
  request: { params: sandboxModelPath },
  responses: { 204: { description: "It is no model any more." }, 401: denied, 403: personOnly, 404: noModel },
});

const createRouteOf = createRoute({
  method: "post",
  path: PATH,
  tags,
  summary: "Make a sandbox",
  description:
    "Copies a model into a project of its own, on the server that runs the model, and answers as soon as nothing stands in the way: `state` says how far it has got. They are made one after the other. `hours` counts from now, and is what the panel says by default when it is left out. With `requestKey`, asking again for the same thing makes nothing more, whatever became of the first one.",
  request: { body: jsonBody(createSandboxRequest) },
  responses: {
    202: jsonResponse(sandbox, "The sandbox, which is being made."),
    400: invalid,
    401: denied,
    403: refused,
    404: noModel,
    409: errorResponse(
      "Sandboxes are off, there are as many as this panel allows, its server is under pressure, or the model can't be copied as it is.",
    ),
    503: errorResponse("The server that runs the model can't be reached."),
  },
});

const readRoute = createRoute({
  method: "get",
  path: `${PATH}/{sandbox}`,
  tags,
  summary: "How a sandbox is",
  request: { params: sandboxPath },
  responses: {
    200: jsonResponse(sandbox, "The sandbox, with its services once they are made."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
  },
});

const endRoute = createRoute({
  method: "delete",
  path: `${PATH}/{sandbox}`,
  tags,
  summary: "Remove a sandbox now",
  description:
    "Its services, their volumes and the project go, one after the other. Nothing of it can be brought back. Asked again, it only says how far that has got.",
  request: { params: sandboxPath },
  responses: {
    202: jsonResponse(sandbox, "The sandbox, which is on its way out."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
  },
});

const following = new WeakMap<AppDeps, () => Promise<void>>();

export const feature: Feature = {
  ready(deps) {
    if (deps.config.link === null && deps.config.demo === null) {
      following.set(deps, followSandboxes(deps));
    }
  },

  async shutdown(deps) {
    const stop = following.get(deps);
    following.delete(deps);
    await stop?.();
  },

  register(app, deps) {
    app.openapi(listRoute, async (c) => c.json(await readAll(deps, requestAccess(deps, c)), 200));
    app.openapi(settingsRoute, (c) =>
      c.json(saveRules(deps, c.req.valid("json"), requirePrincipal(c).user.email), 200),
    );
    app.openapi(saveModelRoute, async (c) =>
      c.json(
        await saveModel(
          deps,
          c.req.valid("param").project,
          c.req.valid("json"),
          requirePrincipal(c).user.email,
        ),
        200,
      ),
    );
    app.openapi(removeModelRoute, (c) => {
      removeModel(deps, c.req.valid("param").project, requirePrincipal(c).user.email);
      return c.body(null, 204);
    });
    app.openapi(createRouteOf, async (c) =>
      c.json(await createSandbox(deps, c.req.valid("json"), requestAccess(deps, c), c.req.raw.signal), 202),
    );
    app.openapi(readRoute, async (c) =>
      c.json(await readSandbox(deps, c.req.valid("param").sandbox, requestAccess(deps, c)), 200),
    );
    app.openapi(endRoute, async (c) =>
      c.json(await endSandbox(deps, c.req.valid("param").sandbox, requestAccess(deps, c)), 202),
    );
  },
};
