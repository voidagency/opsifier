import { z } from "zod";
import { projectName } from "./common";
import { branchSpec, dependencyRoot } from "./dependency-watch";
import { isRepositoryPath } from "./service-tabs/box-repository";

/** These fields are evidence, never storage for provider credentials. */
const sensitive =
  /(?:password|passwd|passphrase|secret|api[-_ ]?key|token|authorization|bearer|private[-_ ]?key|mot de passe|gh[pousr]_|github_pat_|AKIA[A-Z0-9]|-----BEGIN|:\/\/[^/\s]*@|[A-Za-z0-9_+-]{40,})/i;
const phrase = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((s) => !sensitive.test(s) && !/[^\x20-\x7eÀ-ž]/.test(s), "Use a description without credentials.");
const name = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/)
  .refine((s) => !sensitive.test(s));
const file = phrase.refine(
  (s) => isRepositoryPath(s) && /^[a-zA-Z0-9._/-]+$/.test(s) && !s.split("/").includes(".git"),
);
const pagePath = phrase.refine(
  (s) => /^\/[a-zA-Z0-9._~/-]*$/.test(s) && !s.includes("//") && !s.split("/").includes(".."),
);
const command = phrase.refine(
  (s) => /^[a-zA-Z0-9_./-][ a-zA-Z0-9_./:@=-]*$/.test(s),
  "Use a command and plain arguments.",
);
const texts = z.array(phrase).max(30).default([]);
export const projectManifest = z.strictObject({
  version: z.literal(1),
  roots: z.array(dependencyRoot).min(1).max(10),
  tests: z.array(command).min(1).max(30),
  playwright: z.strictObject({ config: file, readOnlySpecs: z.array(file).max(100) }).optional(),
  critical: z.strictObject({ file, command }).optional(),
  checks: z.strictObject({
    pages: z
      .array(
        z.strictObject({
          path: pagePath,
          status: z.number().int().min(100).max(599).default(200),
          redirects: z.array(pagePath).max(8).default([]),
          title: z.boolean().default(true),
          h1: z.boolean().default(true),
          includes: texts,
          excludes: texts,
        }),
      )
      .min(1)
      .max(50),
    headers: z.array(name).max(30).default([]),
    forbidden: z.array(pagePath).max(30).default([]),
    outage: texts,
    robots: z.boolean().default(false),
    sitemap: pagePath.optional(),
    certificateDays: z.number().int().min(1).max(365).default(14),
    timeoutMs: z.number().int().min(100).max(30000).default(10000),
    cache: z.enum(["none", "query", "no-cache"]).default("none"),
  }),
  build: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("docker"), dockerfile: file, tag: phrase.regex(/^[\w.{}-]+$/) }),
    z.strictObject({ kind: z.literal("capistrano"), stages: z.array(name).min(1).max(10) }),
  ]),
  minimum: z
    .array(
      z.strictObject({
        name: phrase.regex(/^(?:@?[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+$/),
        version: z.string().regex(/^\d+\.\d+\.\d+$/),
      }),
    )
    .max(100),
});
export type ProjectManifest = z.infer<typeof projectManifest>;

export const autonomy = z.enum([
  "production",
  "approval",
  "paused",
  "on_site",
  "no_production",
  "named_approval",
]);
export const mergePolicy = z.enum(["green", "approval", "never"]);
export const projectHazard = z.enum([
  "shared_opcache",
  "restore_php_handler",
  "nginx_cache",
  "cdn_cache",
  "single_deployment",
  "executable_permissions",
  "rollback_reinstalls",
  "release_directory",
  "verify_backup",
  "source_download",
  "staging_overrides",
  "local_build_tools",
  "database_upgrade",
  "sitemap_permissions",
  "branch_drift",
  "verify_served_image",
  "start_first",
  "image_tag",
  "native_libraries",
  "restore_database",
  "module_state",
  "interactive_login",
  "locked_versions",
  "no_json_api",
  "aligned_packages",
  "existing_findings",
  "database_configuration",
  "external_dns",
  "short_lived_copy",
  "blocked_checks",
  "manual_scanner",
  "verify_provider",
  "human_closure",
  "reopened_ticket",
  "private_notes",
  "public_reply",
  "redact_evidence",
  "no_environment_values",
  "time_window",
  "pr_evidence",
  "read_only_tests",
  "utc_schedule",
  "private_routes",
  "local_sso",
]);
declare const URL: new (
  value: string,
) => { protocol: string; origin: string; hostname: string; port: string };
const origin = z
  .string()
  .max(255)
  .refine((value) => {
    try {
      const u = new URL(value);
      return (
        u.protocol === "https:" &&
        u.origin === value &&
        u.port === "" &&
        /^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(u.hostname) &&
        !sensitive.test(value)
      );
    } catch {
      return false;
    }
  }, "Use a public HTTPS origin without a path or credentials.");
const hour = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const window = z
  .strictObject({ days: z.array(z.number().int().min(1).max(7)).min(1).max(7), start: hour, end: hour })
  .refine((w) => w.start < w.end);
export const panelProfile = z
  .strictObject({
    autonomy,
    decidedOn: z.iso.date(),
    decisionSource: phrase,
    approvers: z.strictObject({
      role: z.enum(["admin", "maintainer", "operator"]),
      userIds: z.array(name).max(30),
    }),
    merge: mergePolicy.default("green"),
    windows: z.array(window).max(30),
    blackouts: z.array(window).max(30),
    targets: z
      .array(
        z.strictObject({
          role: z.enum(["production", "staging"]),
          origin,
          hosting: z.enum(["control_panel", "cpanel", "heroku", "customer", "other"]),
          accessRef: name,
          requiredEvidence: z
            .array(
              z.strictObject({
                rule: name.max(64),
                ruleVersion: name.max(64),
              }),
            )
            .min(1)
            .max(5)
            .refine((items) => new Set(items.map((item) => item.rule)).size === items.length)
            .optional(),
        }),
      )
      .min(1)
      .max(20),
    branches: z
      .array(name)
      .min(1)
      .max(30)
      .refine((ids) => new Set(ids).size === ids.length),
    trackerProjects: z.array(name).max(100),
    supervisor: phrase,
    host: phrase,
    cdn: phrase.nullable(),
    hazards: z.array(projectHazard).max(64),
  })
  .refine((p) => p.autonomy !== "named_approval" || p.approvers.userIds.length > 0, {
    path: ["approvers", "userIds"],
    message: "Choose a named approver.",
  });
export type PanelProfile = z.infer<typeof panelProfile>;
export const validatedManifest = z.object({
  id: name,
  commit: z.string().regex(/^[a-f0-9]{40,64}$/),
  manifest: projectManifest,
});
export type ValidatedManifest = z.infer<typeof validatedManifest>;
export const profileDocument = z.object({
  projectName,
  profile: panelProfile.nullable(),
  updatedAt: z.iso.datetime().nullable(),
  branches: z.array(branchSpec.extend({ id: name })),
  manifests: z.array(validatedManifest),
  missing: z.array(z.string()),
});
export type ProfileDocument = z.infer<typeof profileDocument>;
