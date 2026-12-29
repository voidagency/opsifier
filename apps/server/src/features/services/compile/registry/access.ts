import type { RegistryAccessLevel } from "@opsifier/contract";
import { registryPatternCovers } from "@opsifier/contract";

/** One access, as far as the registry is concerned. */
export interface OpenedImages {
  name: string;
  /** Whole names, or the start of one followed by `*`. */
  images: readonly string[];
  level: RegistryAccessLevel;
}

export interface RegistryPolicy {
  users: string[];
  actions: string[];
}

/** Never `delete`: what is deleted is deleted from the panel, by the panel's own account. */
const ACTIONS: Record<RegistryAccessLevel, readonly string[]> = {
  pull: ["read"],
  push: ["read", "create", "update"],
};

const startOf = (pattern: string): string | null => (pattern.endsWith("*") ? pattern.slice(0, -1) : null);

/** Whether an access to `opened` opens everything that `pattern` stands for. */
function opensAllOf(opened: string, pattern: string): boolean {
  const start = startOf(pattern);
  if (start === null) {
    return registryPatternCovers(opened, pattern);
  }
  const openedStart = startOf(opened);
  return openedStart !== null && start.startsWith(openedStart);
}

/** `*` stops at a `/`, where the start of a name does not: what comes after one takes a pattern more. */
const wideGlobs = (start: string): string[] => (start === "" ? ["**"] : [`${start}*`, `${start}*/**`]);

const longestOf = (globs: readonly string[]): number => Math.max(0, ...globs.map((glob) => glob.length));

/**
 * One whole name, longer than any wider pattern that takes it in too. Among the patterns that match an
 * image, Zot goes by the longest and by no other, and what stands for `team*` is longer than `team/a`. In
 * brackets a character stands for itself however many times it is there, which makes up the difference.
 */
function exactGlob(name: string, starts: readonly string[]): string {
  const toBeat = longestOf(starts.filter((start) => name.startsWith(start)).flatMap(wideGlobs));
  if (name.length > toBeat) {
    return name;
  }
  const last = name.slice(-1);
  return `${name.slice(0, -1)}[${last.repeat(Math.max(1, toBeat - name.length))}]`;
}

function policiesOn(pattern: string, accesses: readonly OpenedImages[]): RegistryPolicy[] {
  const opened = accesses.filter(({ images }) => images.some((image) => opensAllOf(image, pattern)));
  return (Object.keys(ACTIONS) as RegistryAccessLevel[]).flatMap((level) => {
    const users = opened.filter((access) => access.level === level).map(({ name }) => name);
    return users.length === 0 ? [] : [{ users, actions: [...ACTIONS[level]] }];
  });
}

/**
 * Who may do what, by image. For one image Zot reads the longest pattern that matches and forgets the
 * others, so each pattern names every access that opens what it stands for, and not only those that
 * were given that very pattern. An image no pattern matches is closed to everyone.
 */
export function compileRegistryPolicies(
  accesses: readonly OpenedImages[],
): Record<string, { policies: RegistryPolicy[] }> {
  const patterns = [...new Set(accesses.flatMap(({ images }) => images))].sort();
  const starts = patterns.flatMap((pattern) => startOf(pattern) ?? []);
  return Object.fromEntries(
    patterns.flatMap((pattern) => {
      const start = startOf(pattern);
      const policies = policiesOn(pattern, accesses);
      const globs = start === null ? [exactGlob(pattern, starts)] : wideGlobs(start);
      return globs.map((glob) => [glob, { policies }]);
    }),
  );
}
