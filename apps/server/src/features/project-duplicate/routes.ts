import { createRoute } from "@hono/zod-openapi";
import { actionEntry, duplicateProjectRequest, projectPath } from "@opsifier/contract";
import { toActionEntry } from "../../core/actions";
import { requirePrincipal } from "../../core/auth";
import type { Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { requestAccess } from "../access/guard";
import { registerDuplicateEngine } from "./link";
import { duplicateProject, whatIsLeftOf } from "./service";

const duplicateRoute = createRoute({
  method: "post",
  path: "/api/v1/projects/{project}/duplicate",
  tags: ["Projects"],
  description:
    "Makes a new project with this one's variables, members and services, their settings, passwords and keys included. With `data: copy`, each database is exported while it runs and loaded into the copy, and each volume is copied. A database that is stopped is started for as long as it is read, then stopped again. Then the services that ran are deployed, databases first. One that is given the address of a database that is not one of the copy's, or a folder of the server, is left for somebody to start, for it would work in the source's data. One that doesn't start is tried again after the rest, and the Action then fails with the names of what is missing. On a server that asks its visitors for no password, the sites of the copy ask for one of their own. Each service of the copy goes on the server its original is on. The copy gets default domains, publishes no ports, and issues its own deploy tokens and webhooks. A box keeps the address of its repository, without its key or token. What a registry of the panel opens to the project by its name is opened to the copy as well: when a service counts on that, it takes somebody signed in.",
  request: { params: projectPath, body: jsonBody(duplicateProjectRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action that copies the data and deploys the copy."),
    400: errorResponse("The request failed validation."),
    401: errorResponse("Not signed in."),
    403: errorResponse(
      "Only an administrator can do this, or it takes a person: the copy would reach the server, open a registry in production, or take a name under which something in production left its data.",
    ),
    404: errorResponse("No such project."),
    409: errorResponse(
      "The name is taken, a database to copy should run and does not, or a server that has a part of the project takes nothing new, runs another version, or is over its limits for an ephemeral project.",
    ),
    503: errorResponse("A server that has a part of the project can't be reached."),
  },
});

export const feature: Feature = {
  register(app, deps) {
    deps.actions.explainInterrupted((row) => whatIsLeftOf(deps, row));
    if (deps.config.link !== null) {
      registerDuplicateEngine(app, deps);
    }
    app.openapi(duplicateRoute, async (c) => {
      const principal = requirePrincipal(c);
      const row = await duplicateProject(
        deps,
        c.req.valid("param").project,
        c.req.valid("json"),
        requestAccess(deps, c),
        principal.kind === "session" ? principal.user.email : undefined,
        c.req.raw.signal,
      );
      return c.json(toActionEntry(row), 202);
    });
  },
};
