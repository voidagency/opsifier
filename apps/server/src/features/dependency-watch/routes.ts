import { createRoute } from "@hono/zod-openapi";
import {
  actionEntry,
  branchException,
  branchExceptions,
  branchHistory,
  createWatchExceptionRequest,
  inventoryMatches,
  inventoryQuery,
  projectPath,
  trackBranchRequest,
  trackedBranch,
  trackedBranches,
} from "@opsifier/contract";
import { z } from "zod";
import { toActionEntry } from "../../core/actions";
import { requirePrincipal } from "../../core/auth";
import type { Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { requireProject } from "../services/service";
import {
  auditBranch,
  endException,
  except,
  exceptions,
  history,
  inventory,
  sourceOf,
  sources,
  track,
  untrack,
  view,
} from "./service";

const base = "/api/v1/projects/{project}/tracked-branches";
const detail = `${base}/{id}` as const;
const tags = ["Tracked dependencies"];
const errors = {
  400: errorResponse("Invalid request."),
  401: errorResponse("Sign in first."),
  403: errorResponse("Access denied."),
  404: errorResponse("Project or branch not found."),
  409: errorResponse("Conflict."),
};
const params = projectPath.extend({ id: z.string().min(1).max(64) });
const actor = (p: ReturnType<typeof requirePrincipal>) => (p.kind === "session" ? p.user.email : undefined);
const list = createRoute({
  method: "get",
  path: base,
  tags,
  summary: "Tracked branches of a project",
  request: { params: projectPath },
  responses: { 200: jsonResponse(trackedBranches, "Branches and latest successful audits."), ...errors },
});
const add = createRoute({
  method: "post",
  path: base,
  tags,
  summary: "Grant a time-limited repository read",
  request: { params: projectPath, body: jsonBody(trackBranchRequest) },
  responses: { 201: jsonResponse(trackedBranch, "Tracked branch."), ...errors },
});
const remove = createRoute({
  method: "delete",
  path: detail,
  tags,
  summary: "Revoke the grant and remove this branch and its history",
  request: { params },
  responses: { 204: { description: "Removed." }, ...errors },
});
const check = createRoute({
  method: "post",
  path: `${detail}/audit`,
  tags,
  summary: "Audit the lockfiles at the head of a branch",
  request: { params },
  responses: { 202: jsonResponse(actionEntry, "Audit queued."), ...errors },
});
const referenceQuery = z.object({
  reference: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,64}$/)
    .optional(),
});
const results = createRoute({
  method: "get",
  path: `${detail}/history`,
  tags,
  summary: "Latest 400 changes on this branch or a retained audit by reference",
  request: { params, query: referenceQuery },
  responses: { 200: jsonResponse(branchHistory, "Audit differences."), ...errors },
});
const listEx = createRoute({
  method: "get",
  path: `${detail}/exceptions`,
  tags,
  summary: "Exceptions on branch findings",
  request: { params, query: referenceQuery },
  responses: { 200: jsonResponse(branchExceptions, "Active and expired exceptions."), ...errors },
});
const addEx = createRoute({
  method: "post",
  path: `${detail}/exceptions`,
  tags,
  summary: "Accept a branch finding until a date",
  request: { params, body: jsonBody(createWatchExceptionRequest) },
  responses: { 201: jsonResponse(branchExceptions, "Exceptions created."), ...errors },
});
const endEx = createRoute({
  method: "delete",
  path: `${detail}/exceptions/{exception}`,
  tags,
  summary: "End an exception",
  request: { params: params.extend({ exception: z.string().min(1).max(64) }) },
  responses: { 200: jsonResponse(branchException, "Exception ended."), ...errors },
});
const search = createRoute({
  method: "get",
  path: "/api/v1/inventory",
  tags,
  summary: "Find a package across projects",
  request: { query: inventoryQuery },
  responses: { 200: jsonResponse(inventoryMatches, "Matching versions on tracked branches."), ...errors },
});

export const feature: Feature = {
  register(app, deps) {
    app.openapi(list, (c) => {
      const { project } = c.req.valid("param");
      requireProject(deps, project);
      return c.json({ items: sources(deps, project).map(view) }, 200);
    });
    app.openapi(add, (c) =>
      c.json(track(deps, c.req.valid("param").project, c.req.valid("json"), actor(requirePrincipal(c))), 201),
    );
    app.openapi(remove, (c) => {
      const { project, id } = c.req.valid("param");
      untrack(deps, project, id, actor(requirePrincipal(c)));
      return c.body(null, 204);
    });
    app.openapi(check, (c) => {
      const { project, id } = c.req.valid("param");
      sourceOf(deps, project, id);
      const job = deps.actions.enqueue({
        type: "dependencies.audit",
        projectName: project,
        title: `Audit dependencies of ${project} (${id})`,
        actorEmail: actor(requirePrincipal(c)),
        run: async (ctx) => {
          await auditBranch(deps, project, id, ctx);
        },
      });
      return c.json(toActionEntry(job), 202);
    });
    app.openapi(results, (c) => {
      const { project, id } = c.req.valid("param");
      sourceOf(deps, project, id);
      return c.json({ items: history(deps, id, c.req.valid("query").reference) }, 200);
    });
    app.openapi(listEx, (c) => {
      const { project, id } = c.req.valid("param");
      sourceOf(deps, project, id);
      return c.json({ items: exceptions(deps, id, c.req.valid("query").reference) }, 200);
    });
    app.openapi(addEx, (c) => {
      const { project, id } = c.req.valid("param");
      return c.json(
        { items: except(deps, sourceOf(deps, project, id), c.req.valid("json"), actor(requirePrincipal(c))) },
        201,
      );
    });
    app.openapi(endEx, (c) => {
      const { project, id, exception } = c.req.valid("param");
      return c.json(
        endException(deps, sourceOf(deps, project, id), exception, actor(requirePrincipal(c))),
        200,
      );
    });
    app.openapi(search, (c) => {
      const { name, range, commit } = c.req.valid("query");
      return c.json({ items: inventory(deps, name, range, commit) }, 200);
    });
  },
};
