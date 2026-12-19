import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import {
  type InventoryPackage,
  isPackageName,
  type PackageFinding,
  vulnerabilitySeverity,
} from "@opsifier/contract";
import { z } from "zod";
import type { Config } from "../../core/config";
import { matches } from "./audit";

const limit = 1024 * 1024;
const entry = z
  .strictObject({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/),
    ecosystem: z.enum(["composer", "npm"]),
    package: z.string().max(214),
    affected: z.string().trim().min(1).max(256),
    severity: vulnerabilitySeverity,
  })
  .refine(
    (v) =>
      isPackageName(v.ecosystem, v.package) &&
      v.affected
        .split("||")
        .every((part) => part.trim() && !part.includes("|") && matches(v.ecosystem, part, "1.0.0") !== null),
  );
export const advisoryCatalog = z
  .strictObject({
    version: z.literal(1),
    advisories: z.array(entry).max(1000),
  })
  .refine(
    (v) =>
      new Set(v.advisories.map((a) => [a.ecosystem, a.package, a.id].join(":"))).size === v.advisories.length,
  );

type Settings = Pick<Config, "dataDir" | "advisorySources">;

/** Local operator input only. Limit reads even if a file grows while open. */
async function readLocal(folder: string, id: string, signal: AbortSignal): Promise<unknown> {
  const file = await open(
    join(folder, id + ".json"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw Error("Invalid catalog file.");
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw Error("Catalog changed during read.");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset)));
  } finally {
    await file.close();
  }
}

// Native advisory IDs cannot contain a slash. Disabling a source is not evidence of a fix.
export function sourceEnabled(sources: readonly string[], advisory: string) {
  return !advisory.startsWith("local/") || sources.includes(advisory.split("/")[1] ?? "");
}

export async function catalogFindings(config: Settings, inventory: InventoryPackage[], signal: AbortSignal) {
  if (!config.advisorySources.length) return [];
  const folder = join(config.dataDir, "advisories");
  if (!(await lstat(folder)).isDirectory()) throw Error("Missing advisory directory.");
  const index = new Map<string, InventoryPackage[]>();
  for (const pkg of inventory) {
    const key = (pkg.manager === "composer" ? "composer" : "npm") + ":" + pkg.name.toLowerCase();
    const group = index.get(key) ?? [];
    group.push(pkg);
    index.set(key, group);
  }
  const findings: PackageFinding[] = [];
  for (const source of config.advisorySources) {
    signal.throwIfAborted();
    const catalog = advisoryCatalog.parse(await readLocal(folder, source, signal));
    for (const item of catalog.advisories) {
      const packages = index.get(item.ecosystem + ":" + item.package.toLowerCase()) ?? [];
      for (const pkg of packages) {
        const affected = matches(pkg.manager, item.affected, pkg.version);
        if (affected === null) throw Error("Unsupported package version.");
        if (!affected) continue;
        if (findings.length >= 5000) throw Error("Too many supplemental findings.");
        findings.push({
          ...pkg,
          advisory: ["local", source, item.id].join("/"),
          severity: item.severity,
          decision: "review",
          fix: null,
        });
      }
    }
  }
  return findings;
}
