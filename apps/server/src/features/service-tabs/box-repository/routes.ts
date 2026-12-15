import { createRoute } from "@hono/zod-openapi";
import {
  actionEntry,
  boxRepository,
  boxRepositoryAccess,
  boxRepositoryStatus,
  cloneBoxRepositoryRequest,
  commitBoxRepositoryRequest,
  pushBoxRepositoryRequest,
  repositoryDiff,
  repositoryDiffQuery,
  saveBoxRepositoryRequest,
  saveBoxRepositoryTokenRequest,
  servicePath,
  switchBoxBranchRequest,
} from "@opsifier/contract";
import type { Context } from "hono";
import type { z } from "zod";
import { toActionEntry } from "../../../core/actions";
import { requirePrincipal } from "../../../core/auth";
import type { AppDeps, AppEnv, Feature } from "../../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../../core/openapi";
import { requestAccess } from "../../access/guard";
import {
  enqueueClone,
  enqueueCommit,
  enqueuePull,
  enqueuePush,
  enqueueSwitch,
  readDiff,
  readStatus,
  testAccess,
} from "./service";
import { deleteKey, deleteLink, deleteToken, makeKey, readRepository, saveLink, saveToken } from "./settings";

const PATH = "/api/v1/projects/{project}/services/{service}/box/repository";
const tags = ["Box"];
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const refused = errorResponse(
  "This takes a higher role in the project or, in a box with access to the server, an administrator.",
);
const missing = errorResponse("No such box.");
const params = servicePath;
const settings = jsonResponse(boxRepository, "The repository the box is linked to, without its credentials.");
const refusals = { 400: invalid, 401: denied, 403: refused, 404: missing };
const notRunning = errorResponse("The box is not running.");
const notReady = errorResponse("The box is not running, or is linked to no repository it can reach.");
const unlinked = errorResponse("The box is linked to no repository.");
const queued = (what: string) => jsonResponse(actionEntry, what);

const getRoute = createRoute({
  method: "get",
  path: PATH,
  tags,
  request: { params },
  responses: { 200: settings, ...refusals },
});

const saveRoute = createRoute({
  method: "put",
  path: PATH,
  tags,
  description:
    "Links the box to a repository. Its SSH key and its access token are kept when the address is another way to write the same repository, and deleted otherwise.",
  request: { params, body: jsonBody(saveBoxRepositoryRequest) },
  responses: { 200: settings, ...refusals },
});

const deleteRoute = createRoute({
  method: "delete",
  path: PATH,
  tags,
  description: "Unlinks the box, and deletes its credentials. The files in the workspace stay as they are.",
  request: { params },
  responses: { 200: settings, ...refusals, 409: unlinked },
});

const makeKeyRoute = createRoute({
  method: "post",
  path: `${PATH}/ssh-key`,
  tags,
  description:
    "Makes an SSH key for this box alone, in place of the one it had. Its public half goes on the repository, as a deploy key with write access. The private half is never shown.",
  request: { params },
  responses: { 200: settings, ...refusals, 409: unlinked },
});

const deleteKeyRoute = createRoute({
  method: "delete",
  path: `${PATH}/ssh-key`,
  tags,
  request: { params },
  responses: { 200: settings, ...refusals, 409: unlinked },
});

const saveTokenRoute = createRoute({
  method: "put",
  path: `${PATH}/token`,
  tags,
  description:
    "Saves an access token for an HTTPS address, with the user name its host expects. It is never shown again.",
  request: { params, body: jsonBody(saveBoxRepositoryTokenRequest) },
  responses: { 200: settings, ...refusals, 409: unlinked },
});

const deleteTokenRoute = createRoute({
  method: "delete",
  path: `${PATH}/token`,
  tags,
  request: { params },
  responses: { 200: settings, ...refusals, 409: unlinked },
});

const testRoute = createRoute({
  method: "post",
  path: `${PATH}/test`,
  tags,
  description:
    "Reaches the repository with the box's credential, and finds out whether it can be written to, without writing to it.",
  request: { params },
  responses: {
    200: jsonResponse(boxRepositoryAccess, "What the repository answered."),
    ...refusals,
    409: errorResponse("The box is linked to no repository, or has no key for it."),
  },
});

const statusRoute = createRoute({
  method: "get",
  path: `${PATH}/status`,
  tags,
  description: "What Git says of the folder in the running box: its branch, its changes and its commits.",
  request: { params },
  responses: {
    200: jsonResponse(boxRepositoryStatus, "The box's copy of the repository, or why there is none."),
    ...refusals,
    409: notRunning,
  },
});

const diffRoute = createRoute({
  method: "get",
  path: `${PATH}/diff`,
  tags,
  request: { params, query: repositoryDiffQuery },
  responses: {
    200: jsonResponse(repositoryDiff, "What changed in one file since the last commit."),
    400: invalid,
    401: denied,
    403: refused,
    404: errorResponse("No such box, or no changes in this file."),
    409: notRunning,
  },
});

const cloneRoute = createRoute({
  method: "post",
  path: `${PATH}/clone`,
  tags,
  description:
    "Puts the repository in the box's folder. Files already there that the repository has too stop it, unless they are to be replaced.",
  request: { params, body: jsonBody(cloneBoxRepositoryRequest) },
  responses: { 202: queued("The Action cloning the repository."), ...refusals, 409: notReady },
});

const pullRoute = createRoute({
  method: "post",
  path: `${PATH}/pull`,
  tags,
  description:
    "Brings the repository's branches up to date in the box, then moves the branch that is checked out when all it has to do is follow. Never merges.",
  request: { params },
  responses: { 202: queued("The Action pulling from the repository."), ...refusals, 409: notReady },
});

const switchRoute = createRoute({
  method: "post",
  path: `${PATH}/branch`,
  tags,
  description: "Checks another branch out in the box, or makes one from the commit it is on.",
  request: { params, body: jsonBody(switchBoxBranchRequest) },
  responses: { 202: queued("The Action changing the branch."), ...refusals, 409: notRunning },
});

const commitRoute = createRoute({
  method: "post",
  path: `${PATH}/commit`,
  tags,
  description:
    "Commits the chosen files in the box, as they are when it runs, if its branch is still where it was. The repository's hooks are not run.",
  request: { params, body: jsonBody(commitBoxRepositoryRequest) },
  responses: { 202: queued("The Action making the commit."), ...refusals, 409: notRunning },
});

const pushRoute = createRoute({
  method: "post",
  path: `${PATH}/push`,
  tags,
  description:
    "Sends the commits of the branch that is checked out to a branch of the repository, which is made if it isn't there. Never by force. The panel sends them, with a credential the box never sees.",
  request: { params, body: jsonBody(pushBoxRepositoryRequest) },
  responses: { 202: queued("The Action pushing the commits."), ...refusals, 409: notReady },
});

/** Who asks, and for which box. */
function askedBy(deps: AppDeps, c: Context<AppEnv>, { project, service }: z.output<typeof servicePath>) {
  const principal = requirePrincipal(c);
  return {
    deps,
    target: { projectName: project, serviceName: service },
    access: requestAccess(deps, c),
    // API tokens are not people, so an Action started by one has no actor to show.
    actorEmail: principal.kind === "session" ? principal.user.email : undefined,
  };
}

export const feature: Feature = {
  register(app, deps) {
    app.openapi(getRoute, async (c) => {
      const { project, service } = c.req.valid("param");
      return c.json(await readRepository(deps, { projectName: project, serviceName: service }), 200);
    });
    app.openapi(saveRoute, async (c) =>
      c.json(await saveLink(askedBy(deps, c, c.req.valid("param")), c.req.valid("json")), 200),
    );
    app.openapi(deleteRoute, async (c) =>
      c.json(await deleteLink(askedBy(deps, c, c.req.valid("param"))), 200),
    );
    app.openapi(makeKeyRoute, async (c) =>
      c.json(await makeKey(askedBy(deps, c, c.req.valid("param"))), 200),
    );
    app.openapi(deleteKeyRoute, async (c) =>
      c.json(await deleteKey(askedBy(deps, c, c.req.valid("param"))), 200),
    );
    app.openapi(saveTokenRoute, async (c) =>
      c.json(await saveToken(askedBy(deps, c, c.req.valid("param")), c.req.valid("json")), 200),
    );
    app.openapi(deleteTokenRoute, async (c) =>
      c.json(await deleteToken(askedBy(deps, c, c.req.valid("param"))), 200),
    );
    app.openapi(testRoute, async (c) => {
      const { target } = askedBy(deps, c, c.req.valid("param"));
      return c.json(await testAccess(deps, target), 200);
    });
    app.openapi(statusRoute, async (c) => {
      const { target, access } = askedBy(deps, c, c.req.valid("param"));
      return c.json(await readStatus(deps, target, access), 200);
    });
    app.openapi(diffRoute, async (c) => {
      const { target, access } = askedBy(deps, c, c.req.valid("param"));
      return c.json(await readDiff(deps, target, c.req.valid("query").path, access), 200);
    });
    app.openapi(cloneRoute, async (c) =>
      c.json(
        toActionEntry(await enqueueClone(askedBy(deps, c, c.req.valid("param")), c.req.valid("json"))),
        202,
      ),
    );
    app.openapi(pullRoute, async (c) =>
      c.json(toActionEntry(await enqueuePull(askedBy(deps, c, c.req.valid("param")))), 202),
    );
    app.openapi(switchRoute, async (c) =>
      c.json(
        toActionEntry(await enqueueSwitch(askedBy(deps, c, c.req.valid("param")), c.req.valid("json"))),
        202,
      ),
    );
    app.openapi(commitRoute, async (c) =>
      c.json(
        toActionEntry(await enqueueCommit(askedBy(deps, c, c.req.valid("param")), c.req.valid("json"))),
        202,
      ),
    );
    app.openapi(pushRoute, async (c) =>
      c.json(
        toActionEntry(await enqueuePush(askedBy(deps, c, c.req.valid("param")), c.req.valid("json"))),
        202,
      ),
    );
  },
};
