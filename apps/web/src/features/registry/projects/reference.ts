export interface ImageName {
  /** The address of its registry and its name, without a version. */
  name: string;
  /** Null when none is written, which Docker reads as `latest`. */
  tag: string | null;
  digest: string | null;
}

/** What is written in front of an image's version, and that version. */
export function readImage(written: string): ImageName {
  const [named = "", digest = null] = written.trim().split("@");
  const colon = named.lastIndexOf(":");
  // A colon before the last slash is the port of a registry.
  return colon > named.lastIndexOf("/")
    ? { name: named.slice(0, colon), tag: named.slice(colon + 1), digest }
    : { name: named, tag: null, digest };
}

/** The registry an image is written to come from, or null when it names none. */
export function addressIn({ name }: ImageName): string | null {
  const slash = name.indexOf("/");
  return slash <= 0 ? null : name.slice(0, slash);
}
