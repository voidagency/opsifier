import { createRoute } from "@hono/zod-openapi";
import {
  checkedDeployActionType,
  deployActionType,
  type EventKind,
  eventState,
  evidenceCategory,
  evidencePage,
  evidenceRetention,
  projectPath,
  subscriptionInput,
} from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { requirePrincipal } from "../../core/auth";
import type { AppDeps, Feature } from "../../core/context";
import { siteChecks } from "../../core/db/schema";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { CHECK_ACTION_TYPE } from "../service-tabs/box-dependencies/service";
import { SCRIPT_ACTION_TYPE } from "../service-tabs/scripts/run";
import { SCAN_ACTION_TYPE } from "../service-tabs/vulnerabilities/service";
import { requireProject } from "../services/service";
import { deliveries, drain, emit, resend, stop, subscribe, subscriptions, unsubscribe } from "./outbox";
import { configure, evidence, prune, retention } from "./retention";

const path = "/api/v1/projects/{project}/events",
  tags = ["Maintenance events"];
const errors = {
  400: errorResponse("Invalid event settings."),
  401: errorResponse("Sign in."),
  403: errorResponse("Administrator session required."),
  404: errorResponse("Not found."),
  409: errorResponse("Delivery conflict."),
};
const responses = {
  200: jsonResponse(eventState, "Subscriptions, recent deliveries and server-wide retention."),
  ...errors,
};
const params = projectPath.extend({ id: z.string().regex(/^[a-zA-Z0-9]{1,64}$/) });
const list = createRoute({ method: "get", path, tags, request: { params: projectPath }, responses });
const add = createRoute({
  method: "post",
  path,
  tags,
  request: { params: projectPath, body: jsonBody(subscriptionInput) },
  responses,
});
const remove = createRoute({ method: "delete", path: `${path}/{id}`, tags, request: { params }, responses });
const retry = createRoute({
  method: "post",
  path: `${path}/deliveries/{id}/resend`,
  tags,
  request: { params },
  responses,
});
const keep = createRoute({
  method: "put",
  path: `${path}/server-retention`,
  tags,
  request: { params: projectPath, body: jsonBody(evidenceRetention) },
  responses,
});
const download = createRoute({
  method: "get",
  path: `${path}/evidence/{category}`,
  tags,
  request: {
    params: projectPath.extend({ category: evidenceCategory }),
    query: z.object({ after: z.coerce.number().int().nonnegative().optional() }),
  },
  responses: { 200: jsonResponse(evidencePage, "JSON Lines with the next cursor."), ...errors },
});
function state(d: AppDeps, project: string) {
  requireProject(d, project);
  return {
    subscriptions: subscriptions(d, project),
    deliveries: deliveries(d, project),
    retention: retention(d),
  };
}
const failed: Partial<Record<string, EventKind>> = {
  [SCAN_ACTION_TYPE]: "scan.failed",
  [CHECK_ACTION_TYPE]: "deps.check.failed",
  [SCRIPT_ACTION_TYPE]: "script.failed",
};
const actor = (p: ReturnType<typeof requirePrincipal>) => (p.kind === "session" ? p.user.email : undefined);
const workers = new WeakMap<AppDeps, { timer: NodeJS.Timeout; dispose: () => void; job?: Promise<void> }>();
export const feature: Feature = {
  ready(d) {
    const dispose = d.actions.onFinished((row) => {
      if (!row.projectName) return;
      const project = row.projectName;
      const data = { reference: row.id, status: row.status };
      if (row.type === deployActionType || row.type === checkedDeployActionType)
        emit(d, "deploy.finished", project, row.serviceName, data);
      if (row.type === "checks.run") {
        const report = d.db.select().from(siteChecks).where(eq(siteChecks.id, row.id)).get()?.report;
        if (report?.request.mode !== "baseline")
          emit(
            d,
            report?.passed && row.status === "succeeded" ? "checks.passed" : "checks.failed",
            project,
            report?.request.service ?? null,
            { ...data, mode: report?.request.mode },
          );
      }
      const type = failed[row.type];
      if (type && row.status === "failed") emit(d, type, project, row.serviceName, data);
    });
    let last = -Infinity;
    const timer = setInterval(() => {
      const w = workers.get(d);
      if (!w || w.job) return;
      w.job = (async () => {
        if (d.now() - last > 3600000) {
          prune(d);
          last = d.now();
        }
        await drain(d);
      })()
        .catch(() => {
          d.logger.warn("Maintenance delivery worker failed.");
        })
        .finally(() => {
          delete w.job;
        });
    }, 2000);
    timer.unref();
    workers.set(d, { timer, dispose });
  },
  async shutdown(d) {
    const w = workers.get(d);
    if (w) {
      clearInterval(w.timer);
      w.dispose();
      stop(d);
      await w.job;
      workers.delete(d);
    }
  },
  register(app, d) {
    app.openapi(list, (c) => c.json(state(d, c.req.valid("param").project), 200));
    app.openapi(add, (c) => {
      const { project } = c.req.valid("param");
      subscribe(d, project, c.req.valid("json"), actor(requirePrincipal(c)));
      return c.json(state(d, project), 200);
    });
    app.openapi(remove, (c) => {
      const { project, id } = c.req.valid("param");
      unsubscribe(d, project, id, actor(requirePrincipal(c)));
      return c.json(state(d, project), 200);
    });
    app.openapi(retry, (c) => {
      const { project, id } = c.req.valid("param");
      resend(d, project, id, actor(requirePrincipal(c)));
      return c.json(state(d, project), 200);
    });
    app.openapi(keep, (c) => {
      const { project } = c.req.valid("param");
      requireProject(d, project);
      configure(d, c.req.valid("json"), actor(requirePrincipal(c)));
      return c.json(state(d, project), 200);
    });
    app.openapi(download, (c) => {
      const { project, category } = c.req.valid("param");
      return c.json(evidence(d, project, category, c.req.valid("query").after), 200);
    });
  },
};
