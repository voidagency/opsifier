import type { ProjectSummary, ServiceSummary } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { filterProjects, needsAttention, runningCount } from "./attention";

function service(name: string, overrides: Partial<ServiceSummary> = {}): ServiceSummary {
  return {
    projectName: "shop",
    name,
    type: "app",
    status: "running",
    replicas: { running: 1, desired: 1 },
    activeAction: null,
    runtimeUncertain: null,
    wake: ["succeeded"],
    lastDeployedAt: "2026-12-01T10:00:00.000Z",
    createdAt: "2026-11-01T10:00:00.000Z",
    ...overrides,
  };
}

const project = (name: string, services: ServiceSummary[]): ProjectSummary => ({
  name,
  createdAt: "2026-11-01T10:00:00.000Z",
  expiry: null,
  services: services.map((entry) => ({ ...entry, projectName: name })),
});

describe("what needs someone's attention", () => {
  it("lists failing, uncertain and failed services, most serious first", () => {
    const projects = [
      project("shop", [
        service("web"),
        service("worker", { wake: ["succeeded", "failed"] }),
        service("db", { status: "failing" }),
      ]),
      project("blog", [
        service("site", { runtimeUncertain: "interrupted" }),
        service("old", { status: "unknown" }),
      ]),
    ];
    expect(needsAttention(projects).map((item) => [item.service.name, item.reason])).toEqual([
      ["db", "failing"],
      ["site", "uncertain"],
      ["worker", "lastDeployFailed"],
      ["old", "unknown"],
    ]);
  });

  it("leaves out what was stopped or never deployed on purpose", () => {
    const projects = [
      project("shop", [
        service("paused", { status: "stopped", wake: ["failed"] }),
        service("draft", { status: "undeployed", wake: [], lastDeployedAt: null }),
      ]),
    ];
    expect(needsAttention(projects)).toEqual([]);
    expect(runningCount(projects)).toEqual({ running: 0, total: 0, services: 2 });
  });

  it("counts the deployed services that run", () => {
    const projects = [project("shop", [service("web"), service("db", { status: "failing" })])];
    expect(runningCount(projects)).toEqual({ running: 1, total: 2, services: 2 });
  });

  it("tells an empty panel from one where nothing is meant to run", () => {
    expect(runningCount([])).toEqual({ running: 0, total: 0, services: 0 });
    expect(runningCount([project("shop", [])])).toEqual({ running: 0, total: 0, services: 0 });
  });

  it("finds projects and services by name", () => {
    const projects = [
      project("shop", [service("web"), service("worker")]),
      project("blog", [service("web-blog")]),
    ];
    expect(filterProjects(projects, "SHOP").map((entry) => entry.services.length)).toEqual([2]);
    expect(
      filterProjects(projects, "web").map((entry) => [entry.name, entry.services.map((s) => s.name)]),
    ).toEqual([
      ["shop", ["web"]],
      ["blog", ["web-blog"]],
    ]);
    expect(filterProjects(projects, "  ")).toHaveLength(2);
  });
});
