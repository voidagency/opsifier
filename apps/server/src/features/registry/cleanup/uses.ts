import { createHash } from "node:crypto";
import type { AppDeps } from "../../../core/context";
import type { LinkImageUse } from "../../../core/link/protocol";
import { listNeeds } from "../users";
import type { Version } from "./versions";

const fingerprintOf = (name: string): string =>
  createHash("sha256").update(name).digest("base64url").slice(0, 22);

/** What is known to be needed, to ask of one version after the other. In doubt, it is. */
export class Uses {
  /** By image, the names of the versions that are needed. Null when any may be. */
  private readonly images = new Map<string, Set<string> | null>();

  constructor(told: Iterable<LinkImageUse> = []) {
    for (const { image, versions } of told) {
      this.add(image, versions);
    }
  }

  private add(image: string, versions: readonly string[] | null): void {
    const known = this.images.get(image);
    if (known === null || versions === null) {
      this.images.set(image, null);
      return;
    }
    const names = known ?? new Set();
    for (const version of versions) {
      names.add(version);
    }
    this.images.set(image, names);
  }

  need(image: string, versions: readonly string[] | null): void {
    this.add(fingerprintOf(image), versions?.map(fingerprintOf) ?? null);
  }

  has(image: string, { tag, digest, manifests }: Pick<Version, "tag" | "digest" | "manifests">): boolean {
    const names = this.images.get(fingerprintOf(image));
    return (
      names === null ||
      (names !== undefined && [tag, digest, ...manifests].some((name) => names.has(fingerprintOf(name))))
    );
  }

  list(): LinkImageUse[] {
    return [...this.images].map(([image, versions]) => ({
      image,
      versions: versions === null ? null : [...versions],
    }));
  }
}

/** What the services of this server need, whichever registry it is in. */
export async function usesHere(
  deps: Pick<AppDeps, "config" | "db" | "docker" | "secrets">,
): Promise<LinkImageUse[]> {
  const uses = new Uses();
  for (const { needs } of await listNeeds(deps)) {
    for (const { image, tag, digest } of needs) {
      const names = [tag, digest].filter((name) => name !== null);
      // Without its registry's address as well: a registry is reached on more names than it knows of.
      for (const name of [image, image.slice(image.indexOf("/") + 1)]) {
        uses.need(name, names.length === 0 ? null : names);
      }
    }
  }
  return uses.list();
}
