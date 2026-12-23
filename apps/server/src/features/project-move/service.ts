import {
  type MoveProjectFields,
  moveActionType,
  type ProjectMovePlan,
  type ProjectMoveQuery,
} from "@opsifier/contract";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { actions } from "../../core/db/schema";
import { conflict } from "../../core/errors";
import { projectMoving } from "./hold";
import { chooseWay, planMove } from "./plan";
import { findOpenMove } from "./repo";
import { moveProject } from "./run";

export async function previewMove(
  deps: AppDeps,
  project: string,
  query: ProjectMoveQuery,
  signal: AbortSignal,
): Promise<ProjectMovePlan> {
  const way = chooseWay(deps, project, query);
  const { plan } = await planMove(deps, project, way, { log: () => {}, signal });
  return plan;
}

/** One that was asked for and has not begun is not in the list of moves yet. */
const isAskedFor = (deps: Pick<AppDeps, "db">, project: string): boolean =>
  deps.db
    .select({ id: actions.id })
    .from(actions)
    .where(
      and(
        eq(actions.projectName, project),
        eq(actions.type, moveActionType),
        isNull(actions.node),
        inArray(actions.status, ["queued", "running"]),
      ),
    )
    .limit(1)
    .get() !== undefined;

export function requestMove(
  deps: AppDeps,
  project: string,
  { confirm, ...servers }: MoveProjectFields,
  actorEmail: string | undefined,
): ActionRow {
  const way = chooseWay(deps, project, servers);
  if (confirm !== project) {
    throw conflict("confirmation_mismatch", "Type the project's exact name to confirm.", {
      confirm: "Does not match the project's name",
    });
  }
  if (findOpenMove(deps.db, project) !== undefined || isAskedFor(deps, project)) {
    throw projectMoving(project);
  }
  return deps.actions.enqueue({
    type: moveActionType,
    title: `Move ${project} to ${servers.to}`,
    projectName: project,
    actorEmail,
    run: (ctx) => moveProject(deps, { project, way }, ctx),
  });
}
