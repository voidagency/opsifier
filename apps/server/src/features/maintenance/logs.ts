import { type Decision, maintenanceRef as ref } from "@opsifier/contract";
import { z } from "zod";

const timestamp = z.iso.datetime({ precision: 3 });
const count = z.number().int().nonnegative().max(1_000_000_000_000);
export const logScope = {
  format: ref,
  zone: z.string().regex(/^[a-zA-Z0-9_+/-]{1,64}$/),
  filter: ref,
  from: timestamp,
  to: timestamp,
  bucketSeconds: z.number().int().min(1).max(86400),
  metric: z.enum(["errorRate", "absence", "depth"]),
};
export const logRule = z.strictObject({
  ...logScope,
  kind: z.literal("logs"),
  thresholdBps: z.number().int().min(1).max(10000).optional(),
});
export const bucket = z.strictObject({
  from: timestamp,
  to: timestamp,
  complete: z.boolean(),
  requests: count,
  errors: count,
  hits: count,
  rejected: count,
});
export type Bucket = z.infer<typeof bucket>;
export const logSample = {
  ...logScope,
  ruleVersion: ref,
  buckets: z.array(bucket).max(1024),
};

type Result = Pick<Decision, "values" | "verdict" | "reason">;
export function evaluateWindow(
  rule: z.infer<typeof logRule>,
  sample: z.infer<z.ZodObject<typeof logSample>>,
): Result {
  const { from, to, metric, thresholdBps } = rule;
  const start = Date.parse(from),
    end = Date.parse(to),
    size = rule.bucketSeconds * 1000;
  const expected = (end - start) / size;
  const values: Decision["values"] = { from, to, metric };
  const unknown = (reason: string): Result => ({ values, verdict: "unknown", reason });
  if (!Number.isInteger(expected) || expected < 1 || expected > 1024) return unknown("invalid_window");
  if (
    !Object.keys(logScope).every(
      (k) => rule[k as keyof typeof logScope] === sample[k as keyof typeof logScope],
    )
  )
    return unknown("different_window");
  try {
    new Intl.DateTimeFormat("en", { timeZone: rule.zone });
  } catch {
    return unknown("unknown_zone");
  }
  if (rule.format !== "http-json-v1") return unknown("unknown_format");
  const seen = new Map<number, Bucket>();
  let requests = 0,
    errors = 0,
    hits = 0,
    rejected = 0;
  for (const b of sample.buckets) {
    const cursor = Date.parse(b.from);
    if (
      cursor < start ||
      cursor >= end ||
      (cursor - start) % size ||
      Date.parse(b.to) !== cursor + size ||
      b.errors > b.requests ||
      b.hits > b.requests
    )
      return unknown("invalid_bucket");
    const prior = seen.get(cursor);
    if (prior) {
      if (JSON.stringify(b) !== JSON.stringify(prior)) return unknown("conflicting_bucket");
      continue;
    }
    seen.set(cursor, b);
    requests += b.requests;
    errors += b.errors;
    hits += b.hits;
    rejected += b.rejected;
  }
  let gaps = 0;
  for (let t = start; t < end; t += size) {
    if (seen.get(t)?.complete) continue;
    if (!gaps) values.firstGap = new Date(t).toISOString();
    gaps++;
  }
  Object.assign(values, { expected, covered: expected - gaps, gaps, requests, errors, hits, rejected });
  if (gaps || rejected) return unknown(gaps ? "incomplete_window" : "rejected_records");
  if (metric === "depth") return { values, verdict: "pass", reason: "continuous" };
  if (metric === "absence")
    return {
      values,
      verdict: hits ? "fail" : "pass",
      reason: hits ? "signature_present" : "signature_absent",
    };
  if (!requests || !thresholdBps) return unknown("undefined_rate");
  const pass = BigInt(errors) * 10000n < BigInt(requests) * BigInt(thresholdBps);
  Object.assign(values, { thresholdBps, percent: ((errors * 100) / requests).toFixed(2) });
  return { values, verdict: pass ? "pass" : "fail", reason: pass ? "below_threshold" : "threshold_reached" };
}
