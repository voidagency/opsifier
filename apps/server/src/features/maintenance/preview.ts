import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { type CopyPreview, projectName, maintenanceRef as ref } from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { requireProject } from "../services/service";

export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const bytes = z.number().int().nonnegative();
export const version = z.string().regex(/^\d{1,8}\.\d{1,8}\.\d{1,8}$/);
const metadata = z.strictObject({
  projectCreatedAt: z.iso.datetime(),
  revision: ref,
  connection: ref,
  policy: ref,
  exclusions: z.array(ref).min(1).max(128),
  observedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  sources: z
    .array(
      z.strictObject({
        id: ref,
        active: z.boolean(),
        readOnly: z.boolean(),
        family: ref,
        version,
        estimatedBytes: bytes,
      }),
    )
    .max(16),
  target: z.strictObject({
    id: ref,
    environment: z.enum(["staging", "production"]),
    fresh: z.boolean(),
    isolated: z.boolean(),
    availableBytes: bytes,
  }),
  loadAcceptable: z.boolean(),
  sanitizationAvailable: z.boolean(),
});
export type Metadata = z.infer<typeof metadata>;

/** Fixed operator directory. No client-supplied file names, URLs, credentials or database rows. */
export function attestation<T>(d: AppDeps, project: string, kind: string, schema: z.ZodType<T>): T | null {
  try {
    const folder = join(d.config.dataDir, "maintenance");
    if (!lstatSync(folder).isDirectory()) return null;
    const path = join(folder, projectName.parse(project) + "." + ref.parse(kind) + ".json");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 256 * 1024) return null;
      const b = Buffer.alloc(stat.size + 1);
      if (readSync(fd, b, 0, b.length, 0) !== stat.size) return null;
      return schema.parse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(b.subarray(0, stat.size))),
      );
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
export function inspectPreview(d: AppDeps, project: string, actor: string): CopyPreview {
  const created = requireProject(d, project).createdAt.toISOString();
  const raw = attestation(d, project, "preview", metadata);
  const m = raw?.projectCreatedAt === created ? raw : null;
  const active = m?.sources.filter((s) => s.active) ?? [];
  const source = active.length === 1 ? active[0] : undefined;
  const blockers: string[] = [];
  if (!m) blockers.push("metadata_unavailable");
  else {
    const start = Date.parse(m.observedAt),
      end = Date.parse(m.expiresAt);
    if (start < Date.parse(created) || start > d.now() || end <= d.now() || end - start > 86400000)
      blockers.push("invalid_window");
    if (!source || new Set(m.sources.map((s) => s.id)).size !== m.sources.length)
      blockers.push("ambiguous_source");
    if (source && !source.readOnly) blockers.push("source_writable");
    if (
      m.target.environment !== "staging" ||
      !m.target.fresh ||
      !m.target.isolated ||
      m.sources.some((s) => s.id === m.target.id)
    )
      blockers.push("unsafe_target");
    if (!m.loadAcceptable || !source?.estimatedBytes || m.target.availableBytes < source.estimatedBytes)
      blockers.push("capacity");
    if (!m.sanitizationAvailable) blockers.push("no_sanitizer");
  }
  return {
    id: digest([project, created, actor, m]),
    projectCreatedAt: created,
    actor,
    source: source?.id ?? null,
    target: m?.target.id ?? null,
    family: source?.family ?? null,
    version: source?.version ?? null,
    revision: m?.revision ?? null,
    connection: m?.connection ?? null,
    policy: m?.policy ?? null,
    exclusions: m?.exclusions ?? [],
    estimatedBytes: source?.estimatedBytes ?? null,
    availableBytes: m?.target.availableBytes ?? null,
    expiresAt: m?.expiresAt ?? null,
    blockers,
  };
}
