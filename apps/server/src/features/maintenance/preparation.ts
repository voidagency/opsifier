import type { CopyPreview, Preparation } from "@opsifier/contract";
import type { rules } from "./decisions";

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
export function preparation(plan: CopyPreview, configured: ReturnType<typeof rules>): Preparation {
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
