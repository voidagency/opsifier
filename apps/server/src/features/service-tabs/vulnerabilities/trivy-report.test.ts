import { MAX_VULNERABILITY_FINDINGS } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { parseTrivyReport, TrivyReportError } from "./trivy-report";

const osResult = {
  Target: "example:1.0 (debian 12.8)",
  Class: "os-pkgs",
  Type: "debian",
  Vulnerabilities: [
    {
      VulnerabilityID: "CVE-2024-0001",
      PkgName: "libssl3",
      InstalledVersion: "3.0.15-1~deb12u1",
      FixedVersion: "3.0.16-1~deb12u1",
      Status: "fixed",
      Severity: "HIGH",
      SeveritySource: "debian",
      PrimaryURL: "https://avd.example/nvd/cve-2024-0001",
      Title: "openssl: a flaw",
      CVSS: { nvd: { V3Score: 7.5 }, redhat: { V3Score: 5.9 } },
      PublishedDate: "2024-01-02T03:04:05Z",
    },
    {
      VulnerabilityID: "CVE-2023-0002",
      PkgName: "zlib1g",
      InstalledVersion: "1:1.2.13.dfsg-1",
      Status: "will_not_fix",
      Severity: "CRITICAL",
      Description: "First line of the description\nSecond line",
      CVSS: { nvd: { V40Score: 9.3, V3Score: 9.8 } },
    },
  ],
};

const libraryResult = {
  Target: "usr/local/lib/node_modules/app/package.json",
  Class: "lang-pkgs",
  Type: "node-pkg",
  Vulnerabilities: [
    {
      VulnerabilityID: "GHSA-aaaa-bbbb-cccc",
      PkgName: "lodash",
      PkgPath: "usr/local/lib/node_modules/app/node_modules/lodash/package.json",
      InstalledVersion: "4.17.20",
      FixedVersion: "4.17.21",
      Severity: "MEDIUM",
      PrimaryURL: "javascript:alert(1)",
    },
  ],
};

const reportOf = (results: unknown[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    SchemaVersion: 2,
    Trivy: { Version: "0.77.0" },
    Metadata: { OS: { Family: "debian", Name: "12.8" } },
    Results: results,
    ...extra,
  });

describe("parseTrivyReport", () => {
  it("lists every finding, most severe first, with its counts", () => {
    const parsed = parseTrivyReport(reportOf([osResult, libraryResult]));

    expect(parsed.scannerVersion).toBe("0.77.0");
    expect(parsed.os).toEqual({ family: "debian", name: "12.8", endOfLife: false });
    expect(parsed.findings.map((finding) => finding.id)).toEqual([
      "CVE-2023-0002",
      "CVE-2024-0001",
      "GHSA-aaaa-bbbb-cccc",
    ]);
    expect(parsed.summary).toEqual({
      total: 3,
      bySeverity: { critical: 1, high: 1, medium: 1, low: 0, unknown: 0 },
      fixable: 2,
    });
    expect(parsed.omitted).toBe(0);
  });

  it("keeps the fields the tab shows", () => {
    const [critical, high, library] = parseTrivyReport(reportOf([osResult, libraryResult])).findings;

    expect(high).toEqual({
      id: "CVE-2024-0001",
      severity: "high",
      packageName: "libssl3",
      packagePath: null,
      installedVersion: "3.0.15-1~deb12u1",
      fixedVersion: "3.0.16-1~deb12u1",
      status: "fixed",
      title: "openssl: a flaw",
      url: "https://avd.example/nvd/cve-2024-0001",
      score: 7.5,
      target: "example:1.0 (debian 12.8)",
      kind: "os",
      type: "debian",
      publishedAt: "2024-01-02T03:04:05Z",
    });
    // No fix yet, the title taken from the description's first line, the newest CVSS score.
    expect(critical).toMatchObject({
      fixedVersion: null,
      title: "First line of the description",
      score: 9.3,
      url: null,
    });
    // A library, with a link that is not a web page dropped.
    expect(library).toMatchObject({
      kind: "library",
      packagePath: "usr/local/lib/node_modules/app/node_modules/lodash/package.json",
      url: null,
    });
  });

  it("says when the system is past its end of life", () => {
    const parsed = parseTrivyReport(
      reportOf([], { Metadata: { OS: { Family: "alpine", Name: "3.15.0", EOSL: true } } }),
    );

    expect(parsed.os).toEqual({ family: "alpine", name: "3.15.0", endOfLife: true });
    expect(parsed.summary.total).toBe(0);
  });

  it("reads a clean image, with no results at all", () => {
    const parsed = parseTrivyReport(JSON.stringify({ SchemaVersion: 2, Metadata: {} }));

    expect(parsed.findings).toEqual([]);
    expect(parsed.os).toBeNull();
    expect(parsed.scannerVersion).toBeNull();
  });

  it("counts a finding reported twice once", () => {
    const parsed = parseTrivyReport(reportOf([osResult, osResult]));

    expect(parsed.summary.total).toBe(2);
  });

  it("skips entries it cannot read and bounds long text", () => {
    const parsed = parseTrivyReport(
      reportOf([
        {
          Target: "x",
          Vulnerabilities: [
            { PkgName: "no-id" },
            "not an object",
            { VulnerabilityID: "CVE-1", Severity: "WHATEVER", Title: "t".repeat(1000) },
          ],
        },
      ]),
    );

    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]?.severity).toBe("unknown");
    expect(parsed.findings[0]?.title?.length).toBe(300);
  });

  it("keeps the most severe findings when there are too many, and counts them all", () => {
    const many = Array.from({ length: MAX_VULNERABILITY_FINDINGS + 10 }, (_, index) => ({
      VulnerabilityID: `CVE-2024-${index}`,
      PkgName: "p",
      InstalledVersion: "1",
      Severity: index === MAX_VULNERABILITY_FINDINGS + 9 ? "CRITICAL" : "LOW",
    }));
    const parsed = parseTrivyReport(reportOf([{ Target: "t", Vulnerabilities: many }]));

    expect(parsed.findings).toHaveLength(MAX_VULNERABILITY_FINDINGS);
    expect(parsed.findings[0]?.severity).toBe("critical");
    expect(parsed.summary.total).toBe(MAX_VULNERABILITY_FINDINGS + 10);
    expect(parsed.omitted).toBe(10);
  });

  it("refuses what is not a version 2 report", () => {
    expect(() => parseTrivyReport("not json")).toThrow(TrivyReportError);
    expect(() => parseTrivyReport(JSON.stringify({ SchemaVersion: 1 }))).toThrow(TrivyReportError);
  });
});
