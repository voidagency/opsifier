import { z } from "zod";
import { projectName } from "./common";
import { vulnerabilitySeverity } from "./service-tabs/vulnerabilities";
export const eventKinds = z.enum([
  "vulnerability.new",
  "vulnerability.fixed",
  "scan.failed",
  "deps.check.failed",
  "script.failed",
  "schedule.missed",
  "scenario.waiting_approval",
  "scenario.succeeded",
  "scenario.failed",
  "pr.opened",
  "pr.merged",
  "checks.failed",
  "checks.passed",
  "deploy.finished",
]);
export type EventKind = z.infer<typeof eventKinds>;
export const maintenanceEvent = z.object({
  version: z.literal(1),
  id: z.string(),
  type: eventKinds,
  at: z.iso.datetime(),
  project: projectName,
  service: z.string().nullable(),
  severity: vulnerabilitySeverity.nullable(),
  evidence: z.string(),
  data: z.strictObject({
    reference: z.string(),
    advisory: z.string().optional(),
    package: z.string().optional(),
    version: z.string().optional(),
    status: z.string().optional(),
    pull: z.string().optional(),
    run: z.string().optional(),
    mode: z.string().optional(),
    source: z.string().optional(),
  }),
});
export type MaintenanceEvent = z.infer<typeof maintenanceEvent>;
export const subscriptionInput = z.strictObject({
  endpoint: z
    .string()
    .max(1024)
    .regex(/^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}(?:\/[a-zA-Z0-9_./-]*)?$/),
  secret: z
    .string()
    .min(32)
    .max(512)
    .regex(/^[!-~]+$/),
  types: z
    .array(eventKinds)
    .min(1)
    .max(14)
    .refine((v) => new Set(v).size === v.length),
  minimum: vulnerabilitySeverity.default("unknown"),
});
export type SubscriptionInput = z.infer<typeof subscriptionInput>;
export const eventSubscription = subscriptionInput
  .omit({ endpoint: true, secret: true })
  .extend({ id: z.string(), host: z.string() });
export type EventSubscription = z.infer<typeof eventSubscription>;
const days = z.number().int().min(30).max(3650);
export const evidenceRetention = z.strictObject({
  surveys: days,
  checks: days,
  executions: days,
  dependencies: days,
  deliveries: days,
});
export type EvidenceRetention = z.infer<typeof evidenceRetention>;
export const eventState = z.object({
  subscriptions: z.array(eventSubscription),
  retention: evidenceRetention,
  deliveries: z.array(
    z.object({
      id: z.string(),
      subscriptionId: z.string(),
      event: maintenanceEvent,
      attempts: z.number(),
      next: z.string().nullable(),
      state: z.enum(["pending", "sent", "failed"]),
      sentAt: z.string().nullable(),
    }),
  ),
});
export type EventState = z.infer<typeof eventState>;
export const evidenceCategory = z.enum([
  "surveys",
  "checks",
  "executions",
  "dependencies",
  "deliveries",
  "branches",
  "inventory",
  "results",
]);
export type EvidenceCategory = z.infer<typeof evidenceCategory>;
export const evidencePage = z.object({ jsonl: z.string(), next: z.number().nullable() });
export type EvidencePage = z.infer<typeof evidencePage>;

/** Reject a repeated page before appending it to a download or following its cursor. */
export function evidencePageAfter(after: number) {
  return evidencePage.refine(
    ({ next, jsonl }) => next === null || (Number.isSafeInteger(next) && next > after && jsonl.length > 0),
  );
}
