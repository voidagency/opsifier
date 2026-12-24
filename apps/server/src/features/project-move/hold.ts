import { moveActionType } from "@opsifier/contract";
import type { MiddlewareHandler } from "hono";
import type { EnqueueInput } from "../../core/actions";
import type { AppDeps, AppEnv } from "../../core/context";
import { type AppError, conflict } from "../../core/errors";
import type { ServiceTarget } from "../services/service";
import { getSetting } from "../system/repo";
import { closedOn, findOpenMove, heldOn, isOnItsWay } from "./repo";

/** On a node: where its panel's last state left the projects and services it starts nothing in for now. */
export const HELD_SETTING = "link_held_projects";
/** On a node: the apps its panel lets no visitor into for now. */
export const CLOSED_SETTING = "link_closed_services";

const PROJECT_PATH = /^\/api\/v1\/projects\/([^/]+)(?:\/|$)/;

export const projectMoving = (project: string): AppError =>
  conflict(
    "project_moving",
    `${project} is moving to another server, so nothing can be changed in it. Try again once it has moved.`,
    undefined,
    { project },
  );

type HoldingDeps = Pick<AppDeps, "config" | "db">;

function toldBy(deps: HoldingDeps, setting: string): string[] {
  const stored = getSetting(deps.db, setting);
  return Array.isArray(stored) ? stored.filter((name) => typeof name === "string") : [];
}

/** Something about a project as a whole waits for each of its services. */
function isHeld(deps: HoldingDeps, project: string, service: string | undefined): boolean {
  const held = deps.config.link === null ? heldOn(deps.db, null) : toldBy(deps, HELD_SETTING);
  return held.some(
    (name) =>
      name === project ||
      (service === undefined ? name.startsWith(`${project}/`) : name === `${project}/${service}`),
  );
}

/** The apps of this server that a move lets no visitor into for now, as `project/service`. */
export const closedHere = (deps: HoldingDeps): string[] =>
  deps.config.link === null ? closedOn(deps.db, null) : toldBy(deps, CLOSED_SETTING);

export const isClosed = (deps: HoldingDeps, { projectName, serviceName }: ServiceTarget): boolean =>
  closedHere(deps).includes(`${projectName}/${serviceName}`);

/**
 * Keeps this server from starting anything in a project that is moving, whoever or whatever asks: a
 * schedule, a push, or somebody who was looking at the page. The move itself is not held by it.
 */
export function holdMovingProjects(deps: Pick<AppDeps, "actions" | "config" | "db">): void {
  deps.actions.refuseWith(
    ({ type, projectName, serviceName }: Pick<EnqueueInput, "type" | "projectName" | "serviceName">) =>
      projectName !== undefined && type !== moveActionType && isHeld(deps, projectName, serviceName)
        ? projectMoving(projectName)
        : null,
  );
}

/** Refuses every change to a project whose data is being copied, before it is sent anywhere. */
export function refuseWhileMoving(deps: Pick<AppDeps, "db">): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const project = PROJECT_PATH.exec(c.req.path)?.[1];
    if (project !== undefined && c.req.method !== "GET" && c.req.method !== "HEAD") {
      const move = findOpenMove(deps.db, project);
      if (move !== undefined && isOnItsWay(move)) {
        throw projectMoving(project);
      }
    }
    await next();
  };
}
