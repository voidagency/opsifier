import type { AppDeps } from "../../core/context";
import { conflict } from "../../core/errors";
import { qualifiedName } from "../services/compile";
import type { ServiceTarget } from "../services/service";
import type { BoxRecord } from "./service";

/** Why nothing can run in a box for now. Its programs run in its one task, so there has to be one. */
export async function boxUnavailable(
  deps: Pick<AppDeps, "docker">,
  target: ServiceTarget,
  record: BoxRecord,
): Promise<"not_deployed" | "not_running" | null> {
  if (record.deployed === null) {
    return "not_deployed";
  }
  const service = qualifiedName(target.projectName, target.serviceName);
  const tasks = await deps.docker.listTasks({ service });
  return tasks.some(({ state }) => state === "running") ? null : "not_running";
}

export async function requireRunningBox(
  deps: Pick<AppDeps, "docker">,
  target: ServiceTarget,
  record: BoxRecord,
): Promise<void> {
  const reason = await boxUnavailable(deps, target, record);
  if (reason === "not_deployed") {
    throw conflict("service_not_deployed", "Deploy this box first: what was asked runs inside it.");
  }
  if (reason === "not_running") {
    throw conflict("box_not_running", "This box is not running. Deploy or start it first.");
  }
}
