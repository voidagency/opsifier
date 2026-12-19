import { z } from "zod";
import { resourceName } from "./common";
export const requestChecks = z.strictObject({
  branchId: z.string().regex(/^[a-zA-Z0-9]{1,64}$/),
  service: resourceName,
  target: z.string().max(254).default("service"),
  mode: z.enum(["baseline", "diff", "run"]),
  critical: z.boolean().default(false),
  suite: z.boolean().default(false),
});
export type CheckRequest = z.infer<typeof requestChecks>;
export const checkReport = z.object({
  id: z.string(),
  project: z.string(),
  request: requestChecks,
  origin: z.string(),
  commit: z.string(),
  at: z.iso.datetime(),
  baseline: z.string().nullable(),
  complete: z.boolean(),
  passed: z.boolean(),
  added: z.array(z.string()),
  known: z.array(z.string()),
  resolved: z.array(z.string()),
  observations: z.array(
    z.object({ path: z.string(), status: z.number(), ms: z.number(), days: z.number(), digest: z.string() }),
  ),
  criticalDigest: z.string().nullable(),
  suiteId: z.string().nullable(),
  execution: z.object({ id: z.string(), files: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
});
export const checkHistory = z.object({ items: z.array(checkReport) });
export type CheckReport = z.infer<typeof checkReport>;
