import { type PublicationGrant, type PullRecord, publicationProvider } from "@opsifier/contract";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { publicationGrants as grants, publicationPulls as pulls } from "../../core/db/schema";
import { registerBranchUse, sourceOf } from "../dependency-watch/service";
import { emit } from "../events/outbox";
import { getAddressState } from "../opsifier-address/service";
import { documentOf } from "../project-profile/routes";
import { type Driver, getRun, hash, policy, type Result } from "../scenarios/engine";
import { findDependencyRecords } from "../service-tabs/box-dependencies/repo";
import { capture } from "./files";
import { eligible, inWindow, mergeGreen, propose, transport } from "./hosts";

export const purpose = (project: string, identity: string, spec: PublicationGrant, nonce: string) =>
  "publication:" + hash(JSON.stringify([project, identity, spec, nonce]));
const active = new WeakMap<AppDeps, Map<string, AbortController>>();
export function cancel(d: AppDeps, id: string) {
  active.get(d)?.get(id)?.abort();
}
export const publish: Driver = async (d, r, step): Promise<Result> => {
  const { branchId, service, advisory, update } = r.input,
    project = r.project;
  const refuse = { state: "review" } as const;
  if (!advisory || !update || d.tools.kind === "fake") return refuse;
  const find = () => d.db.select().from(grants).where(eq(grants.sourceId, branchId)).get();
  const row = find(),
    source = sourceOf(d, project, branchId);
  if (!row) return refuse;
  const { repository, branch: base } = source.spec;
  const host = publicationProvider.safeParse(source.spec.provider);
  if (!host.success) return refuse;
  const provider = host.data;
  const grant = row.spec;
  const branch =
    grant.prefixes[0]?.slice(0, -1) + "opsifier-" + hash(JSON.stringify([project, advisory])).slice(0, 20);
  const before = d.db
    .select()
    .from(pulls)
    .where(and(eq(pulls.projectName, project), eq(pulls.advisory, advisory)))
    .get()?.record;
  const saved = (record: PullRecord) =>
    d.db
      .insert(pulls)
      .values({ projectName: project, advisory, record })
      .onConflictDoUpdate({ target: [pulls.projectName, pulls.advisory], set: { record } })
      .run();
  const success = (type: string) => r.steps.find((v) => v.type === type && v.status === "succeeded");
  const last = success("update"),
    checks = success("checks"),
    script = success("script");
  const approved = success("approval")?.evidence.approve === true;
  const data = findDependencyRecords(d.db, { projectName: project, serviceName: service }).lastUpdate;
  if (
    !approved ||
    !checks ||
    !last ||
    !data ||
    data.actionId !== last.actionId ||
    hash(JSON.stringify(data)) !== last.evidence.digest ||
    data.results.some(
      (c) =>
        c.outcome !== "updated" ||
        c.review?.length ||
        c.brokenPatches.length ||
        !/^v?\d+\.\d+\.\d+$/.test(c.from) ||
        !/^v?\d+\.\d+\.\d+$/.test(c.to),
    ) ||
    !update.packages.every((p) => data.results.some((c) => c.name === p.name && c.to === p.version))
  )
    return refuse;
  const { files, digest } = await capture(d, r);
  if (digest !== last.evidence.files) return refuse;
  const manifest = documentOf(d, project).manifests.find((m) => m.id === branchId)?.manifest;
  if (!manifest) return refuse;
  const tests =
    script?.evidence.script === hash(manifest.tests.join(" && ")) &&
    (!manifest.playwright || checks.evidence.playwright === true) &&
    (!manifest.critical || checks.evidence.critical === true);
  const profile = policy(d, project, r.input).profile;
  const panel = (await getAddressState(d)).panelUrl;
  if (!panel) return refuse;
  const link = panel + "/api/v1/projects/" + project + "/executions/" + r.id + "/evidence";
  const description = [
    "Security advisory: " + advisory,
    ...data.results.map((v) => "- " + v.name + ": " + v.from + " → " + v.to),
    "Tests: " + (tests ? "passed" : "manual verification required"),
    "HTTP checks: " + checks.status,
    "[Evidence](" + link + ")",
  ].join("\n\n");
  const auth = z
    .object({ credential: z.string(), username: z.string().optional() })
    .parse(JSON.parse(d.secrets.unseal(row.sealed, purpose(project, source.identity, grant, row.nonce))));
  const header = auth.username
    ? "Basic " + Buffer.from(auth.username + ":" + auth.credential).toString("base64")
    : "Bearer " + auth.credential;
  const controller = new AbortController(),
    list = active.get(d) ?? new Map<string, AbortController>();
  if (list.has(branchId)) return refuse;
  active.set(d, list);
  list.set(branchId, controller);
  const release = registerBranchUse(d, branchId, controller);
  const guard = () => {
    const remaining = Math.min(Date.parse(grant.expiresAt), Date.parse(step.deadline ?? "")) - d.now();
    if (
      !(remaining > 0) ||
      find()?.nonce !== row.nonce ||
      policy(d, project, r.input).hash !== r.policyHash ||
      getRun(d, project, r.id).state !== "running"
    )
      throw Error();
    return AbortSignal.any([controller.signal, AbortSignal.timeout(Math.min(30000, remaining))]);
  };
  try {
    guard();
    const api = transport(provider, repository, header, guard);
    d.actions.record({
      type: "publication.use",
      projectName: project,
      title: "Use " + branchId + " for " + r.id + " on " + branch,
    });
    const record =
      before?.runId === r.id
        ? before
        : await propose(api, {
            project,
            sourceId: branchId,
            provider,
            repository,
            base,
            advisory,
            grant,
            description,
            files,
            branch,
            commit: r.commit,
            runId: r.id,
            now: d.now,
            prior: before,
          });
    saved(record);
    const eventData = {
      reference: String(record.id),
      run: r.id,
      advisory,
      pull:
        (provider === "github" ? "https://github.com/" : "https://bitbucket.org/") +
        repository +
        (provider === "github" ? "/pull/" : "/pull-requests/") +
        record.id,
    };
    if (record.id !== before?.id) emit(d, "pr.opened", project, service, eventData);
    if (
      record.state === "open" &&
      record.branch === branch &&
      inWindow(profile, new Date(d.now())) &&
      eligible(profile, {
        approved,
        security: true,
        tests,
        checks: checks.evidence.candidate === digest,
        changes: data.results,
        ci: true,
      })
    ) {
      const status = await mergeGreen(async (path, method, body, missing) => {
        if (method === "PUT" && !inWindow(profile, new Date(d.now()))) throw Error();
        return api(path, method, body, missing);
      }, record);
      if (status === "waiting") return { state: "running", evidence: { pull: record.id, head: record.head } };
      if (status === "merged") {
        record.state = "merged";
        record.updatedAt = new Date(d.now()).toISOString();
        saved(record);
        emit(d, "pr.merged", project, service, eventData);
      } else if (status === "failed") return { state: "review", evidence: { pull: record.id, ci: "failed" } };
    }
    return { state: "done", evidence: { pull: record.id, head: record.head, state: record.state } };
  } finally {
    release();
    list.delete(branchId);
  }
};
