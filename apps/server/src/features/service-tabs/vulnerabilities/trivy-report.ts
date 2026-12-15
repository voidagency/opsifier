import {
  type ImageScanSummary,
  MAX_VULNERABILITY_FINDINGS,
  VULNERABILITY_SEVERITIES,
  type VulnerabilityFinding,
  type VulnerabilitySeverity,
} from "@opsifier/contract";
import { z } from "zod";

/**
 * Reads the JSON report Trivy writes with `--format json` (schema version 2).
 *
 * The report comes from a scan of an image nobody vouched for, so every field is checked, every
 * string is bounded and only http and https links are kept.
 */

const MAX_TEXT = 300;
const MAX_ID = 100;
const MAX_PATH = 500;

const text = z.string().optional().catch(undefined);

const cvss = z
  .object({
    V2Score: z.number().optional().catch(undefined),
    V3Score: z.number().optional().catch(undefined),
    V40Score: z.number().optional().catch(undefined),
  })
  .partial();

const vulnerability = z.object({
  VulnerabilityID: z.string(),
  PkgName: text,
  PkgPath: text,
  InstalledVersion: text,
  FixedVersion: text,
  Status: text,
  Severity: text,
  SeveritySource: text,
  PrimaryURL: text,
  Title: text,
  Description: text,
  PublishedDate: text,
  CVSS: z.record(z.string(), cvss).optional().catch(undefined),
});
type TrivyVulnerability = z.infer<typeof vulnerability>;

const result = z.object({
  Target: z.string(),
  Class: text,
  Type: text,
  Vulnerabilities: z.array(z.unknown()).nullish(),
});

const report = z.object({
  SchemaVersion: z.literal(2),
  Trivy: z.object({ Version: text }).optional().catch(undefined),
  Metadata: z
    .object({
      OS: z
        .object({
          Family: z.string(),
          Name: z.string(),
          EOSL: z.boolean().optional().catch(undefined),
        })
        .optional()
        .catch(undefined),
    })
    .optional()
    .catch(undefined),
  Results: z.array(result).nullish(),
});

export interface ParsedTrivyReport {
  scannerVersion: string | null;
  os: { family: string; name: string; endOfLife: boolean } | null;
  /** Most severe first, at most MAX_VULNERABILITY_FINDINGS. */
  findings: VulnerabilityFinding[];
  summary: ImageScanSummary;
  /** Findings counted in the summary but not kept. */
  omitted: number;
}

export class TrivyReportError extends Error {}

const clip = (value: string | undefined, max: number): string | null => {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
};

const severityOf = (value: string | undefined): VulnerabilitySeverity => {
  const lower = value?.toLowerCase();
  return (VULNERABILITY_SEVERITIES as readonly string[]).includes(lower ?? "")
    ? (lower as VulnerabilitySeverity)
    : "unknown";
};

const webLink = (value: string | undefined): string | null => {
  const link = clip(value, 2000);
  if (link === null) {
    return null;
  }
  try {
    const url = new URL(link);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
};

/** The base score from the source that set the severity, else the national database, else any. */
const scoreOf = (entry: TrivyVulnerability): number | null => {
  const sources = entry.CVSS ?? {};
  const order = [entry.SeveritySource, "nvd", ...Object.keys(sources)].filter(
    (key): key is string => typeof key === "string",
  );
  for (const key of order) {
    const found = sources[key];
    const score = found?.V40Score ?? found?.V3Score ?? found?.V2Score;
    if (typeof score === "number" && Number.isFinite(score) && score >= 0 && score <= 10) {
      return Math.round(score * 10) / 10;
    }
  }
  return null;
};

const titleOf = (entry: TrivyVulnerability): string | null =>
  clip(entry.Title, MAX_TEXT) ?? clip(entry.Description?.split("\n")[0], MAX_TEXT);

const rank = (severity: VulnerabilitySeverity): number => VULNERABILITY_SEVERITIES.indexOf(severity);

const compare = (a: VulnerabilityFinding, b: VulnerabilityFinding): number =>
  rank(a.severity) - rank(b.severity) ||
  (b.score ?? -1) - (a.score ?? -1) ||
  a.id.localeCompare(b.id) ||
  a.packageName.localeCompare(b.packageName);

export function parseTrivyReport(raw: string): ParsedTrivyReport {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new TrivyReportError("The scanner's report is not JSON.");
  }
  const parsed = report.safeParse(json);
  if (!parsed.success) {
    throw new TrivyReportError("The scanner's report has an unexpected shape.");
  }

  const seen = new Set<string>();
  const findings: VulnerabilityFinding[] = [];
  for (const entry of parsed.data.Results ?? []) {
    const target = clip(entry.Target, MAX_PATH) ?? "";
    const kind = entry.Class === "os-pkgs" ? "os" : "library";
    for (const item of entry.Vulnerabilities ?? []) {
      const found = vulnerability.safeParse(item);
      if (!found.success) {
        continue;
      }
      const v = found.data;
      const finding: VulnerabilityFinding = {
        id: clip(v.VulnerabilityID, MAX_ID) ?? "",
        severity: severityOf(v.Severity),
        packageName: clip(v.PkgName, MAX_TEXT) ?? "",
        packagePath: clip(v.PkgPath, MAX_PATH),
        installedVersion: clip(v.InstalledVersion, MAX_ID) ?? "",
        fixedVersion: clip(v.FixedVersion, MAX_TEXT),
        status: clip(v.Status, 40),
        title: titleOf(v),
        url: webLink(v.PrimaryURL),
        score: scoreOf(v),
        target,
        kind,
        type: clip(entry.Type, 40),
        publishedAt: clip(v.PublishedDate, 40),
      };
      if (finding.id === "") {
        continue;
      }
      const key = [
        finding.id,
        finding.packageName,
        finding.installedVersion,
        target,
        finding.packagePath,
      ].join("\u0000");
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      findings.push(finding);
    }
  }

  findings.sort(compare);
  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
  let fixable = 0;
  for (const finding of findings) {
    bySeverity[finding.severity] += 1;
    if (finding.fixedVersion !== null) {
      fixable += 1;
    }
  }

  const os = parsed.data.Metadata?.OS;
  return {
    scannerVersion: clip(parsed.data.Trivy?.Version, 40),
    os: os
      ? {
          family: clip(os.Family, 40) ?? "",
          name: clip(os.Name, 60) ?? "",
          endOfLife: os.EOSL === true,
        }
      : null,
    findings: findings.slice(0, MAX_VULNERABILITY_FINDINGS),
    summary: { total: findings.length, bySeverity, fixable },
    omitted: Math.max(0, findings.length - MAX_VULNERABILITY_FINDINGS),
  };
}
