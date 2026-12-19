/** Run only at the approved source. No lines, cursors or rotation names in the returned evidence. */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Bucket } from "./logs";

const record = z.object({ at: z.iso.datetime({ precision: 3 }), status: z.number().int().min(100).max(599) });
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
      const { at, status } = record.parse(raw);
      if (Date.parse(at) < Date.parse(from) || Date.parse(at) >= Date.parse(to)) throw Error();
      const { include, hit } = filter(raw);
      if (typeof include !== "boolean" || typeof hit !== "boolean") throw Error();
      if (!include) continue;
      result.requests++;
      if (status >= 500) result.errors++;
      if (hit) result.hits++;
    } catch {
      result.rejected++;
    }
  }
  result.complete = seen.size === expected;
  return result;
}
