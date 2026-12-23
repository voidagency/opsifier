import {
  type Decision,
  eventKinds,
  type QueueRequest,
  type ReviewReport,
  type ReviewRow,
  maintenanceRef as ref,
} from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { requireProject } from "../services/service";
import { requireDecision, rules } from "./decisions";
import { attestation, digest } from "./preview";
import { fresh, type resolver } from "./targets";

const date = z.iso.datetime();
const scope = {
  serviceId: z.uuid(),
  sourceId: ref,
  environment: z.enum(["production", "staging"]),
  rule: ref,
  ruleVersion: ref,
  revision: ref,
};
const event = z.strictObject({
  ...scope,
  id: ref,
  sequence: z.number().int().positive(),
  at: date,
  kind: eventKinds,
});
const signals = z.strictObject({
  projectCreatedAt: date,
  observedAt: date,
  expiresAt: date,
  events: z.array(event).max(512),
  mandates: z.array(z.strictObject({ ...scope, id: ref, approved: z.boolean(), expiresAt: date })).max(512),
});
type Item = QueueRequest["rows"][number];
type Group = NonNullable<ReviewRow["selection"]>["group"];
type Signal = z.infer<typeof event>;
function snapshot(d: AppDeps, project: string, now: number) {
  const data = attestation(d, project, "signals", signals);
  if (
    !data ||
    data.projectCreatedAt !== requireProject(d, project).createdAt.toISOString() ||
    !fresh(data.observedAt, data.expiresAt, data.projectCreatedAt, now)
  )
    return null;
  const ids = new Map<string, Signal>(),
    sequences = new Map<number, Signal>();
  for (const e of data.events) {
    if (
      Date.parse(e.at) > Date.parse(data.observedAt) ||
      Date.parse(e.at) < Date.parse(data.projectCreatedAt)
    )
      return null;
    for (const previous of [ids.get(e.id), sequences.get(e.sequence)])
      if (previous && digest(previous) !== digest(e)) return null;
    ids.set(e.id, e);
    sequences.set(e.sequence, e);
  }
  return {
    ...data,
    events: [...ids.values()].sort((a, b) => b.sequence - a.sequence),
    rules: rules(d, project),
  };
}
const lexical = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export function selectQueue(
  d: AppDeps,
  input: QueueRequest,
  resolve: ReturnType<typeof resolver>,
): ReviewReport {
  const now = d.now();
  const snapshots = new Map<string, ReturnType<typeof snapshot>>();
  const proofs = new Map<string, Decision | null>();
  function classify(item: Item): ReviewRow {
    const row = resolve(item);
    const { project, sourceId } = row;
    let received: Signal | undefined,
      approved = false,
      verified = false;
    let until = Date.parse(row.expiresAt);
    function entry(
      group: Group,
      reason: string,
      nextAction: string,
      role: string,
      nextAt: string | null = null,
    ): ReviewRow {
      const selection = {
        group,
        family: item.family,
        event: received?.id ?? null,
        sequence: received?.sequence ?? null,
        evidenceId: item.lastEvidence,
        evidenceVerified: verified,
        approved,
        nextAt,
      };
      return {
        ...row,
        proposal: undefined,
        id: digest([row.id, item, selection, reason]),
        role,
        reason,
        nextAction,
        selection,
        expiresAt: new Date(until).toISOString(),
      };
    }
    if (!project || row.state !== "verified")
      return entry("arbitrate", row.reason, "review_target", row.role);
    if (Date.parse(item.since) > now)
      return entry("arbitrate", "future_reference", "review_dates", "administrator");
    if (!snapshots.has(project)) snapshots.set(project, snapshot(d, project, now));
    const data = snapshots.get(project);
    if (!data) {
      if (item.attempts >= 3) return entry("arbitrate", "retry_limit", "review_source", "server_operator");
      const retry = Date.parse(item.due ?? "");
      return entry(
        "waiting",
        "source_unavailable",
        "retry_snapshot",
        "server_operator",
        new Date(retry > now ? retry : now + 60000 * 2 ** item.attempts).toISOString(),
      );
    }
    until = Math.min(until, Date.parse(data.expiresAt));
    const matches = (s: z.infer<typeof event> | (typeof data.mandates)[number]) =>
      s.sourceId === sourceId &&
      s.serviceId === item.serviceId &&
      s.environment === item.environment &&
      s.rule === item.rule &&
      s.ruleVersion === item.ruleVersion &&
      s.revision === item.revision;
    if (
      !data.rules.some(
        (r) =>
          r.id === item.rule &&
          r.ruleVersion === item.ruleVersion &&
          r.environment === item.environment &&
          r.target === row.accessRef &&
          r.revision === item.revision,
      )
    )
      return entry("arbitrate", "rule_mismatch", "review_rule", "server_operator");
    const grants = data.mandates.filter((m) => m.id === item.mandate);
    const grant = grants.length === 1 ? grants[0] : undefined;
    if (grant && matches(grant) && grant.approved && Date.parse(grant.expiresAt) > now) {
      approved = true;
      until = Math.min(until, Date.parse(grant.expiresAt));
    }
    let due = item.due,
      observed = 0;
    if (item.lastEvidence) {
      const key = project + "/" + item.lastEvidence;
      if (!proofs.has(key)) {
        try {
          proofs.set(key, requireDecision(d, project, item.lastEvidence));
        } catch {
          proofs.set(key, null);
        }
      }
      const p = proofs.get(key);
      if (
        p &&
        p.rule === item.rule &&
        p.ruleVersion === item.ruleVersion &&
        p.target === row.accessRef &&
        p.environment === item.environment &&
        p.revision === item.revision &&
        p.expiresAt
      ) {
        verified = true;
        observed = Date.parse(p.observedAt ?? "") || 0;
        until = Math.min(until, Date.parse(p.expiresAt));
        if (!due || Date.parse(p.expiresAt) < Date.parse(due)) due = p.expiresAt;
      }
    }
    received = data.events.find(
      (e) =>
        matches(e) &&
        e.sequence > item.cursor &&
        e.kind === item.expectedEvent &&
        Date.parse(e.at) >= Date.parse(item.since) &&
        Date.parse(e.at) > observed,
    );
    if (!approved) return entry("arbitrate", "approval_required", "review_mandate", "administrator");
    const elapsed = due !== null && Date.parse(due) <= now;
    if (item.blocker === "window" && !elapsed)
      return entry("waiting", "window_pending", "wait_for_window", "server_operator", due);
    if (item.blocker === "event" && !received)
      return entry("waiting", "event_pending", "wait_for_event", "server_operator", due);
    if (item.blocker === "approval")
      return entry("verify", "approval_observed", "recheck_criterion", "server_operator");
    if (received) return entry("verify", "event_received", "recheck_criterion", "server_operator");
    if (elapsed) return entry("verify", "deadline_reached", "recheck_criterion", "server_operator");
    if (item.lastEvidence && !verified)
      return entry("verify", "evidence_unverified", "recheck_criterion", "server_operator");
    if (item.blocker === "source")
      return entry("verify", "source_restored", "recheck_criterion", "server_operator");
    return entry("waiting", "unchanged", "wait_for_change", "server_operator", due);
  }
  const rows = [...input.rows]
    .sort(
      (a, b) => a.priority - b.priority || Date.parse(a.since) - Date.parse(b.since) || lexical(a.ref, b.ref),
    )
    .map(classify);
  const group = (g: Group) => rows.filter((r) => r.selection?.group === g).map((r) => r.ref);
  const eligible = rows.filter((r) => r.selection?.group === "verify");
  const suggestedFamily =
    eligible.find((r) => !input.idlePasses || r.selection?.family !== input.lastFamily)?.selection?.family ??
    null;
  const questions = [];
  if (input.idlePasses === 2) {
    const pending = rows.filter((r) => r.selection?.group !== "verify");
    if (!pending.length) pending.push(...rows);
    for (const role of [...new Set(pending.map((r) => r.role))].sort()) {
      const batch = pending.filter((r) => r.role === role);
      questions.push({
        role,
        refs: batch.map((r) => r.ref),
        reasons: [...new Set(batch.map((r) => r.reason))].sort(),
        nextAction: "ask_about_blockers",
      });
    }
  }
  return {
    rows,
    queue: {
      verify: group("verify"),
      waiting: group("waiting"),
      arbitrate: group("arbitrate"),
      suggestedFamily,
      questions,
    },
  };
}
