import {
  type LinkRequest,
  panelProfile,
  type ReviewRow,
  maintenanceRef as ref,
  type TargetQuery,
} from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { projectProfiles, projects, services, trackedSources } from "../../core/db/schema";
import { conflict } from "../../core/errors";
import { assertProgramMayChange } from "../pipeline/barrier";
import { documentOf, saveProfile } from "../project-profile/routes";
import { rules } from "./decisions";
import { preparation } from "./preparation";
import { attestation, digest, inspectPreview } from "./preview";

const bindings = z.strictObject({
  projectCreatedAt: z.iso.datetime(),
  observedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  links: z
    .array(
      z.strictObject({
        serviceId: z.uuid(),
        sourceId: ref,
        accessRef: ref,
        environment: z.enum(["production", "staging"]),
      }),
    )
    .max(128),
});
export function fresh(start: string, end: string, created: string, now: number) {
  const from = Date.parse(start),
    until = Date.parse(end);
  return from >= Date.parse(created) && from <= now && now < until && until - from <= 86400000;
}
// A request-local snapshot. Never read a service spec, a release snapshot or a Git credential.
export function resolver(d: AppDeps, actor: string) {
  const branches = d.db
    .select({ id: trackedSources.id, project: trackedSources.projectName, spec: trackedSources.spec })
    .from(trackedSources)
    .all();
  const inventory = d.db
    .select({ id: services.id, project: services.projectName, name: services.name })
    .from(services)
    .all();
  const byService = new Map(inventory.map((s) => [s.project + "/" + s.name, s]));
  const created = new Map(
    d.db
      .select({ name: projects.name, created: projects.createdAt })
      .from(projects)
      .all()
      .map((p) => [p.name, p.created.toISOString()]),
  );
  const owners = d.db
    .select({ project: projectProfiles.projectName, profile: projectProfiles.profile })
    .from(projectProfiles)
    .all();
  function load(project: string) {
    const doc = documentOf(d, project);
    const configured = rules(d, project);
    const plan = inspectPreview(d, project, actor);
    return {
      doc,
      configured,
      plan,
      guide: preparation(plan, configured),
      file: attestation(d, project, "bindings", bindings),
    };
  }
  const cache = new Map<string, ReturnType<typeof load>>();
  return (row: TargetQuery, deadline = d.now() + 300000): ReviewRow => {
    const now = d.now(),
      observedAt = new Date(now).toISOString();
    const candidates = branches
      .filter(
        (b) =>
          b.spec.provider === row.provider &&
          b.spec.repository === row.repository &&
          b.spec.branch === row.branch &&
          b.spec.role === row.role &&
          (!row.sourceId || b.id === row.sourceId),
      )
      .flatMap((b) => {
        const s = byService.get(b.project + "/" + row.service);
        return s && (!row.serviceId || row.serviceId === s.id) ? [{ b, s }] : [];
      });
    const candidate = candidates.length === 1 ? candidates[0] : undefined;
    const project = candidate?.b.project ?? null,
      serviceId = candidate?.s.id ?? null,
      sourceId = candidate?.b.id ?? null;
    const base = { ref: row.ref, project, serviceId, sourceId, observedAt, canExecute: false as const };
    const id = digest([row, project, serviceId, sourceId, project && created.get(project)]);
    const expiresAt = new Date(deadline).toISOString();
    if (!candidate || !project) {
      const many = candidates.length > 1;
      return {
        ...base,
        id,
        expiresAt,
        state: many ? "ambiguous" : "absent",
        reason: many ? "multiple_targets" : "no_target",
        role: "administrator",
        missing: ["identity"],
        nextAction: many ? "select_stable_ids" : "check_inventory",
      };
    }
    const context = cache.get(project) ?? load(project);
    cache.set(project, context);
    const { doc, configured, plan, guide, file } = context;
    const profile = doc.profile;
    const missing = [...doc.missing];
    const links =
      file?.links.filter(
        (l) => l.serviceId === serviceId && l.sourceId === sourceId && l.environment === row.environment,
      ) ?? [];
    const targets =
      profile?.targets.filter((t) => t.role === row.environment && t.accessRef === links[0]?.accessRef) ?? [];
    const bound =
      file &&
      file.projectCreatedAt === created.get(project) &&
      fresh(file.observedAt, file.expiresAt, file.projectCreatedAt, now) &&
      links.length === 1 &&
      targets.length === 1;
    const ambiguous =
      links.length > 1 ||
      targets.length > 1 ||
      owners.some((o) => o.project !== project && o.profile.trackerProjects.includes(row.trackerProject));
    if (!bound) missing.push("operator_binding");
    if (!sourceId || !profile?.branches.includes(sourceId)) missing.push("profile_branch");
    const validUntil = Date.parse(candidate.b.spec.expiresAt);
    if (validUntil <= now) missing.push("read_grant");
    const linked = profile?.trackerProjects.includes(row.trackerProject);
    if (!linked) missing.push("tracker_project");
    if (guide.state === "blocked") missing.push(guide.reason);
    const required = targets[0]?.requiredEvidence ?? [];
    if (
      !configured.some((r) => r.environment === row.environment && r.target === links[0]?.accessRef) ||
      required.some(
        (e) =>
          !configured.some(
            (r) =>
              r.id === e.rule &&
              r.ruleVersion === e.ruleVersion &&
              r.environment === row.environment &&
              r.target === links[0]?.accessRef,
          ),
      )
    )
      missing.push("environment_rules");
    const limit = Math.min(
      deadline,
      ...[validUntil, Date.parse(file?.expiresAt ?? ""), Date.parse(plan.expiresAt ?? "")].filter(
        (t) => t > now,
      ),
    );
    const until = new Date(limit).toISOString();
    const eligible =
      bound &&
      !ambiguous &&
      !linked &&
      profile &&
      sourceId &&
      profile.branches.includes(sourceId) &&
      !doc.missing.length &&
      validUntil > now &&
      panelProfile.safeParse({
        ...profile,
        trackerProjects: [...profile.trackerProjects, row.trackerProject],
      }).success;
    const proposal = eligible
      ? { addTrackerProject: row.trackerProject, confirm: digest([actor, id, doc, file, until]) }
      : undefined;
    const reason = ambiguous ? "conflicting_identity" : (missing[0] ?? "target_verified");
    const operator =
      reason === "operator_binding" || reason === "environment_rules" || reason === guide.reason;
    return {
      ...base,
      id,
      expiresAt: until,
      accessRef: bound ? links[0]?.accessRef : undefined,
      preparation: guide,
      proposal,
      missing,
      state: ambiguous ? "ambiguous" : missing.length ? "incomplete" : "verified",
      reason,
      role: operator ? "server_operator" : "administrator",
      nextAction: ambiguous
        ? "resolve_conflict"
        : proposal
          ? "review_diff"
          : reason === guide.reason
            ? guide.nextAction
            : missing.length
              ? "complete_configuration"
              : "review_evidence",
    };
  };
}
export function applyLink(d: AppDeps, actor: string, email: string, body: LinkRequest) {
  const deadline = Date.parse(body.expiresAt);
  const result = resolver(d, actor)(body.row, deadline);
  const project = result.project;
  if (
    !project ||
    deadline <= d.now() ||
    deadline > d.now() + 300000 ||
    result.proposal?.confirm !== body.confirm
  )
    throw conflict("stale_review", "Review the current target and diff again.");
  const profile = documentOf(d, project).profile;
  if (!profile) throw conflict("missing_profile", "Create a profile first.");
  assertProgramMayChange(d, { projectName: project, serviceName: null });
  saveProfile(
    d,
    project,
    panelProfile.parse({
      ...profile,
      trackerProjects: [...profile.trackerProjects, body.row.trackerProject],
    }),
    email,
  );
  return resolver(d, actor)(body.row);
}
