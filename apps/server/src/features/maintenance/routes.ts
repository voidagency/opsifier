import { createRoute } from "@hono/zod-openapi";
import { maintenanceReport, maintenanceRequest, projectPath } from "@opsifier/contract";
import { requirePrincipal } from "../../core/auth";
import type { Feature } from "../../core/context";
import { forbidden } from "../../core/errors";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { copies, retire } from "./copies";
import { evidence, rules } from "./decisions";
import { preparation } from "./preparation";
import { inspectPreview } from "./preview";
import { registerReview } from "./review-routes";

const manage = createRoute({
  method: "post",
  path: "/api/v1/projects/{project}/maintenance",
  tags: ["Maintenance"],
  request: { params: projectPath, body: jsonBody(maintenanceRequest) },
  responses: {
    200: jsonResponse(maintenanceReport, "Maintenance evidence and staging preview."),
    400: errorResponse("Invalid request."),
    401: errorResponse("Sign in."),
    403: errorResponse("Administrator session required."),
    404: errorResponse("Unknown project."),
    409: errorResponse("Stale evidence or conflicting operation."),
  },
});
const timers = new WeakMap<import("../../core/context").AppDeps, NodeJS.Timeout>();
export const feature: Feature = {
  ready(d) {
    const sweep = () => {
      try {
        retire(d);
      } catch {
        d.logger.warn("Staging retirement needs review.");
      }
    };
    sweep();
    timers.set(d, setInterval(sweep, 30000));
  },
  shutdown(d) {
    clearInterval(timers.get(d));
    timers.delete(d);
  },
  register(app, d) {
    registerReview(app, d);
    app.openapi(manage, (c) => {
      const p = requirePrincipal(c);
      if (p.kind !== "session") throw forbidden("session_required", "Sign in as a person.");
      const { project } = c.req.valid("param");
      const preview = inspectPreview(d, project, p.user.id);
      const configured = rules(d, project);
      return c.json(
        {
          preview,
          preparation: preparation(preview, configured),
          copies: copies(d, project, preview, c.req.valid("json")),
          rules: configured.map((r) => r.id),
          decisions: evidence(d, project, p.user.id, c.req.valid("json")),
        },
        200,
      );
    });
  },
};
