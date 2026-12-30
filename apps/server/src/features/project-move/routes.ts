import { createRoute } from "@hono/zod-openapi";
import {
  actionEntry,
  moveProjectRequest,
  projectMovePlan,
  projectMoveQuery,
  projectPath,
} from "@opsifier/contract";
import { toActionEntry } from "../../core/actions";
import { requirePrincipal } from "../../core/auth";
import type { AppDeps, Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { requestAccess, requireHostAccess } from "../access/guard";
import { endWork } from "../nodes/work";
import { holdMovingProjects } from "./hold";
import { MOVE_PREFIX, registerMoveEngine } from "./link";
import { MoveRecovery } from "./recovery";
import { previewMove, requestMove } from "./service";

const tags = ["Projects"];
const PATH = "/api/v1/projects/{project}/move";
const invalid = errorResponse(
  "The request failed validation, or doesn't say which server the project leaves, or names one that the service is not on.",
);
const denied = errorResponse("Not signed in.");
const forbidden = errorResponse("Only an administrator can do this.");
const missing = errorResponse("No such project, no such service in it, or no such server.");
const away = errorResponse("One of the two servers can't be reached.");

const planRoute = createRoute({
  method: "get",
  path: PATH,
  tags,
  description:
    "What moving a project, or one of its services, to another server of this panel would do, and what stands in the way. Nothing changes. `from` can be left out for a service, and when the project is on one server only. `service` names the one that goes: what stays and calls it is in `restarts`.",
  request: { params: projectPath, query: projectMoveQuery },
  responses: {
    200: jsonResponse(
      projectMovePlan,
      "The services that would move, what holds them back and what changes.",
    ),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
    409: errorResponse("There is nothing to move, the project is moving already, or the server is closed."),
    503: away,
  },
});

const moveRoute = createRoute({
  method: "post",
  path: PATH,
  tags,
  description:
    "Moves everything a project has on one server to another, or one `service` of it: settings, variables, secrets, addresses, schedules, volumes and databases. Images are fetched and built ahead. Then the apps stop, their data is copied, and they start on the other server with the very version that ran, databases first. They change servers once the sites answer as before. Until then nothing can be changed in the project, and any failure brings everything back to where it was. The volumes are kept on the server that is left.\n\nA service that leaves others behind goes on calling them, and they it, by the same names: the project's private network is turned on for it, unless `privateNetwork` is false. The two servers have to have met on it before anything stops. Apps that stay and call what moves stop with it, and start again once it answers from where it went.",
  request: { params: projectPath, body: jsonBody(moveProjectRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action that moves them."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
    409: errorResponse(
      "The name typed is not the one of what moves, there is nothing to move, or the project is moving already.",
    ),
  },
});

const recoveries = new WeakMap<AppDeps, MoveRecovery>();

export const feature: Feature = {
  // The settings of a project's services, then a volume or a database, from the server they leave.
  readsOwnBody: (path) => path.startsWith(`${MOVE_PREFIX}/`),

  boot(deps) {
    holdMovingProjects(deps);
  },

  ready(deps) {
    if (deps.config.link === null && deps.config.demo === null) {
      const recovery = new MoveRecovery(deps);
      recoveries.set(deps, recovery);
      recovery.boot();
    }
  },

  shutdown(deps) {
    recoveries.get(deps)?.shutdown();
    endWork(deps);
  },

  register(app, deps) {
    if (deps.config.link !== null) {
      registerMoveEngine(app, deps);
      return;
    }
    app.openapi(planRoute, async (c) => {
      requireHostAccess(requestAccess(deps, c));
      const { project } = c.req.valid("param");
      return c.json(await previewMove(deps, project, c.req.valid("query"), c.req.raw.signal), 200);
    });
    app.openapi(moveRoute, (c) => {
      requireHostAccess(requestAccess(deps, c));
      const principal = requirePrincipal(c);
      const row = requestMove(
        deps,
        c.req.valid("param").project,
        c.req.valid("json"),
        principal.kind === "session" ? principal.user.email : undefined,
      );
      return c.json(toActionEntry(row), 202);
    });
  },
};
