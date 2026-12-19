import { createRoute } from "@hono/zod-openapi";
import {
  projectPath,
  scenarioArchive,
  scenarioDecision,
  scenarioList,
  scenarioRun,
  startScenario,
} from "@opsifier/contract";
import { z } from "zod";
import { requirePrincipal } from "../../core/auth";
import type { AppDeps, Feature } from "../../core/context";
import { forbidden } from "../../core/errors";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { requestAccess } from "../access/guard";
import { drive } from "./driver";
import { archive, control, createRun, decide, getRun, runs, tick } from "./engine";

const tags = ["Maintenance executions"];
const base = "/api/v1/projects/{project}/executions";
const detail = `${base}/{id}` as const;
const params = projectPath.extend({ id: z.string().max(64) });
const errors = {
  400: errorResponse("Invalid input."),
  401: errorResponse("Sign in."),
  403: errorResponse("Not authorised."),
  404: errorResponse("Project or execution not found."),
  409: errorResponse("Execution state conflict."),
};
const responses = { 200: jsonResponse(scenarioRun, "Execution and step evidence."), ...errors };
const list = createRoute({
  method: "get",
  path: base,
  tags,
  request: { params: projectPath },
  responses: { 200: jsonResponse(scenarioList, "Recent executions."), ...errors },
});
const start = createRoute({
  method: "post",
  path: base,
  tags,
  request: { params: projectPath, body: jsonBody(startScenario) },
  responses: { 202: responses[200], ...errors },
});
const show = createRoute({ method: "get", path: detail, tags, request: { params }, responses });
const decision = createRoute({
  method: "post",
  path: `${detail}/decision`,
  tags,
  request: { params, body: jsonBody(scenarioDecision) },
  responses,
});
const change = createRoute({
  method: "post",
  path: `${detail}/control`,
  tags,
  request: { params, body: jsonBody(z.strictObject({ mode: z.enum(["resume", "abandon"]) })) },
  responses,
});
const exportRun = createRoute({
  method: "get",
  path: `${detail}/evidence`,
  tags,
  request: { params },
  responses: { 200: jsonResponse(scenarioArchive, "Gzip archive and JSON Lines."), ...errors },
});
const actor = (p: ReturnType<typeof requirePrincipal>) => {
  if (p.kind !== "session") throw forbidden("session_required", "Sign in as a person.");
  return p.user.email;
};
const workers = new WeakMap<AppDeps, { timer: NodeJS.Timeout; active?: Promise<void> }>();
export const feature: Feature = {
  ready(deps) {
    const worker: { timer: NodeJS.Timeout; active?: Promise<void> } = {
      timer: setInterval(() => {
        if (worker.active) return;
        worker.active = tick(deps, drive)
          .catch(() => {
            deps.logger.warn("Execution tick failed.");
          })
          .finally(() => {
            delete worker.active;
          });
      }, 3000),
    };
    worker.timer.unref();
    workers.set(deps, worker);
  },
  async shutdown(deps) {
    const worker = workers.get(deps);
    if (worker) {
      clearInterval(worker.timer);
      await worker.active;
      workers.delete(deps);
    }
  },
  register(app, d) {
    app.openapi(list, (c) => c.json({ items: runs(d, c.req.valid("param").project) }, 200));
    app.openapi(start, (c) =>
      c.json(
        createRun(d, c.req.valid("param").project, c.req.valid("json"), actor(requirePrincipal(c))),
        202,
      ),
    );
    app.openapi(show, (c) => {
      const { project, id } = c.req.valid("param");
      return c.json(getRun(d, project, id), 200);
    });
    app.openapi(decision, (c) => {
      const { project, id } = c.req.valid("param");
      const { approve, comment } = c.req.valid("json");
      return c.json(decide(d, getRun(d, project, id), requestAccess(d, c), approve, comment), 200);
    });
    app.openapi(change, (c) => {
      const { project, id } = c.req.valid("param");
      return c.json(
        control(d, getRun(d, project, id), c.req.valid("json").mode, actor(requirePrincipal(c))),
        200,
      );
    });
    app.openapi(exportRun, (c) => {
      const { project, id } = c.req.valid("param");
      return c.json(archive(getRun(d, project, id)), 200);
    });
  },
};
