/** Run only at the approved source. No lines, cursors or rotation names in the returned evidence. */
import { createHash } from "node:crypto";
import { maintenanceRef as ref } from "@opsifier/contract";
import { z } from "zod";
import { type Bucket, bucket, logRule, validLogRule } from "./logs";

const record = z.object({ at: z.iso.datetime({ precision: 3 }) });
const http = record.extend({ status: z.number().int().min(100).max(599) });
type Span = { rotation: string; first: number; end: number };
type Line = { rotation: string; position: number; text: string };
type Filter = (input: unknown) => { include: boolean; hit: boolean };

/** The independent source inventory certifies the interval and its exact half-open ordinal ranges.
 * A retry rereads the same immutable manifest. Incomplete attempts must never be merged by summing counts.
 */
export function aggregateBucket(
  from: string,
  to: string,
  inventory: readonly Span[],
  lines: Iterable<Line>,
  filter: Filter,
  application = false,
): Bucket {
  const result = { from, to, requests: 0, errors: 0, hits: 0, rejected: 0, complete: false };
  const spans = new Map<string, Span>();
  const seen = new Map<string, string>();
  let expected = 0;
  if (inventory.length > 4096) return result;
  for (const span of inventory) {
    if (
      !span.rotation ||
      span.rotation.length > 128 ||
      spans.has(span.rotation) ||
      !Number.isSafeInteger(span.first) ||
      !Number.isSafeInteger(span.end) ||
      span.first < 0 ||
      span.end < span.first
    )
      return result;
    spans.set(span.rotation, span);
    expected += span.end - span.first;
  }
  if (!spans.size || expected > 100000) return result;
  for (const line of lines) {
    const span = spans.get(line.rotation);
    if (
      !span ||
      !Number.isSafeInteger(line.position) ||
      line.position < span.first ||
      line.position >= span.end ||
      line.text.length > 16384
    )
      return result;
    const key = JSON.stringify([line.rotation, line.position]);
    const fingerprint = createHash("sha256").update(line.text, "utf16le").digest("hex");
    if (seen.has(key)) {
      if (seen.get(key) !== fingerprint) return result;
      continue;
    }
    seen.set(key, fingerprint);
    try {
      const raw = JSON.parse(line.text);
      const { at } = record.parse(raw);
      const status = application ? undefined : http.parse(raw).status;
      if (Date.parse(at) < Date.parse(from) || Date.parse(at) >= Date.parse(to)) throw Error();
      const { include, hit } = filter(raw);
      if (typeof include !== "boolean" || typeof hit !== "boolean") throw Error();
      if (!include) continue;
      result.requests++;
      if (status !== undefined && status >= 500) result.errors++;
      if (hit) result.hits++;
    } catch {
      result.rejected++;
    }
  }
  result.complete = seen.size === expected;
  return result;
}

export const collectorRule = logRule
  .extend({
    id: ref,
    ruleVersion: ref,
    source: ref,
    target: ref,
    environment: z.enum(["production", "staging"]),
    revision: ref,
    maxAgeSeconds: z.number().int().positive().max(2592000),
  })
  .refine(validLogRule);
type Predicate = (record: unknown) => boolean;
interface Interval {
  from: string;
  to: string;
  inventory: readonly Span[];
  lines: Iterable<Line>;
  queryable?: boolean;
  receivedAt?: string;
}

/** Bind the collector to one approved source. Code and predicates stay in the operator's process. */
export function collectWindow(
  input: unknown,
  producer: {
    source: string;
    populations: ReadonlyMap<string, Predicate>;
    signatures: ReadonlyMap<string, Predicate>;
  },
  intervals: readonly Interval[],
  observedAt: string,
  incidentActive?: boolean,
) {
  const rule = collectorRule.parse(input);
  const { id, source, filter, event, format, metric, kind, maxAgeSeconds, ...scope } = rule;
  const application = format === "application-json-v1";
  const include = producer.populations.get(filter);
  const match = typeof event === "object" ? producer.signatures.get(event.signature) : undefined;
  if (
    source !== producer.source ||
    !include ||
    (!application && format !== "http-json-v1") ||
    (typeof event === "object" && !match) ||
    (event === undefined && metric === "absence") ||
    intervals.length > 1024
  )
    throw Error("Unsupported collector configuration.");
  const classify: Filter = (line) => {
    const admissible = include(line);
    if (!admissible) return { include: admissible, hit: false };
    if (match) return { include: admissible, hit: match(line) };
    if (application) return { include: admissible, hit: false };
    const { status } = http.parse(line);
    return {
      include: admissible,
      hit: event === undefined || event === "5xx" ? status >= 500 : status === event,
    };
  };
  const positions = new Map<string, { first: number; end: number; from: string }[]>();
  const buckets = intervals.map((span) => {
    if (span.inventory.length > 4096) throw Error("Inventory too large.");
    for (const { rotation, first, end } of span.inventory) {
      if (first === end) continue;
      const ranges = positions.get(rotation) ?? [];
      if (ranges.some((r) => r.from !== span.from && first < r.end && end > r.first))
        throw Error("Overlapping rotation positions.");
      ranges.push({ first, end, from: span.from });
      positions.set(rotation, ranges);
    }
    const b = aggregateBucket(span.from, span.to, span.inventory, span.lines, classify, application);
    if (metric === "retention" && span.queryable !== undefined)
      b.queryable = z.boolean().parse(span.queryable);
    if (metric === "alert" && span.receivedAt !== undefined)
      b.receivedAt = z.iso.datetime({ precision: 3 }).parse(span.receivedAt);
    return bucket.parse(b);
  });
  return {
    ...scope,
    source,
    filter,
    format,
    metric,
    event,
    ruleId: id,
    observedAt: z.iso.datetime({ precision: 3 }).parse(observedAt),
    incidentActive: z.boolean().optional().parse(incidentActive),
    buckets,
  };
}
