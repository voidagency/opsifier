import { createRoute } from "@hono/zod-openapi";
import {
  type PanelProfile,
  type ProfileDocument,
  panelProfile,
  profileDocument,
  projectManifest,
  projectPath,
  validatedManifest,
} from "@opsifier/contract";
import { parseProfileFile } from "@opsifier/contract/profile-files";
import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { requirePrincipal } from "../../core/auth";
import type { AppDeps, Feature } from "../../core/context";
import { projectManifests, projectProfiles } from "../../core/db/schema";
import { badRequest } from "../../core/errors";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { branchManifest, sourceOf, sources } from "../dependency-watch/service";
import { requireProject } from "../services/service";

export function documentOf(deps: AppDeps, project: string): ProfileDocument {
  requireProject(deps, project);
  const saved = deps.db.select().from(projectProfiles).where(eq(projectProfiles.projectName, project)).get();
  const branches = sources(deps, project).map((s) => ({ ...s.spec, id: s.id }));
  const manifests = deps.db
    .select()
    .from(projectManifests)
    .where(
      inArray(
        projectManifests.sourceId,
        branches.map((b) => b.id),
      ),
    )
    .all()
    .map((r) => r.validated);
  const missing: string[] = [];
  if (!saved) missing.push("profile");
  for (const id of saved?.profile.branches ?? []) {
    const branch = branches.find((b) => b.id === id);
    if (!branch || Date.parse(branch.expiresAt) <= deps.now()) missing.push(`branches.${id}`);
    const manifest = manifests.find((m) => m.id === id);
    if (!manifest) missing.push(`manifests.${id}`);
    else if (JSON.stringify(branch?.roots) !== JSON.stringify(manifest.manifest.roots))
      missing.push(`roots.${id}`);
  }
  return {
    projectName: project,
    branches,
    profile: saved?.profile ?? null,
    updatedAt: saved?.updatedAt.toISOString() ?? null,
    manifests,
    missing,
  };
}
export function saveProfile(deps: AppDeps, project: string, profile: PanelProfile, actorEmail?: string) {
  requireProject(deps, project);
  for (const id of profile.branches) {
    const source = sourceOf(deps, project, id);
    if (Date.parse(source.spec.expiresAt) <= deps.now())
      throw badRequest("expired", "Renew the read grant before saving.");
  }
  if (Date.parse(profile.decidedOn) > deps.now())
    throw badRequest("future_decision", "Choose a decision already taken.");
  const row = { profile, projectName: project, updatedAt: new Date(deps.now()) };
  deps.db
    .insert(projectProfiles)
    .values(row)
    .onConflictDoUpdate({ target: projectProfiles.projectName, set: row })
    .run();
  deps.actions.record({
    type: "project.profile",
    title: `Save profile of ${project} (${profile.autonomy}, ${profile.merge})`,
    projectName: project,
    actorEmail,
  });
  return documentOf(deps, project);
}
const validating = new WeakMap<AppDeps, Map<string, AbortController>>();
export async function refreshManifest(
  deps: AppDeps,
  project: string,
  id: string,
  actorEmail?: string,
  request: typeof fetch = fetch,
) {
  sourceOf(deps, project, id);
  const pending = validating.get(deps) ?? new Map<string, AbortController>();
  validating.set(deps, pending);
  const controller = new AbortController();
  pending.get(id)?.abort();
  pending.set(id, controller);
  try {
    const { raw, commit } = await branchManifest(deps, project, id, request, controller);
    controller.signal.throwIfAborted();
    const manifest = projectManifest.parse(parseProfileFile(raw));
    const validated = { id, commit, manifest };
    deps.db
      .insert(projectManifests)
      .values({ sourceId: id, validated })
      .onConflictDoUpdate({ target: projectManifests.sourceId, set: { validated } })
      .run();
    deps.actions.record({
      type: "project.manifest",
      title: `Validate .opsifier.yml of ${project} at ${commit}`,
      projectName: project,
      actorEmail,
    });
    return validated;
  } catch {
    // A previous valid manifest cannot stand in for one that was refused.
    if (pending.get(id) === controller)
      deps.db.delete(projectManifests).where(eq(projectManifests.sourceId, id)).run();
    throw badRequest("invalid_manifest", "The branch could not be read or .opsifier.yml was refused.");
  } finally {
    if (pending.get(id) === controller) pending.delete(id);
  }
}
const tags = ["Project profile"];
const path = "/api/v1/projects/{project}/profile";
const errors = {
  400: errorResponse("Invalid profile or manifest."),
  401: errorResponse("Sign in first."),
  403: errorResponse("Administrators only."),
  404: errorResponse("Missing project or branch."),
};
const responses = {
  200: jsonResponse(profileDocument, "Panel settings and validated manifests."),
  ...errors,
};
const get = createRoute({ method: "get", path, tags, request: { params: projectPath }, responses });
const set = createRoute({
  method: "put",
  path,
  tags,
  request: { params: projectPath, body: jsonBody(panelProfile) },
  responses,
});
const refresh = createRoute({
  method: "post",
  path: `${path}/manifests/{id}`,
  tags,
  request: { params: projectPath.extend({ id: z.string().max(64) }) },
  responses: { 200: jsonResponse(validatedManifest, "Validated branch manifest."), ...errors },
});
const actor = (p: ReturnType<typeof requirePrincipal>) => (p.kind === "session" ? p.user.email : undefined);
export const feature: Feature = {
  register(app, deps) {
    app.openapi(get, (c) => c.json(documentOf(deps, c.req.valid("param").project), 200));
    app.openapi(set, (c) =>
      c.json(
        saveProfile(deps, c.req.valid("param").project, c.req.valid("json"), actor(requirePrincipal(c))),
        200,
      ),
    );
    app.openapi(refresh, async (c) => {
      const { project, id } = c.req.valid("param");
      return c.json(await refreshManifest(deps, project, id, actor(requirePrincipal(c))), 200);
    });
  },
};
