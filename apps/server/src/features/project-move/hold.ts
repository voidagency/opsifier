import { moveActionType } from "@opsifier/contract";
import type { MiddlewareHandler } from "hono";
import type { EnqueueInput } from "../../core/actions";
import type { AppDeps, AppEnv } from "../../core/context";
import { type AppError, conflict } from "../../core/errors";
import { getSetting } from "../system/repo";
import { findOpenMove, projectsHeldOn } from "./repo";

/** On a node: where its panel's last state left the projects it starts nothing in for now. */
export const HELD_SETTING = "link_held_projects";

const PROJECT_PATH = /^\/api\/v1\/projects\/([^/]+)(?:\/|$)/;

export const projectMoving = (project: string): AppError =>
  conflict(
    "project_moving",
    `${project} is moving to another server, so nothing can be changed in it. Try again once it has moved.`,
    undefined,
    { project },
  );

function isHeld(deps: Pick<AppDeps, "config" | "db">, project: string): boolean {
  if (deps.config.link === null) {
    return projectsHeldOn(deps.db, null).includes(project);
  }
  const held = getSetting(deps.db, HELD_SETTING);
  return Array.isArray(held) && held.includes(project);
}

/**
 * Keeps this server from starting anything in a project that is moving, whoever or whatever asks: a
 * schedule, a push, or somebody who was looking at the page. The move itself is not held by it.
 */
export function holdMovingProjects(deps: Pick<AppDeps, "actions" | "config" | "db">): void {
  deps.actions.refuseWith(({ type, projectName }: Pick<EnqueueInput, "type" | "projectName">) =>
    projectName !== undefined && type !== moveActionType && isHeld(deps, projectName)
      ? projectMoving(projectName)
      : null,
  );
}

/** Refuses every change to a project whose data is being copied, before it is sent anywhere. */
export function refuseWhileMoving(deps: Pick<AppDeps, "db">): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const project = PROJECT_PATH.exec(c.req.path)?.[1];
    if (
      project !== undefined &&
      c.req.method !== "GET" &&
      c.req.method !== "HEAD" &&
      findOpenMove(deps.db, project)?.step === "copy"
    ) {
      throw projectMoving(project);
    }
    await next();
  };
}
