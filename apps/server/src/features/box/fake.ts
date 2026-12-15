import type { AppDeps } from "../../core/context";
import { FakeDriver } from "../../core/docker";
import { FakeTools } from "../../core/tools";
import { findService, listServiceRecords } from "../services/repo";
import { SimulatedGit } from "./simulated-git";
import { SimulatedWorkspace, simulatedFiles } from "./simulated-workspace";
import type { StoredBox } from "./spec";
import { BOX_CONTROL_PATH } from "./supervisor";

/**
 * `OPSIFIER_DRIVER=fake` has no container to run the supervisor in, so what it would answer is
 * answered here, from the box's saved processes, and what the programs of its workspace would from a
 * made-up one. So are the repositories it is linked to. Tests and the local preview both see real rows.
 */
export function installBoxSimulation(deps: AppDeps): void {
  if (!(deps.docker instanceof FakeDriver)) {
    return;
  }
  const { docker } = deps;
  const startedAt = Math.floor(deps.now() / 1000);

  // A repository starts with what is in the workspace of the box that is linked to it.
  const git = new SimulatedGit(deps.now, (url) => {
    const linked = listServiceRecords(deps.db).find(({ spec }) => spec.box?.repository?.url === url);
    return simulatedFiles(linked?.spec.box?.modules ?? { php: null, node: null });
  });
  if (deps.tools instanceof FakeTools) {
    deps.tools.repositories = (request) => git.reach(request);
  }

  /** One for each box that was ever asked something, by its name in Docker, as long as its modules stay the same. */
  const workspaces = new Map<string, { modules: string; workspace: SimulatedWorkspace }>();
  const workspaceOf = (service: string, box: StoredBox): SimulatedWorkspace => {
    const modules = JSON.stringify(box.modules);
    const known = workspaces.get(service);
    if (known?.modules === modules) {
      return known.workspace;
    }
    const workspace = new SimulatedWorkspace(box.modules, git);
    workspaces.set(service, { modules, workspace });
    return workspace;
  };

  docker.execHandler = (options) => {
    // Project names have no underscore, so the first one is where the project name ends.
    const separator = options.service.indexOf("_");
    const box = findService(
      deps.db,
      options.service.slice(0, separator),
      options.service.slice(separator + 1),
    )?.spec.box;
    if (box === undefined || box === null) {
      return undefined;
    }
    const [program, verb] = options.command;
    if (program !== BOX_CONTROL_PATH) {
      return workspaceOf(options.service, box).answer(options);
    }
    if (verb === "restart") {
      return { output: "opsifier-ok\n", exitCode: 0 };
    }
    const running = box.processes.filter(({ enabled }) => enabled).map(({ name: process }) => process);
    const system = [
      ...(box.modules.nginx === null ? [] : ["nginx"]),
      ...(box.modules.nginx !== null && box.modules.php !== null ? ["php-fpm"] : []),
    ];
    const rows = [...system, ...running].map(
      (process, index) => `${process}\trunning\t${index + 100}\t0\t-\t${startedAt}`,
    );
    return { output: `${[...rows, "opsifier-ok"].join("\n")}\n`, exitCode: 0 };
  };
}
