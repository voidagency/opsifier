import type { ProjectSummary, ServiceSummary } from "@opsifier/contract";

export interface AttentionItem {
  service: ServiceSummary;
  /** Why it is listed, most serious first. */
  reason: "failing" | "uncertain" | "lastDeployFailed" | "unknown";
}

const SEVERITY: Record<AttentionItem["reason"], number> = {
  failing: 0,
  uncertain: 1,
  lastDeployFailed: 2,
  unknown: 3,
};

/**
 * The services someone should look at: failing, of uncertain state, whose last deployment failed, or
 * that Docker could not report on. Stopped and never deployed services are someone's choice, not a problem.
 */
export function needsAttention(projects: readonly ProjectSummary[]): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const project of projects) {
    for (const service of project.services) {
      const lastDeploy = service.wake.at(-1);
      const reason: AttentionItem["reason"] | null =
        service.status === "failing"
          ? "failing"
          : service.runtimeUncertain !== null
            ? "uncertain"
            : lastDeploy === "failed" && service.status !== "stopped"
              ? "lastDeployFailed"
              : service.status === "unknown"
                ? "unknown"
                : null;
      if (reason !== null) {
        items.push({ service, reason });
      }
    }
  }
  return items.sort(
    (a, b) =>
      SEVERITY[a.reason] - SEVERITY[b.reason] ||
      a.service.projectName.localeCompare(b.service.projectName) ||
      a.service.name.localeCompare(b.service.name),
  );
}

/**
 * How many deployed services run, out of how many are meant to, and how many services there are in
 * all: with none meant to run, « 0 sur 0 en marche » says nothing, and the screen words it instead.
 */
export function runningCount(projects: readonly ProjectSummary[]): {
  running: number;
  total: number;
  services: number;
} {
  const services = projects.flatMap((project) => project.services);
  const deployed = services.filter(
    (service) => service.status !== "undeployed" && service.status !== "stopped",
  );
  return {
    running: deployed.filter((service) => service.status === "running").length,
    total: deployed.length,
    services: services.length,
  };
}

/** Projects and services whose name holds the search, every service of a matching project included. */
export function filterProjects(projects: readonly ProjectSummary[], query: string): ProjectSummary[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return [...projects];
  }
  return projects.flatMap((project) => {
    if (project.name.toLowerCase().includes(needle)) {
      return [project];
    }
    const services = project.services.filter((service) => service.name.toLowerCase().includes(needle));
    return services.length === 0 ? [] : [{ ...project, services }];
  });
}
