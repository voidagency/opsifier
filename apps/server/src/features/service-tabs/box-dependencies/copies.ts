import {
  type DependencyManager,
  type DependencyPackage,
  isPackageName,
  isReleaseVersion,
} from "@opsifier/contract";
import { parse } from "yaml";
import type { ProjectFindings } from "./manager";
import { readNpmLock } from "./npm";
import { allows } from "./ranges";
import { yarnResolutions } from "./yarn";

type Copy = NonNullable<DependencyPackage["copies"]>[number];
/** Keep the parent path or lock selector separate from the version requested by the root. */
export function withCopies(
  manager: DependencyManager,
  raw: string,
  findings: ProjectFindings,
): ProjectFindings {
  if (!raw || manager === "composer") return findings;
  const packages = new Map(findings.packages.map((p) => [p.name, p]));
  const copies = new Map<string, Copy[]>();
  let partial = false;
  let total = 0;
  const add = (name: string, version: string | undefined, path: string, root: boolean) => {
    const pkg = packages.get(name);
    if (!pkg || !version || !isReleaseVersion(version) || !isPackageName("npm", name)) return;
    if (!/^[\w@/.:+ ^*|<>=~()-]{1,512}$/.test(path)) return;
    const list = copies.get(name) ?? [];
    if (list.length >= 100 || total >= 5000) {
      partial = true;
      return;
    }
    const direct = root && pkg.direct && pkg.current === version && !list.some((c) => c.direct);
    if (!list.some((c) => c.path === path && c.version === version)) {
      total++;
      list.push({ version, path, direct, advisories: [] });
    }
    copies.set(name, list);
  };
  if (manager === "npm") {
    for (const [name, list] of readNpmLock(raw).copies)
      for (const entry of list) add(name, entry.version, entry.path, entry.path === `node_modules/${name}`);
  } else if (manager === "yarn") {
    for (const { patterns, version } of yarnResolutions(raw)) {
      const entries = new Map<string, { selector: string; root: boolean }>();
      for (const selector of patterns) {
        const at = selector.indexOf("@", 1);
        if (at < 1) continue;
        const name = selector.slice(0, at);
        const range = selector.slice(at + 1);
        if (!/^[v0-9xX ~^<>=*|.-]+$/.test(range)) continue;
        const root = range === packages.get(name)?.constraint;
        if (root || !entries.has(name)) entries.set(name, { selector, root });
      }
      for (const [name, { selector, root }] of entries) {
        add(name, version, `yarn.lock:${selector}`, root);
      }
    }
  } else {
    const lock = parse(raw, { maxAliasCount: 0, uniqueKeys: true });
    for (const key of Object.keys(lock?.snapshots ?? lock?.packages ?? {})) {
      const match = /^\/?((?:@[^/]+\/)?[^/@]+)[@/](\d[\w.+-]*)(?:\(.*\))?$/.exec(key);
      if (match?.[1]) add(match[1], match[2], `pnpm-lock.yaml:${match[1]}@${match[2]}`, true);
    }
  }
  for (const issue of findings.advisories) {
    const list = copies.get(issue.packageName);
    if (!list?.length) continue;
    const affected = list.filter((c) => issue.affected && allows(issue.affected, c.version) === true);
    if (
      list.length > 1 &&
      (!affected.length || list.some((c) => !issue.affected || allows(issue.affected, c.version) === null))
    )
      partial = true;
    for (const copy of affected) copy.advisories.push(issue.id);
  }
  return {
    ...findings,
    advisoriesProblem: partial
      ? (findings.advisoriesProblem ?? "Some installed copies could not be matched to advisory ranges.")
      : findings.advisoriesProblem,
    packages: findings.packages.map((pkg) => {
      const list = copies.get(pkg.name);
      return list?.length ? { ...pkg, copies: list } : pkg;
    }),
  };
}
