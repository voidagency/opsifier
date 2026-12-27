import { createRoute } from "@hono/zod-openapi";
import { actionEntry, attackWatch, attackWatchQuery, attackWatchRequest } from "@opsifier/contract";
import { toActionEntry } from "../../core/actions";
import { requirePrincipal } from "../../core/auth";
import type { Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { readAttackWatch, switchAttackWatch } from "./service";
import { attackWatchOf } from "./watch";

const PATH = "/api/v1/attack-watch";
const tags = ["Server"];
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const forbidden = errorResponse("Only an administrator can do this.");

const readRoute = createRoute({
  method: "get",
  path: PATH,
  tags,
  summary: "The attacks seen on this server",
  description:
    "What CrowdSec would have blocked, by address, if attacks are watched for. Nothing is blocked: a visitor is never kept out by this.",
  request: { query: attackWatchQuery },
  responses: {
    200: jsonResponse(attackWatch, "Whether attacks are watched for, and what was seen."),
    400: invalid,
    401: denied,
    403: forbidden,
  },
});

const switchRoute = createRoute({
  method: "put",
  path: PATH,
  tags,
  summary: "Start or stop watching for attacks",
  description:
    "Starting fetches CrowdSec and its rules, and runs it on this server. Stopping takes it away with everything it saw.",
  request: { body: jsonBody(attackWatchRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action that is doing the work."),
    400: invalid,
    401: denied,
    403: forbidden,
    409: errorResponse("It is already so, or is being changed at this moment."),
  },
});

/** What CrowdSec would block on each server, without blocking anything: see `docs/ATTACK_WATCH.md`. */
export const feature: Feature = {
  ready(deps) {
    if (deps.config.demo === null) {
      attackWatchOf(deps).boot();
    }
  },

  shutdown: (deps) => attackWatchOf(deps).shutdown(),

  register(app, deps) {
    app.openapi(readRoute, (c) => c.json(readAttackWatch(deps, c.req.valid("query").days), 200));

    app.openapi(switchRoute, (c) => {
      const principal = requirePrincipal(c);
      const actorEmail = principal.kind === "session" ? principal.user.email : undefined;
      return c.json(toActionEntry(switchAttackWatch(deps, c.req.valid("json").enabled, actorEmail)), 202);
    });
  },
};
