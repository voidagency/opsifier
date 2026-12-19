import {
  type DependencyManager,
  type InventoryPackage,
  isPackageName,
  isReleaseVersion,
  type PackageFinding,
  versionJump,
} from "@opsifier/contract";
import { z } from "zod";
import { allows } from "../service-tabs/box-dependencies/ranges";
import { severityOf } from "../service-tabs/box-dependencies/text";
import { readYarnLock } from "../service-tabs/box-dependencies/yarn";
import { filesFor, type LockPair } from "./source";

const requirements = z.record(z.string(), z.string());
const manifest = z.object({
  require: requirements.optional(),
  "require-dev": requirements.optional(),
  dependencies: requirements.optional(),
  devDependencies: requirements.optional(),
  optionalDependencies: requirements.optional(),
});
const pkg = z.object({ name: z.string(), version: z.string(), require: requirements.optional() });
const locked = z.object({ packages: z.array(pkg), "packages-dev": z.array(pkg).optional() });
const advisoryId = z
  .string()
  .max(120)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const advisory = z.object({
  advisoryId,
  cve: advisoryId.nullish(),
  severity: z.string().nullish(),
  affectedVersions: z.string().min(1),
});
const composerReport = z.object({
  advisories: z.union([
    z.array(z.never()).length(0),
    z.record(z.string(), z.union([z.array(advisory), z.record(z.string(), advisory)])),
  ]),
});
const trivyReport = z.object({
  Results: z.array(
    z.object({
      Target: z.string(),
      Packages: z
        .array(
          z.object({
            Name: z.string(),
            Version: z.string(),
            Dev: z.boolean().optional(),
            Relationship: z.string().optional(),
          }),
        )
        .optional(),
      Vulnerabilities: z
        .array(
          z.object({
            PkgName: z.string(),
            InstalledVersion: z.string(),
            VulnerabilityID: advisoryId,
            Severity: z.string(),
            FixedVersion: z.string().optional(),
          }),
        )
        .optional(),
    }),
  ),
});
export interface Audit {
  packages: InventoryPackage[];
  findings: PackageFinding[];
}

const stable = /^v?\d{1,9}\.\d{1,9}\.\d{1,9}$/;

/** Only translate stable release constraints whose meaning is unambiguous. Unknown means human review. */
function composerBound(text: string, version: string): boolean | null {
  const part = text.replace(/@(dev|alpha|beta|rc|stable)$/i, "");
  if (part.startsWith("!=")) {
    const match = composerBound(part.slice(2), version);
    return match === null ? null : !match;
  }
  const exact = /^(>=|<=|>|<|=|==)?v?(\d{1,9}(?:\.\d{1,9}){0,2})$/.exec(part);
  if (exact) {
    const number = exact[2] ?? "";
    return allows(
      (exact[1] ?? "").replace("==", "=") + number + ".0".repeat(3 - number.split(".").length),
      version,
    );
  }
  const tilde = /^~v?(\d{1,9})\.(\d{1,9})$/.exec(part);
  if (tilde) return allows(`>=${tilde[1]}.${tilde[2]}.0 <${Number(tilde[1]) + 1}.0.0`, version);
  if (!/^(?:\*|[~^]?v?\d+(?:\.(?:\d+|[xX*])){0,2})$/.test(part)) return null;
  return allows(part, version);
}

export function matches(manager: DependencyManager, range: string, version: string): boolean | null {
  if (manager !== "composer") return allows(range, version);
  if (!stable.test(version) || !range.trim() || range.length > 2048) return null;
  const alternatives = range.split(/\|\|?/).map((raw) => {
    const value = raw.trim().replace(/([<>!=~^])\s+/g, "$1");
    if (/^v?\d+(?:\.\d+){0,2} +- +v?\d+(?:\.\d+){0,2}$/.test(value)) return allows(value, version);
    const tests = value.split(/[,\s]+/).map((part) => composerBound(part, version));
    return tests.includes(null) ? null : tests.every(Boolean);
  });
  return alternatives.includes(true) ? true : alternatives.includes(null) ? null : false;
}

function item(
  pair: LockPair,
  name: string,
  version: string,
  kind: InventoryPackage["kind"],
): InventoryPackage {
  if (
    !isPackageName(pair.root.manager, name) ||
    !(isReleaseVersion(version) || /^dev-[a-zA-Z0-9_.-]{1,64}$/.test(version))
  )
    throw new Error("Unsupported locked package or version.");
  return { ...pair.root, name, version, kind };
}
type Fix = Pick<PackageFinding, "decision" | "fix">;
const review: Fix = { decision: "review", fix: null };
function nearest(
  dependency: InventoryPackage,
  versions: string[],
  ranges: string[],
  affected: string[],
): Fix {
  if (!stable.test(dependency.version) || !ranges.length) return review;
  const later = versions
    .filter((v) => stable.test(v) && versionJump(dependency.version, v) !== null)
    .sort((a, b) => (versionJump(a, b) ? -1 : versionJump(b, a) ? 1 : 0));
  let outside = false;
  for (const version of later) {
    const safe = affected.map((range) => matches(dependency.manager, range, version));
    if (safe.includes(null)) return review;
    if (safe.includes(true)) continue;
    const allowed = ranges.map((range) => matches(dependency.manager, range, version));
    if (allowed.includes(null)) return review;
    if (allowed.every(Boolean)) return { decision: "compatible", fix: version };
    outside = true;
  }
  return outside ? { decision: "major", fix: null } : review;
}

/** Composer can return a nonzero status for advisories. Invalid, missing or unreachable responses never count as clean. */
export function composerAudit(pair: LockPair, report: unknown, versions: Map<string, string[]>): Audit {
  const root = manifest.parse(JSON.parse(pair.manifest));
  const lock = locked.parse(JSON.parse(pair.lock));
  const data = composerReport.parse(report);
  const all = [...lock.packages, ...(lock["packages-dev"] ?? [])];
  const packages = all.map((p, i) =>
    item(
      pair,
      p.name,
      p.version,
      i >= lock.packages.length
        ? "development"
        : Object.hasOwn(root.require ?? {}, p.name)
          ? "direct"
          : "indirect",
    ),
  );
  const findings: PackageFinding[] = [];
  for (const [name, entries] of Object.entries(data.advisories)) {
    const dependency = packages.find((p) => p.name === name);
    const advisories = Object.values(entries);
    if (!dependency || !advisories.length) throw new Error("Inconsistent Composer audit.");
    const ranges = [root.require, root["require-dev"], ...all.map((p) => p.require)].flatMap((r) =>
      r?.[name] ? [r[name]] : [],
    );
    const fix = nearest(
      dependency,
      versions.get(name) ?? [],
      ranges,
      advisories.map((a) => a.affectedVersions),
    );
    for (const entry of advisories)
      findings.push({
        ...dependency,
        ...fix,
        advisory: entry.cve ?? entry.advisoryId,
        severity: severityOf(entry.severity),
      });
  }
  return { packages, findings };
}

export function javascriptAudit(pair: LockPair, report: unknown): Audit {
  const root = manifest.parse(JSON.parse(pair.manifest));
  const file = filesFor(pair.root)[1];
  const results = trivyReport
    .parse(report)
    .Results.filter((r) => r.Target === file || r.Target.endsWith(`/${file}`));
  if (results.length !== 1 || !results[0]?.Packages?.length)
    throw new Error("The scanner did not read the lockfile.");
  const result = results[0];
  const direct = { ...root.optionalDependencies, ...root.dependencies };
  const npm =
    pair.root.manager === "npm"
      ? z
          .object({
            packages: z
              .record(
                z.string(),
                z.object({
                  version: z.string().optional(),
                  dependencies: requirements.optional(),
                  optionalDependencies: requirements.optional(),
                }),
              )
              .optional(),
          })
          .parse(JSON.parse(pair.lock)).packages
      : undefined;
  const yarn = pair.root.manager === "yarn" ? readYarnLock(pair.lock) : undefined;
  const selectors = new Map<string, string[]>();
  for (const [selector, version] of yarn ?? []) {
    const at = selector.indexOf("@", 1);
    if (at < 1) continue;
    const key = selector.slice(0, at) + "@" + version;
    const list = selectors.get(key) ?? [];
    list.push(selector.slice(at + 1));
    selectors.set(key, list);
  }
  // A matching range alone cannot tell two versions of the same package apart.
  const rootCopy = (name: string, version: string, range: string | undefined) => {
    if (typeof range !== "string") return false;
    const locked = npm?.["node_modules/" + name]?.version ?? yarn?.get(name + "@" + range);
    return (locked === undefined || version === locked) && allows(range, version) === true;
  };
  const packages = results[0].Packages.map((p) => {
    const named = rootCopy(p.Name, p.Version, direct[p.Name]);
    const dev = p.Dev || (!named && rootCopy(p.Name, p.Version, root.devDependencies?.[p.Name]));
    return item(
      pair,
      p.Name,
      p.Version,
      dev ? "development" : named && p.Relationship !== "indirect" ? "direct" : "indirect",
    );
  });
  const issues = result.Vulnerabilities ?? [];
  const findings = issues.map((v) => {
    const dependency = packages.find((p) => p.name === v.PkgName && p.version === v.InstalledVersion);
    if (!dependency) throw new Error("Advisory has no matching locked package.");
    const ranges = Object.entries(npm ?? {}).flatMap(([path, p]) => {
      if (!path) return [];
      const r = p.optionalDependencies?.[dependency.name] ?? p.dependencies?.[dependency.name];
      return r && allows(r, dependency.version) !== false ? [r] : [];
    });
    const lockedRanges = selectors.get(dependency.name + "@" + dependency.version);
    if (lockedRanges) for (const range of lockedRanges) ranges.push(range);
    const own = direct[dependency.name] ?? root.devDependencies?.[dependency.name];
    if (own && dependency.kind !== "indirect") ranges.push(own);
    const fixes = issues
      .filter((other) => other.PkgName === v.PkgName && other.InstalledVersion === v.InstalledVersion)
      .map((issue) => (issue.FixedVersion ?? "").split(/,\s*/).filter((value) => stable.test(value)));
    const candidates = fixes
      .flat()
      .filter((candidate) =>
        fixes.every((group) =>
          group.some(
            (min) =>
              min === candidate ||
              (min.split(".")[0] === candidate.split(".")[0] && !!versionJump(min, candidate)),
          ),
        ),
      );
    return {
      ...dependency,
      ...nearest(dependency, candidates, ranges, []),
      advisory: v.VulnerabilityID,
      severity: severityOf(v.Severity),
    };
  });
  return { packages, findings };
}
