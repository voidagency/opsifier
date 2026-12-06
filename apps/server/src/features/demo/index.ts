import type { AppDeps } from "../../core/context";
import { FakeDriver } from "../../core/docker";
import { listProjects } from "../projects/repo";
import { startDemoLogs } from "./logs";
import { seedDemoProjects } from "./sample";
import { nextDemoReset } from "./schedule";

export { prepareDemoDirectory } from "./directory";
export { DEMO_READ_ONLY, isDemoChangeAccepted, refuseDemoChanges } from "./guard";
export { seedDemoAccounts } from "./sample";

/**
 * Once the panel is up: the sample projects, their logs, and the stop each night. The panel stops
 * the way a signal would stop it, and starts again from nothing when its orchestrator restarts it.
 * Returns what undoes all of it but the projects.
 */
export async function startDemo(
  deps: AppDeps,
  stopPanel: () => void = () => process.kill(process.pid, "SIGTERM"),
): Promise<() => void> {
  const demo = deps.config.demo;
  if (demo === null) {
    return () => {};
  }
  if (listProjects(deps.db).length === 0) {
    await seedDemoProjects(deps);
  }
  const stopLogs = deps.docker instanceof FakeDriver ? startDemoLogs(deps.docker) : () => {};
  const resetAt = nextDemoReset(deps.now(), demo.resetAt);
  const reset = setTimeout(() => {
    deps.logger.info("The demonstration stops to start again from its sample data");
    stopPanel();
  }, resetAt.getTime() - deps.now());
  reset.unref();
  deps.logger.info({ resetAt: resetAt.toISOString() }, "This panel is a demonstration");
  return () => {
    clearTimeout(reset);
    stopLogs();
  };
}
