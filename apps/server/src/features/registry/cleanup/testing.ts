import { createHash } from "node:crypto";
import type { RegistryCleanupSettings } from "@opsifier/contract";
import type { Version } from "./versions";

export const DAY = 86_400_000;
/** A moment of the afternoon, for the pure parts to be asked about. */
export const NOW = Date.parse("2026-06-15T14:00:00.000Z");
export const daysAgo = (days: number, now = NOW): string => new Date(now - days * DAY).toISOString();
export const digestOf = (text: string): string => `sha256:${createHash("sha256").update(text).digest("hex")}`;

/** A version sent as many days ago, built then as well, and never downloaded. */
export function versionOf(tag: string, sentDaysAgo: number, overrides: Partial<Version> = {}): Version {
  const digest = overrides.digest ?? digestOf(tag);
  return {
    tag,
    digest,
    bytes: 1,
    pushedAt: daysAgo(sentDaysAgo),
    builtAt: daysAgo(sentDaysAgo),
    downloadedAt: null,
    downloads: 0,
    manifests: [digest],
    pieces: [],
    ...overrides,
  };
}

export const settingsOf = (overrides: Partial<RegistryCleanupSettings> = {}): RegistryCleanupSettings => ({
  rules: [],
  production: [],
  downloadedDays: 90,
  untaggedDays: null,
  ...overrides,
});
