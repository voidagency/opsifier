import type { VulnerabilityFinding, WatchException } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { exceptionOf, matching, stillCounted } from "./vulnerabilities";

const finding = (over: Partial<VulnerabilityFinding>): VulnerabilityFinding => ({
  id: "CVE-2026-0001",
  severity: "high",
  packageName: "openssl",
  packagePath: null,
  installedVersion: "3.0.1",
  fixedVersion: "3.0.2",
  status: null,
  title: null,
  url: null,
  score: null,
  target: "debian",
  kind: "os",
  type: null,
  publishedAt: null,
  ...over,
});

const all = [
  finding({ severity: "critical" }),
  finding({ id: "CVE-2026-0002", packageName: "zlib", fixedVersion: null }),
  finding({ id: "CVE-2026-0003", packageName: "libXML2", severity: "low" }),
];

describe("matching", () => {
  it("lets everything through without a filter, in the same order", () => {
    expect(matching(all, { severity: "all", onlyFixable: false, search: " " })).toEqual(all);
  });

  it("keeps one severity, or those with a fix", () => {
    expect(matching(all, { severity: "high", onlyFixable: false, search: "" })).toEqual([all[1]]);
    expect(matching(all, { severity: "all", onlyFixable: true, search: "" })).toEqual([all[0], all[2]]);
  });

  it("looks for an identifier or a package, whatever the case", () => {
    expect(matching(all, { severity: "all", onlyFixable: false, search: "cve-2026-0002" })).toEqual([all[1]]);
    expect(matching(all, { severity: "all", onlyFixable: false, search: "libxml" })).toEqual([all[2]]);
  });
});

describe("exceptionOf", () => {
  const exception = {
    advisory: "CVE-2026-0001",
    packageName: "openssl",
    installedVersion: "3.0.1",
    source: "image",
  } as WatchException;

  it("finds the one about the same package in the same version", () => {
    expect(exceptionOf(finding({}), [exception])).toBe(exception);
    expect(exceptionOf(finding({ installedVersion: "3.0.2" }), [exception])).toBeNull();
    expect(exceptionOf(finding({ packageName: "zlib" }), [exception])).toBeNull();
  });

  it("doesn't take one about a repository's packages for one about the image", () => {
    expect(exceptionOf(finding({}), [{ ...exception, source: "dependencies" }])).toBeNull();
  });
});

describe("stillCounted", () => {
  const summary = { bySeverity: { critical: 1, high: 1, medium: 0, low: 1, unknown: 0 }, fixable: 2 };
  const leftOut = (one: VulnerabilityFinding) =>
    ({
      advisory: one.id,
      packageName: one.packageName,
      installedVersion: one.installedVersion,
      source: "image",
    }) as WatchException;

  it("keeps the scan's own counts while nothing is left out", () => {
    expect(stillCounted(summary, all, [])).toEqual({ ...summary, leftOut: 0 });
  });

  it("no longer counts what someone left out", () => {
    expect(stillCounted(summary, all, [leftOut(all[1] as VulnerabilityFinding)])).toEqual({
      bySeverity: { critical: 1, high: 0, medium: 0, low: 1, unknown: 0 },
      fixable: 2,
      leftOut: 1,
    });
    expect(stillCounted(summary, all, all.map(leftOut))).toEqual({
      bySeverity: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
      fixable: 0,
      leftOut: 3,
    });
  });
});
