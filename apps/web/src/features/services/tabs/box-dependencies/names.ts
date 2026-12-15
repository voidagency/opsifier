import type { DependencyManager } from "@opsifier/contract";

/** Package managers by the name they go by. */
export const MANAGER_NAMES: Readonly<Record<DependencyManager, string>> = {
  composer: "Composer",
  npm: "npm",
  pnpm: "pnpm",
  yarn: "Yarn",
};

/** What each manager reads, and what an update rewrites. */
export const MANIFESTS: Readonly<Record<DependencyManager, string>> = {
  composer: "composer.json",
  npm: "package.json",
  pnpm: "package.json",
  yarn: "package.json",
};

export const LOCK_FILES: Readonly<Record<DependencyManager, string>> = {
  composer: "composer.lock",
  npm: "package-lock.json",
  pnpm: "pnpm-lock.yaml",
  yarn: "yarn.lock",
};
