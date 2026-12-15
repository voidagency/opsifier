import { z } from "zod";
import { servicePath } from "../services";

/** Most severe first: the order the tab lists them in. */
export const VULNERABILITY_SEVERITIES = ["critical", "high", "medium", "low", "unknown"] as const;
export const vulnerabilitySeverity = z.enum(VULNERABILITY_SEVERITIES);
export type VulnerabilitySeverity = z.infer<typeof vulnerabilitySeverity>;

/** Findings kept per scan. The counts always cover every finding. */
export const MAX_VULNERABILITY_FINDINGS = 5000;

/** Scans kept per service, newest first. */
export const KEPT_IMAGE_SCANS = 5;

/** One vulnerability of one package found in the image. */
export const vulnerabilityFinding = z.object({
  /** The advisory's identifier: a CVE, or a distribution's or ecosystem's own (GHSA, DSA…). */
  id: z.string(),
  severity: vulnerabilitySeverity,
  packageName: z.string(),
  /** Where a library sits in the image. Null for the system's own packages. */
  packagePath: z.string().nullable(),
  installedVersion: z.string(),
  /** The first version that fixes it, or null when there is none yet. */
  fixedVersion: z.string().nullable(),
  /** The vendor's status, such as fixed, affected or will_not_fix. */
  status: z.string().nullable(),
  title: z.string().nullable(),
  /** The advisory's page. Always http or https. */
  url: z.string().nullable(),
  /** The CVSS base score, from 0 to 10. */
  score: z.number().nullable(),
  /** What was read: the system ("debian 12.8") or a file of the image. */
  target: z.string(),
  /** A package of the system, or a library of an application. */
  kind: z.enum(["os", "library"]),
  /** The package manager or ecosystem: debian, alpine, npm, pip, gobinary… */
  type: z.string().nullable(),
  publishedAt: z.string().nullable(),
});
export type VulnerabilityFinding = z.infer<typeof vulnerabilityFinding>;

export const vulnerabilityCounts = z.object({
  critical: z.number().int().nonnegative(),
  high: z.number().int().nonnegative(),
  medium: z.number().int().nonnegative(),
  low: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
});
export type VulnerabilityCounts = z.infer<typeof vulnerabilityCounts>;

export const imageScanSummary = z.object({
  total: z.number().int().nonnegative(),
  bySeverity: vulnerabilityCounts,
  /** How many have a fixed version. */
  fixable: z.number().int().nonnegative(),
});
export type ImageScanSummary = z.infer<typeof imageScanSummary>;

/** One scan of the image a service ran at the time. */
export const imageScan = z.object({
  id: z.string(),
  /** The Action that ran it, for its log. */
  actionId: z.string().nullable(),
  /** The image's ID, `sha256:…`: what was scanned, whatever its tag points to since. */
  imageId: z.string(),
  /** The image as the service names it. */
  image: z.string(),
  scannedAt: z.string(),
  scannerVersion: z.string(),
  /** When the vulnerability database the scan used was built. */
  databaseUpdatedAt: z.string().nullable(),
  /** The image's operating system, when the scanner recognized one. */
  os: z
    .object({
      family: z.string(),
      name: z.string(),
      /** Past its end of life: it gets no more security fixes. */
      endOfLife: z.boolean(),
    })
    .nullable(),
  /** The image holds Java archives, which were not read: their database is a separate download. */
  javaSkipped: z.boolean(),
  /** Made up by the fake driver, never by a real scanner. */
  simulated: z.boolean(),
  summary: imageScanSummary,
  /** Findings past MAX_VULNERABILITY_FINDINGS, counted but not kept. */
  omitted: z.number().int().nonnegative(),
});
export type ImageScan = z.infer<typeof imageScan>;

export const imageScanWithFindings = imageScan.extend({
  findings: z.array(vulnerabilityFinding),
});
export type ImageScanWithFindings = z.infer<typeof imageScanWithFindings>;

/** GET /api/v1/projects/{project}/services/{service}/vulnerabilities */
export const serviceVulnerabilities = z.object({
  /** Apps and databases can be scanned. Null when they can, otherwise why not. */
  unavailable: z.enum(["not_deployed", "not_supported"]).nullable(),
  /** The image the service runs now, to tell whether the latest scan is still about it. */
  runningImageId: z.string().nullable(),
  /** The newest scan, with its findings. */
  latest: imageScanWithFindings.nullable(),
  /** Every kept scan, newest first, without findings. */
  scans: z.array(imageScan),
  /** Where the scanner's database comes from, and when it was last fetched. */
  database: z.object({
    repository: z.string(),
    downloadedAt: z.string().nullable(),
  }),
});
export type ServiceVulnerabilities = z.infer<typeof serviceVulnerabilities>;

/** GET /api/v1/projects/{project}/services/{service}/vulnerabilities/{scan} */
export const imageScanPath = servicePath.extend({ scan: z.string().min(1).max(64) });
