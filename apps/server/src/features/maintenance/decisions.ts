import { type Decision, decision, type MaintenanceRequest, maintenanceRef as ref } from "@opsifier/contract";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { maintenanceRecords as records } from "../../core/db/schema";
import { conflict } from "../../core/errors";
import { requireProject } from "../services/service";
import { evaluateWindow, logRule, logSample, validLogRule, windowValues } from "./logs";
import { attestation, digest, version } from "./preview";

const binding = { source: ref, target: ref, environment: z.enum(["production", "staging"]), revision: ref };
const common = { ...binding, id: ref, ruleVersion: ref, maxAgeSeconds: z.number().int().min(1).max(2592000) };
const engineRule = z.strictObject({ ...common, kind: z.literal("engine"), family: ref, minimum: version });
const ruleSchema = z
  .discriminatedUnion("kind", [engineRule, logRule.extend(common)])
  .refine((r) => !["rules", "preview", "order"].includes(r.id) && (r.kind !== "logs" || validLogRule(r)));
const config = z.strictObject({
  projectCreatedAt: z.iso.datetime(),
  rules: z
    .array(ruleSchema)
    .max(32)
    .refine((rs) => new Set(rs.map((r) => r.id)).size === rs.length),
});
const measured = { ...binding, observedAt: z.iso.datetime() };
const logs = z.strictObject({ ...measured, ...logSample });
const engine = z.strictObject({
  ...measured,
  family: ref,
  version,
  activeConnections: z.number().int().nonnegative().optional(),
});
export function rules(d: AppDeps, project: string) {
  const doc = attestation(d, project, "rules", config);
  return doc?.projectCreatedAt === requireProject(d, project).createdAt.toISOString() ? doc.rules : [];
}
function compare(a: string, b: string) {
  const minimum = b.split(".").map(Number);
  for (const [i, value] of a.split(".").entries()) {
    const difference = Number(value) - (minimum[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}
export function assess(d: AppDeps, project: string, key: string): Decision {
  const rule = rules(d, project).find((r) => r.id === key);
  if (!rule) throw conflict("invalid_rule", "Check the approved rule and project.");
  const sample =
    rule.kind === "logs" ? attestation(d, project, rule.id, logs) : attestation(d, project, rule.id, engine);
  if (sample && "buckets" in sample) {
    // Preserve conflicting duplicates for assessment. Exact retries and reordered buckets share an ID.
    const unique = new Map(sample.buckets.map((b) => [JSON.stringify(b), b]));
    sample.buckets = Array.from(unique.entries())
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, value]) => value);
  }
  const time = sample ? Date.parse(sample.observedAt) : 0;
  const end = sample && "buckets" in sample ? Date.parse(sample.to) : time;
  const expires = Math.min(time, end) + rule.maxAgeSeconds * 1000;
  let verdict: Decision["verdict"] = "unknown",
    reason = "missing_observation";
  const values: Decision["values"] = rule.kind === "logs" ? windowValues(rule) : {};
  if (sample) {
    if (
      !Object.keys(binding).every(
        (k) => sample[k as keyof typeof binding] === rule[k as keyof typeof binding],
      )
    )
      reason = "different_binding";
    else if (
      end > time ||
      time > d.now() ||
      end < requireProject(d, project).createdAt.getTime() ||
      expires <= d.now()
    )
      reason = "outside_window";
    else if (rule.kind === "logs" && "buckets" in sample) {
      if (rule.ruleVersion !== sample.ruleVersion) reason = "different_rule";
      else {
        const result = evaluateWindow(rule, sample);
        verdict = result.verdict;
        reason = result.reason;
        Object.assign(values, result.values);
      }
    } else if (
      "version" in sample &&
      sample.activeConnections !== undefined &&
      sample.activeConnections !== 1
    ) {
      reason = "ambiguous_source";
    } else if (rule.kind === "engine" && "version" in sample) {
      Object.assign(values, {
        family: sample.family,
        version: sample.version,
        minimum: rule.minimum,
        expected: rule.family,
      });
      reason =
        sample.family !== rule.family
          ? "wrong_family"
          : compare(sample.version, rule.minimum) < 0
            ? "below_minimum"
            : "compatible";
      verdict = reason === "compatible" ? "pass" : "fail";
    }
  }
  return {
    id: digest([project, requireProject(d, project).createdAt, rule, sample, reason]),
    rule: key,
    ruleVersion: rule.ruleVersion,
    source: rule.source,
    target: rule.target,
    environment: rule.environment,
    revision: rule.revision,
    kind: rule.kind,
    observedAt: sample?.observedAt ?? null,
    expiresAt: sample ? new Date(expires).toISOString() : null,
    recordedAt: new Date(d.now()).toISOString(),
    reason,
    verdict,
    values,
    changes: [],
  };
}
export const scope = (project: string, kind: string) =>
  and(eq(records.projectName, project), eq(records.kind, kind));
function read(d: AppDeps, project: string, id: string) {
  const row = d.db
    .select()
    .from(records)
    .where(and(scope(project, "decision"), eq(records.id, id)))
    .get();
  if (!row) throw conflict("missing_evidence", "Unknown observation.");
  return decision.parse(row.data);
}
export function requireDecision(d: AppDeps, project: string, id: string) {
  const row = read(d, project, id);
  if (row.changes.at(-1)?.invalid || row.verdict !== "pass" || assess(d, project, row.rule).id !== id)
    throw conflict("evidence_required", "A current passing observation is required.");
  return row;
}
export function evidence(d: AppDeps, project: string, actor: string, input: MaintenanceRequest) {
  let selected: Decision | undefined;
  if (input.op === "evaluate") {
    const row = assess(d, project, input.rule);
    d.db
      .insert(records)
      .values({ id: row.id, projectName: project, kind: "decision", createdAt: new Date(d.now()), data: row })
      .onConflictDoNothing()
      .run();
    selected = read(d, project, row.id);
  } else if (input.op === "invalidate" || input.op === "restore" || input.op === "show") {
    selected = read(d, project, input.id);
    const invalid = input.op === "invalidate";
    if (input.op !== "show" && (selected.changes.at(-1)?.invalid ?? false) !== invalid) {
      selected.changes.push({ invalid, actor, at: new Date(d.now()).toISOString() });
      d.db.update(records).set({ data: selected }).where(eq(records.id, selected.id)).run();
    }
  }
  const rows = d.db
    .select()
    .from(records)
    .where(scope(project, "decision"))
    .orderBy(desc(records.createdAt), desc(records.id))
    .limit(20)
    .all()
    .map((r) => decision.parse(r.data));
  if (selected) return [selected, ...rows.filter((r) => r.id !== selected.id)];
  return rows;
}
