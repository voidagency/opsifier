import { z } from "zod";
import { projectName, resourceName } from "./common";
import { branchSpec } from "./dependency-watch";
import { preparation, maintenanceRef as ref } from "./maintenance";
import { eventKinds } from "./maintenance-events";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const targetQuery = branchSpec
  .pick({ provider: true, repository: true, branch: true, role: true })
  .extend({
    ref,
    trackerProject: ref,
    service: resourceName,
    environment: z.enum(["production", "staging"]),
    sourceId: ref.optional(),
    serviceId: z.uuid().optional(),
  });
export type TargetQuery = z.infer<typeof targetQuery>;
export const artifact = z.string().regex(/^(sha256|release):[0-9a-f]{64}$/);
export const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const deploymentQuery = targetQuery.extend({
  serviceId: z.uuid(),
  expected: z.strictObject({
    revision,
    change: ref.optional(),
    build: ref,
    artifact,
    configuration: hash,
    instances: z.number().int().min(1).max(256),
  }),
});
export type DeploymentQuery = z.infer<typeof deploymentQuery>;
const verdict = z.enum(["pass", "fail", "unknown"]);
const deliveryResult = z.object({
  verdict,
  provenance: verdict,
  configuration: verdict,
  coverage: verdict,
  acceptance: verdict,
  panelReplay: verdict,
  expectedInstances: z.number(),
  observedInstances: z.number(),
  divergent: z.array(ref),
  evidenceIds: z.array(z.string()),
  generation: ref.optional(),
  observedAt: z.iso.datetime().optional(),
});
export type DeliveryResult = z.infer<typeof deliveryResult>;
const date = z.iso.datetime();
const candidate = targetQuery.extend({
  serviceId: z.uuid(),
  family: ref,
  priority: z.number().int().min(1).max(9),
  since: date,
  rule: ref,
  ruleVersion: ref,
  revision: ref,
  lastEvidence: hash.nullable(),
  due: date.nullable(),
  blocker: z.enum(["event", "approval", "window", "source", "none"]),
  expectedEvent: eventKinds.nullable(),
  mandate: ref.nullable(),
  cursor: z.number().int().nonnegative(),
  attempts: z.number().int().min(0).max(3),
});
const queueRequest = z.strictObject({
  op: z.literal("queue"),
  idlePasses: z.number().int().min(0).max(2),
  lastFamily: ref.nullable(),
  rows: z
    .array(candidate)
    .min(1)
    .max(200)
    .refine((rows) => new Set(rows.map((r) => r.ref)).size === rows.length),
});
export type QueueRequest = z.infer<typeof queueRequest>;
export const reviewRequest = z.discriminatedUnion("op", [
  queueRequest,
  z.strictObject({ op: z.literal("delivery"), rows: z.array(deploymentQuery).length(1) }),
  z.strictObject({
    op: z.literal("targets"),
    rows: z
      .array(targetQuery)
      .min(1)
      .max(200)
      .refine((rows) => new Set(rows.map((r) => r.ref)).size === rows.length),
  }),
]);
export type ReviewRequest = z.infer<typeof reviewRequest>;
export const linkRequest = z.strictObject({ row: targetQuery, confirm: hash, expiresAt: z.iso.datetime() });
export type LinkRequest = z.infer<typeof linkRequest>;
export const reviewRow = z.object({
  ref,
  id: hash,
  project: projectName.nullable(),
  serviceId: z.uuid().nullable(),
  sourceId: ref.nullable(),
  state: z.enum(["verified", "incomplete", "ambiguous", "absent"]),
  reason: ref,
  missing: z.array(z.string()),
  role: ref,
  nextAction: ref,
  observedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  canExecute: z.literal(false),
  selection: z
    .object({
      group: z.enum(["verify", "waiting", "arbitrate"]),
      family: ref,
      event: ref.nullable(),
      sequence: z.number().nullable(),
      evidenceId: hash.nullable(),
      evidenceVerified: z.boolean(),
      approved: z.boolean(),
      nextAt: date.nullable(),
    })
    .optional(),
  delivery: deliveryResult.optional(),
  accessRef: ref.optional(),
  preparation: preparation.optional(),
  proposal: z.object({ addTrackerProject: ref, confirm: hash }).optional(),
});
export type ReviewRow = z.infer<typeof reviewRow>;
export const reviewReport = z.object({
  rows: z.array(reviewRow),
  queue: z
    .object({
      verify: z.array(ref),
      waiting: z.array(ref),
      arbitrate: z.array(ref),
      suggestedFamily: ref.nullable(),
      questions: z.array(z.object({ role: ref, refs: z.array(ref), reasons: z.array(ref), nextAction: ref })),
    })
    .optional(),
});
export type ReviewReport = z.infer<typeof reviewReport>;
