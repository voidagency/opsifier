import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "../../core/config";
import { advisoryCatalog, catalogFindings } from "./catalogs";

const data = {
  id: "LIB-1",
  ecosystem: "npm",
  package: "@example/library",
  affected: ">=1.0.0 <2.0.0",
  severity: "high",
};
it("restricts the source list and validates the entire catalog", () => {
  expect(loadConfig({}).advisorySources).toEqual([]);
  expect(loadConfig({ OPSIFIER_ADVISORY_SOURCES: "one, two" }).advisorySources).toEqual(["one", "two"]);
  for (const value of ["one,one", "../x", "https://example.org", "x,", "a,b,c,d,e,f,g,h,i"])
    expect(() => loadConfig({ OPSIFIER_ADVISORY_SOURCES: value })).toThrow();
  for (const items of [
    [data, data],
    [{ ...data, affected: "unsupported" }],
    [{ ...data, affected: "<2 ||" }],
    [{ ...data, fix: "2.0.0" }],
    [{ ...data, ecosystem: "composer" }],
    [{ ...data, id: "../foo" }],
    Array(1001).fill(data),
  ])
    expect(advisoryCatalog.safeParse({ version: 1, advisories: items }).success).toBe(false);
});
it("matches all JS lock managers and rejects symlinks and oversized catalogs", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "catalog-"));
  try {
    const folder = join(dataDir, "advisories");
    await mkdir(folder);
    const catalog = join(folder, "one.json");
    await writeFile(catalog, JSON.stringify({ version: 1, advisories: [data] }));
    const packages = (["npm", "pnpm", "yarn"] as const).map((manager) => ({
      manager,
      directory: ".",
      kind: "direct" as const,
      name: data.package,
      version: "1.0.0",
    }));
    const read = (source: string) =>
      catalogFindings(
        { dataDir, advisorySources: [source] },
        [...packages, ...packages.map((p) => ({ ...p, version: "2.0.0" }))],
        new AbortController().signal,
      );
    expect((await read("one")).map((v) => v.manager)).toEqual(["npm", "pnpm", "yarn"]);
    await symlink(catalog, join(folder, "link.json"));
    await expect(read("link")).rejects.toThrow();
    await writeFile(catalog, JSON.stringify({ version: 1, advisories: [] }) + " ".repeat(1024 * 1024));
    await expect(read("one")).rejects.toThrow();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
