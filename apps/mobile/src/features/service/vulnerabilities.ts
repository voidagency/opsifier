import type {
  ImageScanSummary,
  VulnerabilityCounts,
  VulnerabilityFinding,
  VulnerabilitySeverity,
  WatchException,
} from "@opsifier/contract";

/** An image can have thousands: the rest is found by its name. */
export const SHOWN_AT_ONCE = 60;

export interface FindingFilter {
  severity: VulnerabilitySeverity | "all";
  onlyFixable: boolean;
  search: string;
}

/** The vulnerabilities a filter lets through, in the panel's own order: the worst first. */
export function matching(
  findings: readonly VulnerabilityFinding[],
  { severity, onlyFixable, search }: FindingFilter,
): VulnerabilityFinding[] {
  const words = search.trim().toLowerCase();
  return findings.filter(
    (finding) =>
      (severity === "all" || finding.severity === severity) &&
      (!onlyFixable || finding.fixedVersion !== null) &&
      (words === "" ||
        finding.id.toLowerCase().includes(words) ||
        finding.packageName.toLowerCase().includes(words)),
  );
}

/** What leaves a vulnerability out of the counts, when something does. */
export function exceptionOf(
  finding: Pick<VulnerabilityFinding, "id" | "packageName" | "installedVersion">,
  active: readonly WatchException[],
): WatchException | null {
  return (
    active.find(
      (exception) =>
        exception.source === "image" &&
        exception.advisory === finding.id &&
        exception.packageName === finding.packageName &&
        exception.installedVersion === finding.installedVersion,
    ) ?? null
  );
}

export interface StillCounted {
  bySeverity: VulnerabilityCounts;
  fixable: number;
  leftOut: number;
}

/** What a scan found, less what someone left out: that is what the panel counts and alerts about. */
export function stillCounted(
  summary: Pick<ImageScanSummary, "bySeverity" | "fixable">,
  findings: readonly VulnerabilityFinding[],
  active: readonly WatchException[],
): StillCounted {
  const bySeverity = { ...summary.bySeverity };
  let { fixable } = summary;
  let leftOut = 0;
  for (const finding of findings) {
    if (exceptionOf(finding, active) !== null) {
      leftOut += 1;
      bySeverity[finding.severity] = Math.max(0, bySeverity[finding.severity] - 1);
      fixable = Math.max(0, fixable - (finding.fixedVersion === null ? 0 : 1));
    }
  }
  return { bySeverity, fixable, leftOut };
}
