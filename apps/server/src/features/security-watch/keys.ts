import { createHash } from "node:crypto";
import {
  type DependencyReport,
  VULNERABILITY_SEVERITIES,
  type VulnerabilityCounts,
  type VulnerabilityFinding,
  type VulnerabilitySeverity,
  type WatchSource,
} from "@opsifier/contract";
import { customAlphabet } from "nanoid";

/** One vulnerability as a scan or a check found it, before the watch compares it with what it had. */
/**
 * Ids of results, surveys and exceptions: letters and digits only, since they are typed after a command
 * (`scan diff --from <id>`, `scan exceptions end <id>`), where one that started with a dash would read
 * as an option.
 */
export const watchId = customAlphabet("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz", 21);

export const exceptionKey = (projectName: string, serviceName: string, key: string) =>
  JSON.stringify([projectName, serviceName, key]);

export interface FoundVulnerability {
  key: string;
  source: WatchSource;
  advisory: string;
  packageName: string;
  installedVersion: string;
  location: string;
  severity: VulnerabilitySeverity;
  fixedVersion: string | null;
  title: string | null;
  url: string | null;
}

/**
 * What makes a vulnerability the same from one survey to the next: the advisory, the package, the
 * version installed and where it is. JSON, so that no character in one part can pass for a separator.
 */
export const watchKey = (
  source: WatchSource,
  advisory: string,
  packageName: string,
  installedVersion: string,
  location: string,
): string => JSON.stringify([source, advisory, packageName, installedVersion, location]);

/**
 * A package of the system is where the system keeps its packages, whatever release of the system it
 * is: an image moved to a newer base keeps the key of what it still has. A library is the file it was
 * read from.
 */
export function imageLocation(
  finding: Pick<VulnerabilityFinding, "kind" | "type" | "packagePath" | "target">,
): string {
  if (finding.kind === "os") {
    return `os:${finding.type ?? "system"}`;
  }
  return finding.packagePath ?? finding.target;
}

const rank = (severity: VulnerabilitySeverity): number => VULNERABILITY_SEVERITIES.indexOf(severity);

/** The order of a list for somebody to act on: the worst, then service by service. */
export const worstFirst = (
  one: { severity: VulnerabilitySeverity; serviceName: string; advisory: string; packageName: string },
  other: { severity: VulnerabilitySeverity; serviceName: string; advisory: string; packageName: string },
): number =>
  rank(one.severity) - rank(other.severity) ||
  one.serviceName.localeCompare(other.serviceName, "en") ||
  one.advisory.localeCompare(other.advisory, "en") ||
  one.packageName.localeCompare(other.packageName, "en");

/** True when `severity` is `threshold` or worse. Unrated is the least of all. */
export const atLeast = (severity: VulnerabilitySeverity, threshold: VulnerabilitySeverity): boolean =>
  rank(severity) <= rank(threshold);

/** The same key twice, as a scanner may give it for two files of one package, keeps the worse. */
function byKey(found: readonly FoundVulnerability[]): FoundVulnerability[] {
  const kept = new Map<string, FoundVulnerability>();
  for (const item of found) {
    const before = kept.get(item.key);
    if (before === undefined || rank(item.severity) < rank(before.severity)) {
      kept.set(item.key, item);
    }
  }
  return [...kept.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export function fromImageFindings(findings: readonly VulnerabilityFinding[]): FoundVulnerability[] {
  return byKey(
    findings.map((finding) => {
      const location = imageLocation(finding);
      return {
        key: watchKey("image", finding.id, finding.packageName, finding.installedVersion, location),
        source: "image",
        advisory: finding.id,
        packageName: finding.packageName,
        installedVersion: finding.installedVersion,
        location,
        severity: finding.severity,
        fixedVersion: finding.fixedVersion,
        title: finding.title,
        url: finding.url,
      };
    }),
  );
}

/**
 * The advisories of every project of a box's workspace. A project whose advisories could not be read,
 * or whose list was cut, makes the result partial: what it lacks is not taken as fixed.
 */
export function fromDependencyReport(report: DependencyReport): {
  found: FoundVulnerability[];
  partial: boolean;
} {
  const found: FoundVulnerability[] = [];
  let partial = report.projectsOmitted > 0;
  for (const project of report.projects) {
    if (project.advisoriesProblem !== null || project.omitted > 0) {
      partial = true;
    }
    const base = `${project.manager}:${project.folder}`;
    for (const advisory of project.advisories) {
      const pkg = project.packages.find(({ name }) => name === advisory.packageName);
      const matched = pkg?.copies?.filter((c) => c.advisories.includes(advisory.id)) ?? [];
      for (const copy of matched.length ? matched : [null]) {
        const installed =
          copy?.version ?? (pkg?.copies?.length && pkg.copies.length > 1 ? "" : (pkg?.current ?? ""));
        const location = copy && !copy.direct ? `${base}:${copy.path}` : base;
        found.push({
          key: watchKey("dependencies", advisory.id, advisory.packageName, installed, location),
          source: "dependencies",
          advisory: advisory.id,
          packageName: advisory.packageName,
          installedVersion: installed,
          location,
          severity: advisory.severity,
          fixedVersion: null,
          title: advisory.title,
          url: advisory.url,
        });
      }
    }
  }
  return { found: byKey(found), partial };
}

/** The SHA-256 of the keys, sorted: two results with the same fingerprint found exactly the same. */
export function fingerprintOf(keys: Iterable<string>): string {
  const hash = createHash("sha256");
  for (const key of [...keys].sort()) {
    hash.update(key);
    hash.update("\n");
  }
  return hash.digest("hex");
}

export function countBySeverity(items: Iterable<{ severity: VulnerabilitySeverity }>): VulnerabilityCounts {
  const counts: VulnerabilityCounts = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
  for (const { severity } of items) {
    counts[severity] += 1;
  }
  return counts;
}

/** Where a key stands between two results: what the second has that the first had not, and so on. */
export interface KeyDiff {
  added: string[];
  removed: string[];
  kept: string[];
}

/**
 * The gap between what a service had and what it has. A partial result says nothing of what it did
 * not list, so nothing is removed on its word.
 */
export function diffKeys(before: ReadonlySet<string>, after: ReadonlySet<string>, partial: boolean): KeyDiff {
  const added: string[] = [];
  const kept: string[] = [];
  for (const key of after) {
    (before.has(key) ? kept : added).push(key);
  }
  const removed = partial ? [] : [...before].filter((key) => !after.has(key));
  if (partial) {
    kept.push(...[...before].filter((key) => !after.has(key)));
  }
  return { added: added.sort(), removed: removed.sort(), kept: kept.sort() };
}

/** A finding's life, in the numbers of its service's results. */
export interface Interval {
  key: string;
  firstSeq: number;
  goneSeq: number | null;
}

export const presentAt = ({ firstSeq, goneSeq }: Omit<Interval, "key">, seq: number): boolean =>
  firstSeq <= seq && (goneSeq === null || goneSeq > seq);

/**
 * What changed from result `from` to result `to`, by key. With no `from`, everything `to` has is new:
 * the first result of a service is its starting point.
 */
export function classify<T extends Interval>(
  intervals: readonly T[],
  from: number | null,
  to: number,
): { added: T[]; removed: T[]; kept: T[] } {
  const atFrom = new Map<string, T>();
  const atTo = new Map<string, T>();
  for (const interval of intervals) {
    if (from !== null && presentAt(interval, from)) {
      atFrom.set(interval.key, interval);
    }
    if (presentAt(interval, to)) {
      atTo.set(interval.key, interval);
    }
  }
  const added: T[] = [];
  const kept: T[] = [];
  for (const [key, interval] of atTo) {
    (atFrom.has(key) ? kept : added).push(interval);
  }
  const removed = [...atFrom].filter(([key]) => !atTo.has(key)).map(([, interval]) => interval);
  const order = (a: T, b: T) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return { added: added.sort(order), removed: removed.sort(order), kept: kept.sort(order) };
}
