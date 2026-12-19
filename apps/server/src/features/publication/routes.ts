import { createRoute } from "@hono/zod-openapi";
import {
  type GrantRequest,
  grantRequest,
  type PublicationState,
  projectPath,
  publicationGrant,
  publicationProvider,
  publicationState,
} from "@opsifier/contract";
import { eq, inArray } from "drizzle-orm";
import { requirePrincipal } from "../../core/auth";
import type { AppDeps, Feature } from "../../core/context";
import { publicationGrants as grants, publicationPulls as pulls } from "../../core/db/schema";
import { badRequest } from "../../core/errors";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { sourceOf } from "../dependency-watch/service";
import { documentOf } from "../project-profile/routes";
import { attachStep } from "../scenarios/driver";
import { watchId } from "../security-watch/keys";
import { cancel, publish, purpose } from "./service";

export function state(d: AppDeps, project: string): PublicationState {
  const doc = documentOf(d, project);
  return {
    merge: doc.profile?.merge ?? null,
    grants: d.db
      .select({ spec: grants.spec })
      .from(grants)
      .where(
        inArray(
          grants.sourceId,
          doc.branches.map((b) => b.id),
        ),
      )
      .all()
      .map((r) => r.spec),
    pulls: d.db
      .select()
      .from(pulls)
      .where(eq(pulls.projectName, project))
      .all()
      .map((r) => r.record)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 50),
  };
}
export function grant(d: AppDeps, project: string, body: GrantRequest, actorEmail?: string) {
  const { username, credential, ...spec } = body;
  const source = sourceOf(d, project, spec.sourceId);
  const end = Date.parse(spec.expiresAt);
  if (
    !publicationProvider.safeParse(source.spec.provider).success ||
    (source.spec.provider === "github") !== (spec.kind === "github-installation") ||
    !!username !== (spec.kind === "bitbucket-account") ||
    end <= d.now() ||
    end > d.now() + 365 * 86400000 ||
    end > Date.parse(source.spec.expiresAt)
  )
    throw badRequest("invalid_grant", "Check the account and expiry of the branch grant.");
  const nonce = watchId();
  const sealed = d.secrets.seal(
    JSON.stringify({ username, credential }),
    purpose(project, source.identity, spec, nonce),
  );
  const row = { sourceId: spec.sourceId, spec, sealed, nonce };
  cancel(d, spec.sourceId);
  d.db.insert(grants).values(row).onConflictDoUpdate({ target: grants.sourceId, set: row }).run();
  d.actions.record({
    type: "publication.grant",
    projectName: project,
    title: "Grant publication " + spec.sourceId + " until " + spec.expiresAt,
    actorEmail,
  });
  return state(d, project);
}
const path = "/api/v1/projects/{project}/publication";
const tags = ["Publication"];
const responses = {
  200: jsonResponse(publicationState, "Publication permissions and pull requests."),
  400: errorResponse("Invalid grant."),
  401: errorResponse("Sign in."),
  403: errorResponse("Administrators only."),
  404: errorResponse("Unknown project or source."),
};
const read = createRoute({ method: "get", path, tags, request: { params: projectPath }, responses });
const put = createRoute({
  method: "put",
  path,
  tags,
  request: { params: projectPath, body: jsonBody(grantRequest) },
  responses,
});
const remove = createRoute({
  method: "delete",
  path: (path + "/{id}") as "/api/v1/projects/{project}/publication/{id}",
  tags,
  request: { params: projectPath.extend({ id: publicationGrant.shape.sourceId }) },
  responses,
});
const actor = (p: ReturnType<typeof requirePrincipal>) => (p.kind === "session" ? p.user.email : undefined);
export const feature: Feature = {
  register(app, d) {
    attachStep("publish", publish);
    app.openapi(read, (c) => c.json(state(d, c.req.valid("param").project), 200));
    app.openapi(put, (c) =>
      c.json(grant(d, c.req.valid("param").project, c.req.valid("json"), actor(requirePrincipal(c))), 200),
    );
    app.openapi(remove, (c) => {
      const { project, id } = c.req.valid("param");
      sourceOf(d, project, id);
      cancel(d, id);
      d.db.delete(grants).where(eq(grants.sourceId, id)).run();
      d.actions.record({
        type: "publication.revoke",
        projectName: project,
        title: "Revoke publication " + id,
        actorEmail: actor(requirePrincipal(c)),
      });
      return c.json(state(d, project), 200);
    });
  },
};
