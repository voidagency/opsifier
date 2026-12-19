import { describe, expect, it } from "vitest";
import { fromDependencyReport } from "../../security-watch/keys";
import { withCopies } from "./copies";
import type { ProjectFindings } from "./manager";

const fixture: ProjectFindings = {
  problem: null,
  advisoriesProblem: null,
  directCount: 1,
  packages: [
    {
      name: "lib",
      current: "2.0.0",
      constraint: "^2.0.0",
      direct: true,
      development: false,
      latest: null,
      compatible: null,
      deprecated: null,
    },
  ],
  advisories: [
    { id: "ADV-1", packageName: "lib", affected: "<2.0.0", title: null, url: null, severity: "high" },
  ],
};
describe("installed copies", () => {
  it("counts a single Yarn resolution only once when several selectors share it", () => {
    const lock =
      'lib@^1.0.0, lib@^1.0.1, lib@^1.0.2:\n  version "1.1.0"\nlib@^2.0.0, lib@~2.0.0:\n  version "2.0.0"';
    const result = withCopies("yarn", lock, fixture);
    const copies = result.packages[0]?.copies;
    expect(copies).toHaveLength(2);
    expect(copies?.filter((c) => c.direct)).toMatchObject([{ version: "2.0.0", advisories: [] }]);
    expect(copies?.filter((c) => !c.direct)).toMatchObject([{ version: "1.1.0", advisories: ["ADV-1"] }]);
  });
  it.each([
    [
      "npm",
      JSON.stringify({
        packages: {
          "node_modules/lib": { version: "2.0.0" },
          "node_modules/parent/node_modules/lib": { version: "1.0.0" },
        },
      }),
      "node_modules/parent/node_modules/lib",
    ],
    ["yarn", 'lib@^2.0.0:\n  version "2.0.0"\nlib@^1.0.0:\n  version "1.0.0"', "yarn.lock:lib@^1.0.0"],
    ["pnpm", "snapshots:\n  lib@2.0.0: {}\n  lib@1.0.0: {}", "pnpm-lock.yaml:lib@1.0.0"],
  ] as const)("keeps the root clean and alerts on the indirect %s version", (manager, lock, path) => {
    const findings = withCopies(manager, lock, fixture);
    expect(findings.packages[0]?.copies?.find((c) => c.direct)?.advisories).toEqual([]);
    const result = fromDependencyReport({
      actionId: "id",
      checkedAt: new Date().toISOString(),
      projects: [{ nodeMismatch: null, ...findings, manager, folder: ".", omitted: 0 }],
      projectsOmitted: 0,
      simulated: true,
    });
    expect(result.partial).toBe(false);
    expect(result.found).toMatchObject([{ installedVersion: "1.0.0", location: `${manager}:.:${path}` }]);
  });
});
