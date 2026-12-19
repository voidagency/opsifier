import { z } from "zod";
import { projectName } from "./common";
import { dependencyManager, isPackageName } from "./service-tabs/box-dependencies";
import { gitBranch, isRepositoryPath } from "./service-tabs/box-repository";
import { vulnerabilitySeverity } from "./service-tabs/vulnerabilities";

export const dependencyRoot = z.strictObject({
  directory: z
    .string()
    .max(512)
    .refine(
      (value) =>
        value === "." ||
        (isRepositoryPath(value) && /^[a-zA-Z0-9_./-]+$/.test(value) && !value.split("/").includes(".git")),
    ),
  manager: dependencyManager,
});
export type DependencyRoot = z.infer<typeof dependencyRoot>;

export const trackedGitProviders = ["github", "bitbucket", "gitlab"] as const;
export const branchSpec = z.strictObject({
  provider: z.enum(trackedGitProviders),
  repository: z
    .string()
    .max(200)
    .regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/, "Use owner/repository"),
  branch: gitBranch,
  role: z.enum(["production", "staging", "development", "other"]),
  roots: z
    .array(dependencyRoot)
    .min(1)
    .max(10)
    .refine(
      (roots) =>
        new Set(roots.map((root) => JSON.stringify([root.directory, root.manager === "composer"]))).size ===
        roots.length,
      "Use one lockfile per ecosystem and directory",
    ),
  expiresAt: z.iso.datetime(),
});
export type BranchSpec = z.infer<typeof branchSpec>;

/** Only an administrator linking a repository supplies a credential. Responses never include it. */
export const trackBranchRequest = branchSpec.extend({
  token: z
    .string()
    .min(1)
    .max(4096)
    .regex(/^[!-~]+$/)
    .optional(),
});
export type TrackBranchRequest = z.infer<typeof trackBranchRequest>;

export const inventoryPackage = z.object({
  manager: dependencyManager,
  directory: z.string(),
  name: z.string(),
  version: z.string(),
  kind: z.enum(["direct", "indirect", "development"]),
});
export type InventoryPackage = z.infer<typeof inventoryPackage>;

export const packageFinding = inventoryPackage.extend({
  advisory: z.string(),
  severity: vulnerabilitySeverity,
  fix: z.string().nullable(),
  decision: z.enum(["compatible", "major", "review"]),
});
export type PackageFinding = z.infer<typeof packageFinding>;

export const trackedBranch = branchSpec.extend({
  id: z.string(),
  projectName,
  privateAccess: z.boolean(),
  commit: z.string().nullable(),
  checkedAt: z.iso.datetime().nullable(),
  error: z.string().nullable(),
  packageCount: z.number().int(),
  findings: z.array(packageFinding),
});
export type TrackedBranch = z.infer<typeof trackedBranch>;
export const trackedBranches = z.object({ items: z.array(trackedBranch) });
export const inventoryQuery = z.object({
  commit: z
    .string()
    .regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/)
    .optional(),
  name: z.string().refine((name) => isPackageName("composer", name) || isPackageName("npm", name)),
  range: z.string().trim().min(1).max(256).optional(),
});
export const inventoryMatch = inventoryPackage.extend({
  projectName,
  provider: branchSpec.shape.provider,
  repository: z.string(),
  branch: gitBranch,
  commit: z.string(),
  checkedAt: z.iso.datetime(),
  stale: z.boolean(),
});
export const inventoryMatches = z.object({ items: z.array(inventoryMatch) });
export type InventoryMatch = z.infer<typeof inventoryMatch>;

export const branchAudit = z.object({
  id: z.string(),
  commit: z.string(),
  checkedAt: z.iso.datetime(),
  databaseAt: z.iso.datetime(),
  added: z.array(packageFinding),
  fixed: z.array(packageFinding),
  unchanged: z.number().int(),
});
export type BranchAudit = z.infer<typeof branchAudit>;
export const branchHistory = z.object({ items: z.array(branchAudit) });
export const branchException = z.object({
  id: z.string(),
  finding: packageFinding,
  kind: z.enum(["false_positive", "accepted_risk"]),
  reason: z.string(),
  createdAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
});
export type BranchException = z.infer<typeof branchException>;
export const branchExceptions = z.object({ items: z.array(branchException) });
