import type { ListedVersion, Listing } from "./wire";

/** What a copy knows of a version of its original, which it goes on knowing once that one is lost. */
export interface Noted {
  digest: string;
  bytes: number;
  sentAt: string | null;
  downloadedAt: string | null;
  /** Since when the original no longer has it. */
  goneSince: string | null;
}

type Tags<T> = Map<string, T>;
/** By image, then by tag. */
export type Notes = Map<string, Tags<Noted>>;
export type Held = Map<string, Tags<ListedVersion>>;

export interface VersionName {
  image: string;
  tag: string;
}

export interface Missing extends VersionName {
  digest: string;
  bytes: number;
  sentAt: string | null;
}

export const keyOfVersion = ({ image, tag }: VersionName): string => `${image}:${tag}`;

export const heldIn = ({ images }: Pick<Listing, "images">): Held =>
  new Map(images.map(({ name, versions }) => [name, new Map(versions.map((one) => [one.tag, one]))]));

export const countOf = (held: ReadonlyMap<string, ReadonlyMap<string, unknown>>): number =>
  [...held.values()].reduce((sum, tags) => sum + tags.size, 0);

/** A version that only the copy has: nobody else could give it back. */
export interface Own {
  digest: string;
  /** When it was sent to the registry it comes from, which is not when it was copied. */
  sentAt: string | null;
  /** Its original has another version under this tag. */
  differs: boolean;
}

/** By image, then by tag. */
export type OwnVersions = Map<string, Tags<Own>>;

/** What a copy knows of the versions of its original, and which it found to be its own. */
export interface Knowledge {
  notes: Notes;
  /** Null until it is compared with its original for the first time. */
  own: OwnVersions | null;
}

/** What a copy knew when it was given the original it has now. */
export interface Past extends Knowledge {
  /** It had the place itself since. None of this tells what was sent to it then. */
  hadPlace: boolean;
}

export const NO_PAST: Past = { notes: new Map(), own: null, hadPlace: false };

type VersionId = Pick<ListedVersion, "tag" | "digest">;

/** What is known of a version a registry has, when that is more than the day it was copied. */
export function knownOf(
  { notes, own }: Knowledge,
  image: string,
  { tag, digest }: VersionId,
): (Pick<Noted, "sentAt"> & Partial<Pick<Noted, "downloadedAt">>) | undefined {
  const [note, mine] = [notes.get(image)?.get(tag), own?.get(image)?.get(tag)];
  return note?.digest === digest ? note : mine?.digest === digest ? mine : undefined;
}

/** What had taken the place of a version where that came from, by the time the copy was given another original. */
function replacedBy({ notes, hadPlace }: Past, image: string, { tag, digest }: VersionId): Noted | undefined {
  const note = hadPlace ? undefined : notes.get(image)?.get(tag);
  return note?.digest === digest ? undefined : note;
}

const isLater = (sentAt: string | null, other: string | null): boolean =>
  // Without a date there is no telling, and nothing is lost by keeping it.
  sentAt === null || other === null || sentAt > other;

const earlier = (one: string | null, other: string | null): string | null =>
  one === null || (other !== null && other < one) ? other : one;

/** When a version was sent to where it comes from. It was before it was copied, and before it was replaced. */
function sentAtIn(past: Past, image: string, version: ListedVersion): string | null {
  const known = knownOf(past, image, version);
  return known === undefined
    ? earlier(version.sentAt, replacedBy(past, image, version)?.sentAt ?? null)
    : known.sentAt;
}

/**
 * Whether a copy keeps what it has under a tag for which the original it was just given has something else:
 * what it had found to be its own by then, and what is from later. What was to be replaced by just that is not.
 */
function isKept(past: Past, image: string, version: ListedVersion, other: ListedVersion): boolean {
  const mine = past.own?.get(image)?.get(version.tag);
  const wasOwn = !past.hadPlace && mine?.digest === version.digest;
  return (
    wasOwn ||
    (replacedBy(past, image, version)?.digest !== other.digest &&
      isLater(sentAtIn(past, image, version), other.sentAt))
  );
}

/**
 * What only the copy has, after another look at its original: what is there under a tag that one never had,
 * and what was once found to be its own, until somebody deletes it. The first time (`own` is null) that is
 * also what was sent later than what the original has under the same tag, as to a registry that was lost and
 * is back, whose place another one took. What the original has as well, under whatever tag, is not. `past` is
 * what it knew by then: a copy that was behind has what its former original had replaced, which is not its own.
 */
export function ownIn(
  held: Held,
  original: Pick<Listing, "images">,
  { notes, own }: Knowledge,
  past: Past = NO_PAST,
): OwnVersions {
  const theirs = heldIn(original);
  const after: OwnVersions = new Map();
  for (const [image, tags] of held) {
    const there = theirs.get(image);
    const digests = new Set([...(there?.values() ?? [])].map(({ digest }) => digest));
    const kept = [...tags.values()].flatMap((version): Array<[string, Own]> => {
      const { tag, digest } = version;
      const other = there?.get(tag);
      const before = own?.get(image)?.get(tag);
      const known = before?.digest === digest ? before : undefined;
      const sentAt = known === undefined ? sentAtIn(past, image, version) : known.sentAt;
      const isOwn =
        other === undefined
          ? notes.get(image)?.has(tag) !== true
          : !digests.has(digest) &&
            (own === null ? isKept(past, image, version, other) : known !== undefined);
      return isOwn ? [[tag, { digest, sentAt, differs: other !== undefined }]] : [];
    });
    if (kept.length > 0) {
      after.set(image, new Map(kept));
    }
  }
  return after;
}

const latestFirst = (one: Missing, other: Missing): number =>
  (other.sentAt ?? "").localeCompare(one.sentAt ?? "") ||
  keyOfVersion(one).localeCompare(keyOfVersion(other));

/**
 * The versions of its original that a copy lacks, the last to be sent first: those are the ones somebody is
 * about to need. `partial` names those it has only a part of.
 */
export const missingFrom = (held: Held, notes: Notes, partial: ReadonlySet<string> = new Set()): Missing[] =>
  [...notes]
    .flatMap(([image, tags]) =>
      [...tags].flatMap(([tag, { digest, bytes, sentAt, goneSince }]) =>
        goneSince === null &&
        (held.get(image)?.get(tag)?.digest !== digest || partial.has(keyOfVersion({ image, tag })))
          ? [{ image, tag, digest, bytes, sentAt }]
          : [],
      ),
    )
    .sort(latestFirst);

/**
 * What that takes at most: versions share most of their layers, and how much of them the copy has already is
 * only known once they are there. What has several names is counted once, and not at all when one is there.
 */
export function bytesOf(missing: readonly Missing[], held: Held): number {
  const lacking = new Map(missing.map((one) => [keyOfVersion(one), one.digest]));
  const there = new Set(
    [...held].flatMap(([image, tags]) =>
      [...tags.values()].flatMap(({ tag, digest }) =>
        // One it has a part of is named, and is not there.
        lacking.get(keyOfVersion({ image, tag })) === digest ? [] : [digest],
      ),
    ),
  );
  let sum = 0;
  for (const { digest, bytes } of missing) {
    if (!there.has(digest)) {
      there.add(digest);
      sum += bytes;
    }
  }
  return sum;
}

/**
 * What a copy knows after another look at its original. What that one no longer has is noted as gone from this
 * moment on, or from when it was first missed. What neither of them has is forgotten. Of what it keeps as its
 * own nothing is noted, so that nothing replaces it or takes it away.
 */
export function noted(
  before: Notes,
  original: Listing,
  held: Held,
  now: number,
  own: OwnVersions = new Map(),
): Notes {
  const after: Notes = new Map();
  const note = (image: string, tag: string, what: Noted): void => {
    if (own.get(image)?.has(tag) !== true) {
      after.set(image, (after.get(image) ?? new Map<string, Noted>()).set(tag, what));
    }
  };
  for (const { name, versions } of original.images) {
    for (const { tag, ...version } of versions) {
      note(name, tag, { ...version, goneSince: null });
    }
  }
  const at = new Date(now).toISOString();
  for (const [image, tags] of before) {
    for (const [tag, known] of tags) {
      if (after.get(image)?.has(tag) !== true && held.get(image)?.has(tag) === true) {
        note(image, tag, { ...known, goneSince: known.goneSince ?? at });
      }
    }
  }
  return after;
}

/** Of these, only what left the original. */
export const goneIn = (notes: Notes): Notes =>
  new Map(
    [...notes].flatMap(([image, tags]) => {
      const gone = [...tags].filter(([, { goneSince }]) => goneSince !== null);
      return gone.length === 0 ? [] : [[image, new Map(gone)]];
    }),
  );

export function tagsByImage(versions: readonly VersionName[]): Map<string, string[]> {
  const images = new Map<string, string[]>();
  for (const { image, tag } of versions) {
    images.set(image, [...(images.get(image) ?? []), tag]);
  }
  return images;
}

/** The versions that left the original as long ago as this or longer, and are still in the copy. */
export const goneFor = (notes: Notes, held: Held, ms: number, now: number): VersionName[] =>
  [...notes].flatMap(([image, tags]) =>
    [...tags].flatMap(([tag, { goneSince }]) =>
      goneSince !== null && held.get(image)?.has(tag) === true && now - Date.parse(goneSince) >= ms
        ? [{ image, tag }]
        : [],
    ),
  );

/** The versions only a copy has, those under a tag its original uses for another first, then the last sent. */
export const onlyIn = (held: Held, own: OwnVersions): Array<VersionName & Own & { bytes: number }> =>
  [...own]
    .flatMap(([image, tags]) =>
      [...tags].map(([tag, version]) => ({
        image,
        tag,
        bytes: held.get(image)?.get(tag)?.bytes ?? 0,
        ...version,
      })),
    )
    .sort(
      (one, other) =>
        Number(other.differs) - Number(one.differs) ||
        (other.sentAt ?? "").localeCompare(one.sentAt ?? "") ||
        keyOfVersion(one).localeCompare(keyOfVersion(other)),
    );
