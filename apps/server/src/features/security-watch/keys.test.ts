import type { DependencyReport, VulnerabilityFinding } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import {
  atLeast,
  classify,
  diffKeys,
  fingerprintOf,
  fromDependencyReport,
  fromImageFindings,
  imageLocation,
  watchKey,
} from "./keys";

function finding(overrides: Partial<VulnerabilityFinding>): VulnerabilityFinding {
  return {
    id: "CVE-2026-0001",
    severity: "high",
    packageName: "openssl",
    packagePath: null,
    installedVersion: "3.0.1",
    fixedVersion: "3.0.2",
    status: "fixed",
    title: "A flaw",
    url: "https://example.com/CVE-2026-0001",
    score: 7.5,
    target: "image (debian 12)",
    kind: "os",
    type: "debian",
    publishedAt: null,
    ...overrides,
  };
}

const keysOf = (items: { key: string }[]) => items.map((item) => item.key);

describe("what makes a vulnerability the same", () => {
  it("is the advisory, the package, the installed version and the place", () => {
    const key = watchKey("image", "CVE-1", "openssl", "3.0.1", "os:debian");
    expect(watchKey("image", "CVE-1", "openssl", "3.0.1", "os:debian")).toBe(key);
    expect(watchKey("image", "CVE-1", "openssl", "3.0.2", "os:debian")).not.toBe(key);
    expect(watchKey("dependencies", "CVE-1", "openssl", "3.0.1", "os:debian")).not.toBe(key);
    // No separator in one part can pass for another split.
    expect(watchKey("image", "a b", "c", "d", "e")).not.toBe(watchKey("image", "a", "b c", "d", "e"));
  });

  it("places a system package by its system, and a library by its file", () => {
    expect(imageLocation(finding({ kind: "os", type: "debian", target: "image (debian 12.4)" }))).toBe(
      "os:debian",
    );
    expect(imageLocation(finding({ kind: "os", type: null }))).toBe("os:system");
    expect(imageLocation(finding({ kind: "library", packagePath: "app/package-lock.json" }))).toBe(
      "app/package-lock.json",
    );
    expect(imageLocation(finding({ kind: "library", packagePath: null, target: "usr/bin/tool" }))).toBe(
      "usr/bin/tool",
    );
  });

  it("keeps the worse of one key found twice", () => {
    const found = fromImageFindings([
      finding({ severity: "medium" }),
      finding({ severity: "critical", target: "other (debian 12)" }),
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]?.severity).toBe("critical");
  });

  it("orders by severity from critical to unrated", () => {
    expect(atLeast("critical", "high")).toBe(true);
    expect(atLeast("high", "high")).toBe(true);
    expect(atLeast("medium", "high")).toBe(false);
    expect(atLeast("unknown", "low")).toBe(false);
    expect(atLeast("unknown", "unknown")).toBe(true);
  });
});

describe("the gap between two results", () => {
  const before = fromImageFindings([
    finding({ id: "CVE-A", packageName: "openssl", installedVersion: "3.0.1" }),
    finding({ id: "CVE-B", packageName: "zlib", installedVersion: "1.2.11" }),
    finding({ id: "CVE-C", packageName: "curl", installedVersion: "7.88.0" }),
  ]);
  const after = fromImageFindings([
    // openssl moved to a newer version that still has the flaw: the old one is fixed, the new one new.
    finding({ id: "CVE-A", packageName: "openssl", installedVersion: "3.0.5" }),
    // zlib is gone; curl stays; libxml2 comes.
    finding({ id: "CVE-C", packageName: "curl", installedVersion: "7.88.0" }),
    finding({ id: "CVE-D", packageName: "libxml2", installedVersion: "2.9.14" }),
  ]);

  it("tells what is new, what is fixed and what is unchanged", () => {
    const gap = diffKeys(new Set(keysOf(before)), new Set(keysOf(after)), false);
    const name = (key: string) => (JSON.parse(key) as string[]).slice(1, 4).join(" ");
    expect(gap.added.map(name).sort()).toEqual(["CVE-A openssl 3.0.5", "CVE-D libxml2 2.9.14"]);
    expect(gap.removed.map(name).sort()).toEqual(["CVE-A openssl 3.0.1", "CVE-B zlib 1.2.11"]);
    expect(gap.kept.map(name)).toEqual(["CVE-C curl 7.88.0"]);
  });

  it("is empty between two results that found the same", () => {
    const gap = diffKeys(new Set(keysOf(after)), new Set(keysOf(after)), false);
    expect(gap.added).toEqual([]);
    expect(gap.removed).toEqual([]);
    expect(gap.kept).toHaveLength(3);
    expect(fingerprintOf(keysOf(after))).toBe(fingerprintOf([...keysOf(after)].reverse()));
    expect(fingerprintOf(keysOf(after))).not.toBe(fingerprintOf(keysOf(before)));
  });

  it("takes nothing as fixed on the word of a partial result", () => {
    const gap = diffKeys(new Set(keysOf(before)), new Set(keysOf(after)), true);
    expect(gap.removed).toEqual([]);
    expect(gap.added).toHaveLength(2);
    expect(gap.kept).toHaveLength(3);
  });

  it("reads the same gap again from the findings' lives", () => {
    const intervals = [
      { key: "a", firstSeq: 1, goneSeq: null },
      { key: "b", firstSeq: 1, goneSeq: 2 },
      { key: "c", firstSeq: 2, goneSeq: 3 },
      { key: "d", firstSeq: 3, goneSeq: null },
    ];
    const between = (from: number | null, to: number) => {
      const { added, removed, kept } = classify(intervals, from, to);
      return { added: keysOf(added), removed: keysOf(removed), kept: keysOf(kept) };
    };
    expect(between(null, 1)).toEqual({ added: ["a", "b"], removed: [], kept: [] });
    expect(between(1, 2)).toEqual({ added: ["c"], removed: ["b"], kept: ["a"] });
    expect(between(2, 3)).toEqual({ added: ["d"], removed: ["c"], kept: ["a"] });
    expect(between(1, 3)).toEqual({ added: ["d"], removed: ["b"], kept: ["a"] });
  });
});

describe("the packages of a box", () => {
  const report = (overrides: Partial<DependencyReport> = {}): DependencyReport => ({
    actionId: "check-1",
    checkedAt: "2026-12-18T01:00:00.000Z",
    simulated: true,
    projectsOmitted: 0,
    projects: [
      {
        folder: "web",
        manager: "npm",
        problem: null,
        nodeMismatch: null,
        directCount: 1,
        packages: [
          {
            name: "lodash",
            direct: true,
            development: false,
            constraint: "^4.17.0",
            current: "4.17.20",
            compatible: "4.17.21",
            latest: "4.17.21",
            deprecated: null,
          },
        ],
        advisories: [
          {
            id: "GHSA-xxxx",
            packageName: "lodash",
            severity: "high",
            title: "Prototype pollution",
            affected: "<4.17.21",
            url: "https://example.com/GHSA-xxxx",
          },
          {
            id: "GHSA-yyyy",
            packageName: "minimist",
            severity: "low",
            title: "Another",
            affected: "<1.2.6",
            url: null,
          },
        ],
        advisoriesProblem: null,
        omitted: 0,
      },
    ],
    ...overrides,
  });

  it("keys each advisory by the version installed and the project's folder", () => {
    const { found, partial } = fromDependencyReport(report());
    expect(partial).toBe(false);
    expect(
      found.map((item) => [item.advisory, item.packageName, item.installedVersion, item.location]),
    ).toEqual([
      ["GHSA-xxxx", "lodash", "4.17.20", "npm:web"],
      // A package the list does not show, such as an indirect one, has no version to key by.
      ["GHSA-yyyy", "minimist", "", "npm:web"],
    ]);
  });

  it("is partial when a project's advisories could not be read or were cut", () => {
    const base = report();
    const project = base.projects[0];
    if (project === undefined) {
      throw new Error("no project");
    }
    expect(fromDependencyReport({ ...base, projectsOmitted: 2 }).partial).toBe(true);
    expect(
      fromDependencyReport({ ...base, projects: [{ ...project, advisoriesProblem: "offline" }] }).partial,
    ).toBe(true);
    expect(fromDependencyReport({ ...base, projects: [{ ...project, omitted: 3 }] }).partial).toBe(true);
  });
});
