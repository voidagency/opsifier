import { createRoute } from "@hono/zod-openapi";
import { actionEntry, checkHistory, projectPath, requestChecks } from "@opsifier/contract";
import { z } from "zod";
import { toActionEntry } from "../../core/actions";
import { requirePrincipal } from "../../core/auth";
import type { Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { attachStep } from "../scenarios/driver";
import { checkStep, enqueue, history } from "./service";

const path = "/api/v1/projects/{project}/checks",
  tags = ["Site checks"];
const errors = {
  400: errorResponse("Invalid site, baseline or profile."),
  401: errorResponse("Sign in."),
  403: errorResponse("Administrator session required."),
  404: errorResponse("Unknown project."),
  409: errorResponse("Check unavailable."),
};
const list = createRoute({
  method: "get",
  path,
  tags,
  request: {
    params: projectPath,
    query: z.object({
      reference: z
        .string()
        .regex(/^[a-zA-Z0-9_-]{1,64}$/)
        .optional(),
    }),
  },
  responses: {
    200: jsonResponse(checkHistory, "Recent reports or a retained report by reference."),
    ...errors,
  },
});
const run = createRoute({
  method: "post",
  path,
  tags,
  request: { params: projectPath, body: jsonBody(requestChecks) },
  responses: { 202: jsonResponse(actionEntry, "Check action and report ID."), ...errors },
});
export const feature: Feature = {
  register(app, d) {
    attachStep("checks", checkStep);
    app.openapi(list, (c) =>
      c.json({ items: history(d, c.req.valid("param").project, c.req.valid("query").reference) }, 200),
    );
    app.openapi(run, (c) => {
      const p = requirePrincipal(c);
      return c.json(
        toActionEntry(
          enqueue(
            d,
            c.req.valid("param").project,
            c.req.valid("json"),
            p.kind === "session" ? p.user.email : undefined,
          ),
        ),
        202,
      );
    });
  },
};
