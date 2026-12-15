import { type DependencyManager, isReleaseVersion, versionJump } from "@opsifier/contract";

/** One version and nothing else, with or without the `=` or `v` some put in front of it. */
const EXACT = /^[=v\s]*(\d+(?:\.\d+){0,3})(?:[-+][0-9A-Za-z.+-]+)?$/;
/** A `~` in front of one version, with the numbers it has. */
const TILDE = /^~\s*v?(\d+(?:\.\d+){0,3})(?:[-+][0-9A-Za-z.+-]+)?$/;
/** A whole dependency from somewhere else than the registry: an address, a folder, another name. */
const ELSEWHERE =
  /^(?:npm|file|link|portal|patch|workspace|catalog|git|github|gitlab|bitbucket|https?|ssh)[:+]|\//i;

const canBeWidened = (constraint: string, version: string): boolean =>
  isReleaseVersion(version) && !ELSEWHERE.test(constraint.trim());

/**
 * What to write in a manifest so that it allows a version it did not, in the style it already had: an
 * exact version stays exact, a `~` keeps as many numbers as it had, and everything else gets a `^`.
 * Null for a dependency that does not follow a version at all.
 */
export function widened(constraint: string, version: string, manager: DependencyManager): string | null {
  const old = constraint.trim();
  if (!canBeWidened(old, version)) {
    return null;
  }
  const bare = version.replace(/^v/, "");
  const exact = EXACT.exec(old)?.[1];
  // To Composer `1.2` is the version 1.2.0. To the others it is any 1.2.
  if (exact !== undefined && (manager === "composer" || exact.split(".").length > 2)) {
    return bare;
  }
  const tilde = TILDE.exec(old)?.[1];
  if (tilde !== undefined) {
    // A pre-release is only allowed by a range that names it.
    const numbers = /^[\d.]+$/.test(bare) ? bare.split(".").slice(0, tilde.split(".").length) : [bare];
    return `~${numbers.join(".")}`;
  }
  return `^${bare}`;
}

/** The end of a pre-release, such as `2.0.0-beta.1`. What follows a `+` is only a build's label. */
const isPreRelease = (version: string): boolean => /^v?[\d.]+-/.test(version);

/** Whether a version comes after another, for versions that are numbers. A branch comes after nothing. */
export function isNewer(candidate: string, than: string): boolean {
  if (versionJump(than, candidate) !== null) {
    return true;
  }
  const sameNumbers =
    isReleaseVersion(candidate) && isReleaseVersion(than) && versionJump(candidate, than) === null;
  return sameNumbers && isPreRelease(than) && !isPreRelease(candidate);
}

/** The newest version there is, when the project does not get it as it stands but can be made to allow it. */
export function beyondReach(
  newest: string | null,
  {
    constraint,
    current,
    compatible,
  }: { constraint: string | null; current: string; compatible: string | null },
): string | null {
  return newest !== null &&
    constraint !== null &&
    newest !== compatible &&
    isNewer(newest, compatible ?? current) &&
    canBeWidened(constraint, newest)
    ? newest
    : null;
}
