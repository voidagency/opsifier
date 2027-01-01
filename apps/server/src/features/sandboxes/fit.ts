import { REGISTRY_TYPE, type SandboxModelProblem } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { type AppError, conflict } from "../../core/errors";
import { listNodeServices, reachesNodeOf } from "../nodes/directory";
import { environmentsIn } from "../pipeline/known";
import type { ProjectRow } from "../projects/repo";
import { reachesServer } from "../services/reach";
import { listServiceRecords } from "../services/repo";

/** Why, for one of its services or for the project as a whole. */
const REASONS: Record<SandboxModelProblem, (project: string, service: string) => string> = {
  empty: (project) => `${project} holds no service.`,
  several_servers: (project) =>
    `The services of ${project} are on several servers, and those of a sandbox only reach what is on their own.`,
  production: (_, service) => `${service} is in production.`,
  sandbox: (project) => `${project} is a sandbox itself.`,
  stack: (_, service) => `${service} is a Compose stack, whose volumes are not copied.`,
  registry: (_, service) => `${service} is an image registry, whose images are not copied.`,
  reaches_server: (_, service) =>
    `${service} runs with access to the server, and so would whatever a program puts in its copy.`,
  outside: (_, service) =>
    `${service} works in a database or a folder that is not in the project. Its copy would work there as well.`,
};

/** What keeps a project out of a sandbox, and the service that does when it is known which. */
export interface Unfit {
  problem: SandboxModelProblem;
  service?: string;
}

export const modelUnfit = (project: string, { problem, service }: Unfit): AppError =>
  conflict(
    "sandbox_model_unfit",
    `${project} can't be copied into a sandbox. ${REASONS[problem](project, service ?? "One of its services")}`,
    undefined,
    { project, problem, service: service ?? "" },
  );

/** What keeps a kind of service out of a sandbox. */
const problemOfType = (type: string): SandboxModelProblem | null =>
  type === "compose" ? "stack" : type === REGISTRY_TYPE ? "registry" : null;

/** What of a service is known to the server that runs it alone. */
export interface Looked {
  name: string;
  type: string;
  reachesServer: boolean;
  outside: boolean;
}

/** Refuses what a sandbox can't be made of, on the server that runs it: the only one that knows all of it. */
export function assertFits(deps: AppDeps, project: string, services: readonly Looked[]): void {
  if (services.length === 0) {
    throw modelUnfit(project, { problem: "empty" });
  }
  const environments = environmentsIn(deps, project);
  for (const { name, type, reachesServer: reaches, outside } of services) {
    const problem =
      problemOfType(type) ??
      (environments.get(name) === "production"
        ? "production"
        : reaches
          ? "reaches_server"
          : outside
            ? "outside"
            : null);
    if (problem !== null) {
      throw modelUnfit(project, { problem, service: name });
    }
  }
}

/** The servers that run something of a project. Null for the panel's own. */
export const serversOf = (deps: AppDeps, project: string): { id: string | null; name: string | null }[] => {
  const nodes = new Map(
    listNodeServices(deps.db, { project }).map(({ nodeId, nodeName }) => [nodeId, nodeName]),
  );
  return [
    ...(listServiceRecords(deps.db, project).length > 0 ? [{ id: null, name: null }] : []),
    ...[...nodes].map(([id, name]) => ({ id, name })),
  ];
};

/** What keeps a project from being copied into a sandbox, as far as this panel can tell by itself. */
export function problemOf(deps: AppDeps, project: ProjectRow): Unfit | null {
  if (project.sandbox !== null) {
    return { problem: "sandbox" };
  }
  const servers = serversOf(deps, project.name);
  if (servers.length !== 1) {
    return { problem: servers.length === 0 ? "empty" : "several_servers" };
  }
  for (const [service, environment] of environmentsIn(deps, project.name)) {
    if (environment === "production") {
      return { problem: "production", service };
    }
  }
  const own = listServiceRecords(deps.db, project.name);
  const elsewhere = listNodeServices(deps.db, { project: project.name }).map(({ summary }) => summary);
  for (const { name: service, type } of [...own, ...elsewhere]) {
    const problem = problemOfType(type);
    if (problem !== null) {
      return { problem, service };
    }
  }
  const reaching = own.find(reachesServer);
  return reaching !== undefined
    ? { problem: "reaches_server", service: reaching.name }
    : reachesNodeOf(deps.db, project.name)
      ? { problem: "reaches_server" }
      : null;
}
