import { type Decision, maintenanceRef as ref } from "@opsifier/contract";
import { z } from "zod";

const timestamp = z.iso.datetime({ precision: 3 });
const count = z.number().int().nonnegative().max(1_000_000_000_000);
const event = z.union([
  z.number().int().min(100).max(599),
  z.literal("5xx"),
  z.strictObject({ signature: ref }),
]);
export const logScope = {
  format: ref,
  zone: z.string().regex(/^[a-zA-Z0-9_+/-]{1,64}$/),
  filter: ref,
  from: timestamp,
  to: timestamp,
  bucketSeconds: z.number().int().min(1).max(86400),
  metric: z.enum(["errorRate", "absence", "depth", "retention", "dailyCount", "alert"]),
  event: event.optional(),
};
const thresholds = {
  thresholdBps: z.number().int().min(1).max(10000).optional(),
  limit: count.min(1).optional(),
};
export const logRule = z.strictObject({ ...logScope, kind: z.literal("logs"), ...thresholds });
type Rule = z.infer<typeof logRule> & { id: string; ruleVersion: string };
export function validLogRule(r: Rule) {
  const rate = r.metric === "errorRate" || r.metric === "alert";
  if (rate !== (r.thresholdBps !== undefined) || (r.metric === "dailyCount") !== (r.limit !== undefined))
    return false;
  if (r.metric === "alert" && (r.bucketSeconds !== 3600 || Date.parse(r.from) % 3600000 !== 0)) return false;
  if (r.metric === "depth" || r.metric === "retention") return r.event === undefined;
  if (r.format === "application-json-v1") return typeof r.event === "object";
  return r.event !== undefined || r.metric === "errorRate" || r.metric === "absence";
}
export const bucket = z.strictObject({
  from: timestamp,
  to: timestamp,
  complete: z.boolean(),
  requests: count,
  errors: count,
  hits: count,
  rejected: count,
  queryable: z.boolean().optional(),
  receivedAt: timestamp.optional(),
});
export type Bucket = z.infer<typeof bucket>;
export const logSample = {
  ...logScope,
  ...thresholds,
  ruleVersion: ref,
  ruleId: ref.optional(),
  incidentActive: z.boolean().optional(),
  buckets: z.array(bucket).max(1024),
};
type Sample = z.infer<z.ZodObject<typeof logSample>> & { observedAt: string };
type Result = Pick<Decision, "values" | "verdict" | "reason">;
export function windowValues(r: Rule): Decision["values"] {
  const { from, to, zone, filter, format, metric, bucketSeconds, thresholdBps, limit, event } = r;
  const values: Decision["values"] = { from, to, zone, filter, format, metric, bucketSeconds };
  if (metric !== "depth" && metric !== "retention")
    values.event =
      typeof event === "object"
        ? "signature." + event.signature
        : (event ?? (metric === "absence" ? "filter-hit" : "5xx"));
  if (thresholdBps)
    Object.assign(values, {
      operator: metric === "alert" ? ">=" : "<",
      thresholdBps,
      threshold: thresholdBps / 100,
      unit: "percent",
    });
  if (limit) Object.assign(values, { operator: "<", threshold: limit, unit: "per_day" });
  if (metric === "absence") Object.assign(values, { operator: "=", threshold: 0, unit: "events" });
  return values;
}

function reaches(events: number, total: number, bps: number) {
  return BigInt(events) * 10000n >= BigInt(total) * BigInt(bps);
}

export function evaluateWindow(rule: Rule, sample: Sample): Result {
  const { from, to, metric, thresholdBps, limit } = rule;
  const start = Date.parse(from),
    end = Date.parse(to),
    size = rule.bucketSeconds * 1000;
  const expected = (end - start) / size;
  const values = windowValues(rule);
  const unknown = (reason: string): Result => ({ values, verdict: "unknown", reason });
  const decide = (pass: boolean, yes: string, no: string): Result => ({
    values,
    verdict: pass ? "pass" : "fail",
    reason: pass ? yes : no,
  });
  if (!Number.isInteger(expected) || expected < 1 || expected > 1024) return unknown("invalid_window");
  if (
    !Object.keys(logScope).every(
      (k) =>
        JSON.stringify(rule[k as keyof typeof logScope]) ===
        JSON.stringify(sample[k as keyof typeof logScope]),
    )
  )
    return unknown("different_window");
  // Legacy files omit the rule ID and thresholds. New selectors always bind both.
  if (
    rule.event !== undefined ||
    metric === "retention" ||
    sample.ruleId !== undefined ||
    sample.thresholdBps !== undefined ||
    sample.limit !== undefined
  ) {
    if (sample.ruleId !== rule.id || sample.thresholdBps !== thresholdBps || sample.limit !== limit)
      return unknown("different_rule");
  }
  let calendar: Intl.DateTimeFormat;
  try {
    calendar = new Intl.DateTimeFormat("en-CA", {
      timeZone: rule.zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  } catch {
    return unknown("unknown_zone");
  }
  if (!["http-json-v1", "application-json-v1"].includes(rule.format)) return unknown("unknown_format");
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
      b.hits > b.requests ||
      (rule.format === "application-json-v1" && b.errors !== 0) ||
      (rule.event === "5xx" && b.hits !== b.errors) ||
      (typeof rule.event === "number" &&
        (rule.event >= 500 ? b.hits > b.errors : b.hits + b.errors > b.requests))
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
  const events = rule.event === undefined && metric === "errorRate" ? errors : hits;
  Object.assign(values, {
    expected,
    covered: expected - gaps,
    gaps,
    requests,
    events,
    errors,
    hits,
    rejected,
  });
  if (sample.incidentActive !== undefined) values.incident = sample.incidentActive ? "active" : "resolved";
  if (gaps || rejected) return unknown(gaps ? "incomplete_window" : "rejected_records");
  if (metric === "depth") return decide(true, "continuous", "incomplete_window");
  if (metric === "retention") {
    const intervals = Array.from(seen.values());
    const unavailable = intervals.filter((b) => !b.queryable);
    values.queryable = expected - unavailable.length;
    if (unavailable.length) values.firstUnavailable = unavailable.map((b) => b.from).sort()[0] ?? from;
    if (intervals.some((b) => b.queryable === undefined)) return unknown("retention_unverified");
    return decide(!unavailable.length, "retained", "retention_shortfall");
  }
  if (metric === "absence") return decide(!events, "signature_absent", "signature_present");
  if (metric === "dailyCount" && limit) {
    // Require whole local calendar days, including short and long days at clock changes.
    const day = (ms: number) => calendar.format(ms);
    if (day(start) === day(start - 1) || day(end) === day(end - 1)) return unknown("partial_day");
    const counts = new Map<string, number>();
    for (const [ms, b] of seen) {
      const date = day(ms);
      if (day(ms + size - 1) !== date) return unknown("bucket_crosses_day");
      counts.set(date, (counts.get(date) ?? 0) + b.hits);
    }
    values.days = counts.size;
    values.maxDaily = Math.max(...counts.values());
    const first = Array.from(counts)
      .filter(([, n]) => n >= limit)
      .map(([d]) => d)
      .sort()[0];
    if (first) values.firstViolation = first;
    return decide(!first, "daily_below_limit", "daily_limit_reached");
  }
  if (!requests || !thresholdBps) return unknown("undefined_rate");
  if (metric === "alert") {
    let crossings = 0,
      receipts = 0;
    for (const b of seen.values()) {
      const crossed = b.requests > 0 && reaches(b.hits, b.requests, thresholdBps);
      if (crossed) crossings++;
      if (b.receivedAt) {
        if (
          !crossed ||
          Date.parse(b.receivedAt) < Date.parse(b.to) ||
          Date.parse(b.receivedAt) > Date.parse(sample.observedAt)
        )
          return unknown("invalid_receipt");
        receipts++;
      }
    }
    Object.assign(values, { crossings, receipts });
    if (!crossings) return unknown("no_threshold_crossing");
    return decide(receipts === crossings, "receipt_confirmed", "receipt_missing");
  }
  values.percent = ((events * 100) / requests).toFixed(2);
  if (sample.incidentActive) return { values, verdict: "fail", reason: "incident_active" };
  return decide(!reaches(events, requests, thresholdBps), "below_threshold", "threshold_reached");
}
