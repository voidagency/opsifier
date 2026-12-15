import { createRoute } from "@hono/zod-openapi";
import {
  capacityGateSettings,
  capacityGateState,
  projectPath,
  projectSummary,
  setProjectExpiryRequest,
} from "@opsifier/contract";
import { requirePrincipal } from "../../core/auth";
import type { AppDeps, Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { engineFor } from "../monitor/engine";
import {
  noteCapacityReading,
  capacityGateState as readCapacityGateState,
  saveCapacityGate,
} from "./capacity";
import { clearProjectExpiry, setProjectExpiry, sweepExpiries } from "./service";

const tags = ["Projects"];
const PATH = "/api/v1/projects/{project}/expiry";
const GATE_PATH = "/api/v1/server/capacity-gate";
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const forbidden = errorResponse("Only an administrator can do this.");
const missing = errorResponse("No such project.");

/** Removals and warnings go on at this pace. */
const SWEEP_INTERVAL_MS = 60_000;
/** The gate's figures. Fresh enough for a decision, rare enough to cost nothing. */
const SAMPLE_INTERVAL_MS = 30_000;

const setRoute = createRoute({
  method: "put",
  path: PATH,
  tags,
  description:
    "Makes the project ephemeral, or moves its date. On that date the panel removes its services, then the project, and with `deleteVolumes` the volumes they kept. Backups stay.",
  request: { params: projectPath, body: jsonBody(setProjectExpiryRequest) },
  responses: {
    200: jsonResponse(projectSummary, "The project with its new date."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
  },
});

const clearRoute = createRoute({
  method: "delete",
  path: PATH,
  tags,
  description: "Makes the project stay. Whatever a removal already took is not brought back.",
  request: { params: projectPath },
  responses: {
    200: jsonResponse(projectSummary, "The project, which now stays."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
    409: errorResponse("The project has no expiry date."),
  },
});

const getGateRoute = createRoute({
  method: "get",
  path: GATE_PATH,
  tags: ["Server"],
  description:
    "The limits above which ephemeral projects are held back, and the figures judged against them.",
  responses: {
    200: jsonResponse(capacityGateState, "The gate and what it reads."),
    401: denied,
    403: forbidden,
  },
});

const putGateRoute = createRoute({
  method: "put",
  path: GATE_PATH,
  tags: ["Server"],
  request: { body: jsonBody(capacityGateSettings) },
  responses: {
    200: jsonResponse(capacityGateState, "Saved. It applies to the next creation or deployment."),
    400: invalid,
    401: denied,
    403: forbidden,
  },
});

const actorEmailOf = (principal: ReturnType<typeof requirePrincipal>) =>
  principal.kind === "session" ? principal.user.email : undefined;

const timers = new WeakMap<AppDeps, NodeJS.Timeout[]>();

function startLoops(deps: AppDeps): void {
  let sweeping = false;
  const sweep = async () => {
    if (sweeping) {
      return;
    }
    sweeping = true;
    try {
      await sweepExpiries(deps);
    } catch (error) {
      deps.logger.warn({ err: error }, "Could not go through the ephemeral projects");
    } finally {
      sweeping = false;
    }
  };
  const sample = async () => {
    try {
      const metrics = await engineFor(deps).current();
      noteCapacityReading(deps, {
        at: deps.now(),
        memoryPercent: metrics.memory.percent,
        cpuPercent: metrics.cpu.percent,
        diskPercent: metrics.disk.percent,
      });
    } catch (error) {
      // No figure holds nothing back: an old one goes stale and stops counting.
      deps.logger.debug({ err: error }, "Could not read the server's load for the capacity gate");
    }
  };
  void sample();
  const list = [
    setInterval(() => void sweep(), SWEEP_INTERVAL_MS),
    setInterval(() => void sample(), SAMPLE_INTERVAL_MS),
  ];
  for (const timer of list) {
    timer.unref();
  }
  timers.set(deps, list);
}

export const feature: Feature = {
  ready(deps) {
    // Tests run a pass themselves, at the moment they choose.
    if (deps.config.environment !== "test") {
      startLoops(deps);
    }
  },

  shutdown(deps) {
    for (const timer of timers.get(deps) ?? []) {
      clearInterval(timer);
    }
    timers.delete(deps);
  },

  register(app, deps) {
    app.openapi(setRoute, async (c) =>
      c.json(
        await setProjectExpiry(
          deps,
          c.req.valid("param").project,
          c.req.valid("json"),
          actorEmailOf(requirePrincipal(c)),
        ),
        200,
      ),
    );

    app.openapi(clearRoute, async (c) =>
      c.json(
        await clearProjectExpiry(deps, c.req.valid("param").project, actorEmailOf(requirePrincipal(c))),
        200,
      ),
    );

    app.openapi(getGateRoute, (c) => c.json(readCapacityGateState(deps), 200));

    app.openapi(putGateRoute, (c) =>
      c.json(saveCapacityGate(deps, c.req.valid("json"), actorEmailOf(requirePrincipal(c))), 200),
    );
  },
};
