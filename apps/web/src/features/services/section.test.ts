// @vitest-environment jsdom
import "../../testing/browser-stubs";
import { describe, expect, it } from "vitest";
import { groupSections, sectionsIn, sectionsOf } from "./section";

/** The first line as it reads: a group with what it holds, or a section by itself. */
const lineOf = (type: string) =>
  groupSections(sectionsOf(type).sections).map((entry) =>
    typeof entry === "string" ? entry : `${entry.key}: ${entry.sections.join(", ")}`,
  );

describe("the first line of a service's page", () => {
  it("groups the many sections of an app, a box and a stack", () => {
    expect(lineOf("app")).toEqual([
      "overview",
      "delivery: source, deployments",
      "configuration: environment, resources, storage, advanced",
      "access: domains, redirects, security, maintenance",
      "checks: tests, vulnerabilities",
      "scripts",
    ]);
    expect(lineOf("box")).toEqual([
      "overview",
      "workspace: ide, repository, dependencies",
      "runtime: modules, processes, hooks",
      "deployments",
      "configuration: environment, resources, storage",
      "access: domains, redirects, security, maintenance",
      "tests",
      "scripts",
    ]);
    expect(lineOf("compose")).toEqual([
      "overview",
      "delivery: source, deployments",
      "environment",
      "access: domains, redirects, security, maintenance",
      "tests",
    ]);
  });

  it("puts what is a registry's own first, its images with the rules they leave by", () => {
    expect(lineOf("registry")).toEqual([
      "overview",
      "images: images, cleanup",
      "accesses",
      "copies",
      "deployments",
      "resources",
      "domains",
      "vulnerabilities",
    ]);
  });

  it("shows them all when one line holds them", () => {
    expect(lineOf("postgres")).toEqual([
      "overview",
      "credentials",
      "expose",
      "backups",
      "resources",
      "vulnerabilities",
      "advanced",
    ]);
    expect(lineOf("redis")).not.toContain("backups");
  });

  it.each(["app", "box", "compose", "registry", "mailbox", "postgres", "redis"])(
    "has every section of a %s, once",
    (type) => {
      const { sections } = sectionsOf(type);
      expect(groupSections(sections).flatMap(sectionsIn).sort()).toEqual([...sections].sort());
    },
  );

  it("still shows a section that no group knows of", () => {
    const entries = groupSections([...sectionsOf("app").sections, "costs"]);
    expect(entries.at(-1)).toBe("costs");
  });
});
