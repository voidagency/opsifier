import { createRoute } from "@hono/zod-openapi";
import { actionEntry, duplicateProjectRequest, projectPath } from "@opsifier/contract";
import { toActionEntry } from "../../core/actions";
import { requirePrincipal } from "../../core/auth";
import type { Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { requestAccess } from "../access/guard";
import { duplicateProject } from "./service";

const duplicateRoute = createRoute({
  method: "post",
  path: "/api/v1/projects/{project}/duplicate",
  tags: ["Projects"],
  description:
    "Makes a new project with this one's variables, members and services, their settings, passwords and keys included. With `data: copy`, each database is exported while it runs and loaded into the copy, and each volume is copied. Then the services that ran are deployed, databases first. The copy gets default domains, publishes no ports, and issues its own deploy tokens and webhooks. A box keeps the address of its repository, without its key or token. What a registry of the panel opens to the project by its name is opened to the copy as well: when a service counts on that, it takes somebody signed in.",
  request: { params: projectPath, body: jsonBody(duplicateProjectRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action that copies the data and deploys the copy."),
    400: errorResponse("The request failed validation."),
    401: errorResponse("Not signed in."),
    403: errorResponse("Only an administrator can do this."),
    404: errorResponse("No such project."),
    409: errorResponse(
      "The name is taken, a database to copy is not running, or the server is over its limits for an ephemeral project.",
    ),
  },
});

export const feature: Feature = {
  register(app, deps) {
    app.openapi(duplicateRoute, async (c) => {
      const principal = requirePrincipal(c);
      const row = await duplicateProject(
        deps,
        c.req.valid("param").project,
        c.req.valid("json"),
        requestAccess(deps, c),
        principal.kind === "session" ? principal.user.email : undefined,
      );
      return c.json(toActionEntry(row), 202);
    });
  },
};
