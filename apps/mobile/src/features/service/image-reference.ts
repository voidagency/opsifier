/**
 * The repository an image reference points at, without its tag or digest. The panel keeps a
 * registry's password for the repository it was typed for only, so changing the tag keeps it and
 * changing the repository asks for it again.
 */
export function repositoryOf(reference: string): string {
  const undigested = reference.trim().split("@", 1)[0] ?? "";
  const slash = undigested.lastIndexOf("/");
  const colon = undigested.lastIndexOf(":");
  return colon > slash ? undigested.slice(0, colon) : undigested;
}
