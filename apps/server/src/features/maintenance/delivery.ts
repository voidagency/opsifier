import {
  artifact,
  type DeliveryResult,
  type DeploymentQuery,
  type ReviewRow,
  maintenanceRef as ref,
  revision,
} from "@opsifier/contract";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { serviceReleases, services, siteChecks } from "../../core/db/schema";
import { documentOf } from "../project-profile/routes";
import { requireProject } from "../services/service";
import { requireDecision } from "./decisions";
import { attestation, digest } from "./preview";
import { fresh } from "./targets";

const stamp = z.iso.datetime(),
  hash = z.string().regex(/^[a-f0-9]{64}$/);
const checkId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const observation = z.strictObject({
  projectCreatedAt: stamp,
  serviceId: z.uuid(),
  sourceId: ref,
  accessRef: ref,
  environment: z.enum(["staging", "production"]),
  serviceUpdatedAt: stamp,
  panelRelease: z.number().int().positive().nullable(),
  observedAt: stamp,
  expiresAt: stamp,
  deliveredAt: stamp,
  generation: ref,
  panelArtifact: artifact.nullable(),
  complete: z.boolean(),
  changes: z.array(z.strictObject({ change: ref, revision })).max(128),
  instances: z
    .array(z.strictObject({ id: ref, revision, build: ref, artifact, configuration: hash }))
    .max(256),
  baseline: checkId.nullable(),
  check: checkId.nullable(),
  evidenceIds: z.array(hash).max(5),
});
type Sample = z.infer<typeof observation>;
type Verdict = DeliveryResult["verdict"];

function checks(d: AppDeps, project: string, q: DeploymentQuery, s: Sample): Verdict {
  const doc = documentOf(d, project);
  const target = doc.profile?.targets.find((t) => t.role === q.environment && t.accessRef === s.accessRef);
  if (!target || doc.manifests.find((m) => m.id === s.sourceId)?.commit !== q.expected.revision)
    return "unknown";
  const read = (id: string | null) =>
    id
      ? d.db
          .select()
          .from(siteChecks)
          .where(and(eq(siteChecks.projectName, project), eq(siteChecks.id, id)))
          .get()
      : undefined;
  const before = read(s.baseline),
    after = read(s.check);
  if (!before || !after || before.identity !== after.identity || !before.baseline || after.baseline)
    return "unknown";
  const latest = d.db
    .select({ id: siteChecks.id })
    .from(siteChecks)
    .where(and(eq(siteChecks.projectName, project), eq(siteChecks.identity, after.identity)))
    .orderBy(desc(siteChecks.createdAt), sql`rowid desc`)
    .get();
  const b = before.report,
    a = after.report;
  if (
    latest?.id !== a.id ||
    a.id !== s.check ||
    b.id !== s.baseline ||
    a.baseline !== b.id ||
    a.request.mode !== "diff" ||
    b.request.mode !== "baseline" ||
    [a, b].some(
      (r) =>
        r.project !== project ||
        r.request.branchId !== s.sourceId ||
        r.request.service !== q.service ||
        r.origin !== target.origin ||
        !r.complete,
    ) ||
    Date.parse(b.at) < Date.parse(s.projectCreatedAt) ||
    Date.parse(b.at) >= Date.parse(s.deliveredAt) ||
    Date.parse(a.at) < Date.parse(s.deliveredAt) ||
    Date.parse(a.at) > Date.parse(s.observedAt) ||
    a.commit !== q.expected.revision
  )
    return "unknown";
  if (!a.passed) return "fail";
  return "pass";
}

export function delivery(d: AppDeps, q: DeploymentQuery, row: ReviewRow): ReviewRow {
  const { project } = row,
    e = q.expected;
  const result: DeliveryResult = {
    verdict: "unknown",
    provenance: "unknown",
    configuration: "unknown",
    coverage: "unknown",
    acceptance: "unknown",
    panelReplay: "unknown",
    expectedInstances: e.instances,
    observedInstances: 0,
    divergent: [],
    evidenceIds: [],
  };
  const finish = (reason: string, s?: Sample): ReviewRow => ({
    ...row,
    proposal: undefined,
    delivery: result,
    reason,
    id: digest([row.id, q.expected, reason, s, result]),
    nextAction: result.verdict === "pass" ? "review_receipt" : "inspect_delivery",
    expiresAt: s
      ? new Date(Math.min(Date.parse(row.expiresAt), Date.parse(s.expiresAt))).toISOString()
      : row.expiresAt,
  });
  if (!project || row.state !== "verified") return finish(row.reason);
  const s = attestation(d, project, "delivery-" + q.serviceId + "-" + q.environment, observation);
  const current = d.db
    .select({
      created: services.createdAt,
      updated: services.updatedAt,
      uncertain: services.runtimeUncertain,
    })
    .from(services)
    .where(and(eq(services.projectName, project), eq(services.id, q.serviceId)))
    .get();
  const last = d.db
    .select({ n: serviceReleases.number, created: serviceReleases.createdAt })
    .from(serviceReleases)
    .where(eq(serviceReleases.serviceId, q.serviceId))
    .orderBy(desc(serviceReleases.number))
    .get();
  if (!s) return finish("delivery_unavailable");
  if (
    !current ||
    current.uncertain ||
    s.projectCreatedAt !== requireProject(d, project).createdAt.toISOString() ||
    s.sourceId !== row.sourceId ||
    s.environment !== q.environment ||
    s.serviceId !== row.serviceId ||
    s.accessRef !== row.accessRef ||
    s.serviceUpdatedAt !== current.updated.toISOString() ||
    s.panelRelease !== (last?.n ?? null) ||
    !fresh(s.observedAt, s.expiresAt, s.projectCreatedAt, d.now()) ||
    Date.parse(s.observedAt) < current.updated.getTime() ||
    Date.parse(s.deliveredAt) < current.created.getTime() ||
    Date.parse(s.deliveredAt) > Date.parse(s.observedAt) ||
    Date.parse(s.deliveredAt) < (last?.created.getTime() ?? Date.parse(s.projectCreatedAt))
  )
    return finish("stale_delivery");
  const list = s.instances;
  result.generation = s.generation;
  result.observedAt = s.observedAt;
  result.observedInstances = list.length;
  result.evidenceIds = [...new Set([s.baseline, s.check, ...s.evidenceIds].filter((x): x is string => !!x))];
  const covered =
    s.complete && list.length === e.instances && new Set(list.map((i) => i.id)).size === list.length;
  result.coverage = covered ? "pass" : s.complete && list.length !== e.instances ? "fail" : "unknown";
  const matching = s.changes.filter((m) => m.change === e.change);
  const mapped = !e.change || (matching.length === 1 && matching[0]?.revision === e.revision);
  const different = list.filter(
    (i) => i.revision !== e.revision || i.build !== e.build || i.artifact !== e.artifact,
  );
  result.divergent = different.map((i) => i.id).sort();
  result.provenance = different.length ? "fail" : covered && mapped ? "pass" : "unknown";
  result.configuration = list.some((i) => i.configuration !== e.configuration)
    ? "fail"
    : covered
      ? "pass"
      : "unknown";
  result.panelReplay = !s.panelArtifact
    ? "unknown"
    : list.some((i) => i.artifact !== s.panelArtifact)
      ? "fail"
      : covered
        ? "pass"
        : "unknown";
  result.acceptance = checks(d, project, q, s);
  const required =
    documentOf(d, project).profile?.targets.find(
      (t) => t.role === q.environment && t.accessRef === s.accessRef,
    )?.requiredEvidence ?? [];
  let until = Date.parse(s.expiresAt);
  for (const r of required) {
    const valid = s.evidenceIds.some((id) => {
      try {
        const proof = requireDecision(d, project, id);
        if (
          proof.rule !== r.rule ||
          proof.ruleVersion !== r.ruleVersion ||
          proof.target !== s.accessRef ||
          proof.environment !== q.environment ||
          proof.revision !== e.revision ||
          !proof.observedAt ||
          Date.parse(proof.observedAt) < Date.parse(s.deliveredAt) ||
          !proof.expiresAt
        )
          return false;
        until = Math.min(until, Date.parse(proof.expiresAt));
        return true;
      } catch {
        return false;
      }
    });
    if (!valid && result.acceptance !== "fail") result.acceptance = "unknown";
  }
  const all = [
    result.provenance,
    result.configuration,
    result.coverage,
    result.panelReplay,
    result.acceptance,
  ];
  result.verdict = all.includes("fail") ? "fail" : all.includes("unknown") ? "unknown" : "pass";
  const report = finish(
    result.verdict === "pass"
      ? "delivery_verified"
      : result.verdict === "fail"
        ? "delivery_mismatch"
        : "delivery_unproven",
    s,
  );
  report.expiresAt = new Date(Math.min(Date.parse(report.expiresAt), until)).toISOString();
  return report;
}
