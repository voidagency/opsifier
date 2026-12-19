import { createRoute } from "@hono/zod-openapi";
import {
  type CopyPreview,
  maintenanceReport,
  maintenanceRequest,
  type Preparation,
  projectPath,
} from "@opsifier/contract";
import { requirePrincipal } from "../../core/auth";
import type { Feature } from "../../core/context";
import { forbidden } from "../../core/errors";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { copies, retire } from "./copies";
import { evidence, rules } from "./decisions";
import { inspectPreview } from "./preview";

const remedies: Record<string, [string, string]> = {
  metadata_unavailable: ["project_metadata", "provide_metadata"],
  invalid_window: ["fresh_inventory", "refresh_inventory"],
  ambiguous_source: ["one_active_connection", "confirm_connection"],
  source_writable: ["read_only_source", "restrict_source"],
  unsafe_target: ["isolated_staging", "reserve_new_target"],
  capacity: ["available_capacity", "review_capacity"],
  no_sanitizer: ["source_policy", "configure_sanitizer"],
  engine_rule_unavailable: ["matching_engine_rule", "configure_engine_rule"],
};

// Report the first safe action. Never read an order or schedule a measurement during preview.
function preparation(plan: CopyPreview, configured: ReturnType<typeof rules>): Preparation {
  const matching = configured.some(
    (r) =>
      r.kind === "engine" &&
      r.environment === "production" &&
      r.revision === plan.revision &&
      r.target === plan.connection &&
      r.source === plan.source,
  );
  const reason = plan.blockers[0] ?? (!matching ? "engine_rule_unavailable" : undefined);
  if (reason) {
    const [prerequisite, nextAction] = remedies[reason] ?? ["verified_inventory", "review_inventory"];
    return { state: "blocked", authorized: false, reason, prerequisite, role: "server_operator", nextAction };
  }
  return {
    state: "review",
    authorized: false,
    reason: "review_required",
    prerequisite: "current_evidence_and_order",
    role: "administrator",
    nextAction: "verify_engine_and_request_review",
  };
}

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
