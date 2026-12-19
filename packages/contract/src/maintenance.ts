import { z } from "zod";
export const maintenanceRef = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/);
const evidenceId = z.string().regex(/^[0-9a-f]{64}$/);
export const maintenanceRequest = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("preview") }),
  z.strictObject({ op: z.literal("start"), plan: evidenceId, order: maintenanceRef }),
  z.strictObject({ op: z.enum(["status", "cancel", "resume"]), id: evidenceId }),
  z.strictObject({ op: z.literal("evaluate"), rule: maintenanceRef }),
  z.strictObject({ op: z.enum(["invalidate", "restore", "show"]), id: evidenceId }),
]);
export const decision = z.object({
  id: evidenceId,
  rule: maintenanceRef,
  ruleVersion: maintenanceRef,
  source: maintenanceRef,
  target: maintenanceRef,
  environment: z.enum(["staging", "production"]),
  revision: maintenanceRef,
  kind: z.enum(["engine", "logs"]),
  observedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  recordedAt: z.string(),
  verdict: z.enum(["pass", "fail", "unknown"]),
  reason: z.string(),
  values: z.record(z.string(), z.union([z.string(), z.number()])),
  changes: z.array(z.object({ actor: z.string(), at: z.string(), invalid: z.boolean() })),
});
export type Decision = z.infer<typeof decision>;
export type MaintenanceRequest = z.infer<typeof maintenanceRequest>;
export const copyPreview = z.object({
  id: z.string(),
  projectCreatedAt: z.string(),
  actor: z.string(),
  source: maintenanceRef.nullable(),
  target: maintenanceRef.nullable(),
  family: maintenanceRef.nullable(),
  version: z.string().nullable(),
  revision: maintenanceRef.nullable(),
  connection: maintenanceRef.nullable(),
  policy: maintenanceRef.nullable(),
  exclusions: z.array(maintenanceRef),
  estimatedBytes: z.number().nullable(),
  availableBytes: z.number().nullable(),
  expiresAt: z.string().nullable(),
  blockers: z.array(z.string()),
});
export type CopyPreview = z.infer<typeof copyPreview>;
export const copyPhase = z.enum(["sanitize", "import", "verify", "activate", "remove"]);
export const stagingRun = z.object({
  id: evidenceId,
  project: z.string(),
  order: maintenanceRef,
  requestedBy: maintenanceRef,
  plan: copyPreview,
  decisionId: evidenceId,
  expiresAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  phase: copyPhase,
  state: z.enum(["running", "review", "ready", "removing", "removed", "cleanup_required"]),
  actionId: z.string().nullable(),
  reason: z.string().nullable(),
  receipts: z.array(
    z.object({
      phase: copyPhase,
      at: z.string(),
      rows: z.number(),
      tables: z.number(),
      snapshot: evidenceId,
    }),
  ),
});
export type StagingRun = z.infer<typeof stagingRun>;
// Outside the signed-off plan so diagnostics never change its binding or enter connector messages.
export const preparation = z.object({
  state: z.enum(["blocked", "review"]),
  authorized: z.literal(false),
  reason: maintenanceRef,
  prerequisite: maintenanceRef,
  role: z.enum(["server_operator", "administrator"]),
  nextAction: maintenanceRef,
});
export type Preparation = z.infer<typeof preparation>;
export const maintenanceReport = z.object({
  preparation: preparation.optional(),
  preview: copyPreview,
  copies: z.array(stagingRun),
  rules: z.array(maintenanceRef),
  decisions: z.array(decision),
});
export type MaintenanceReport = z.infer<typeof maintenanceReport>;
