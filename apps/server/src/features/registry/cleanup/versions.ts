import { isRegistryImageName, MAX_REGISTRY_IMAGES, registryTagName } from "@opsifier/contract";
import { z } from "zod";
import {
  type AskRegistry,
  amount,
  askOne,
  DIGEST,
  listImages,
  moment,
  readAs,
  SENT,
  search,
  sent,
  sentAt,
} from "../client";
import type { AskOptions } from "../transport";

/** One tag of an image, and what the registry knows of what it names. */
export interface Version {
  tag: string;
  digest: string;
  bytes: number;
  /** Dates are to the millisecond, or null when the registry has none. */
  pushedAt: string | null;
  builtAt: string | null;
  downloadedAt: string | null;
  downloads: number;
  /** The digests of what it holds: one image, or one for each processor. */
  manifests: readonly string[];
  /** What it is made of, each piece by its place in the stock. */
  pieces: readonly number[];
}

export interface StoredImage {
  name: string;
  versions: readonly Version[];
}

/** An image or a list of them that no tag names and no list holds. */
export interface Leftover {
  image: string;
  digest: string;
  /** What it holds when it is a list, lists first. It goes with it, unless something else holds it as well. */
  held: readonly string[];
  bytes: number;
  pieces: readonly number[];
  sentAt: string;
  /** When it was first seen without a tag. */
  since: string;
}

/** Everything a registry has at one moment. */
export interface Stock {
  images: readonly StoredImage[];
  leftovers: readonly Leftover[];
  versions: number;
  /** The size of each piece. Versions share most of theirs, which are kept once. */
  pieces: readonly number[];
  /** It has more images than the panel looks at: these are the last ones that were sent. */
  partial: boolean;
}

const listedManifest = z.object({
  Digest: z.string(),
  Size: amount.optional(),
  Layers: z
    .array(z.object({ Digest: z.string(), Size: amount }))
    .nullish()
    .catch(null),
});

const listedVersions = z.object({
  data: z.object({
    ImageList: z.object({
      Page: z.object({ TotalCount: z.number().int().min(0) }).nullish(),
      Results: z.array(
        z.object({
          Tag: z.string(),
          Digest: z.string(),
          Size: amount,
          ...sent,
          LastUpdated: moment,
          LastPullTimestamp: moment,
          DownloadCount: amount,
          Manifests: z.array(listedManifest).nullish().catch(null),
        }),
      ),
    }),
  }),
});

/** An answer has to stay short of what the panel reads of one, and an image can be made of 127 layers. */
const VERSIONS_AT_ONCE = { withPieces: 100, without: 1000 };
/** The longest a registry may take over one answer. */
const PATIENT = { seconds: 60 };
/** How many images are asked for at a time. */
const IMAGES_AT_ONCE = 4;

/**
 * Asked of its search, and not of each manifest: one that is read counts as downloaded, so that every version
 * would look wanted for having been looked at.
 */
const versionsQuery = (image: string, limit: number, offset: number, withPieces: boolean): string =>
  `{ImageList(repo:"${image}",requestedPage:{limit:${limit},offset:${offset},sortBy:ALPHABETIC_ASC}){Page{TotalCount} Results{Tag Digest Size ${SENT} LastUpdated LastPullTimestamp DownloadCount Manifests{Digest${withPieces ? " Size Layers{Digest Size}" : ""}}}}}`;

/** Gives each piece a number, once, whatever it is part of. */
export class Pieces {
  readonly sizes: number[] = [];
  private readonly places = new Map<string, number>();

  place(digest: string, bytes: number): number {
    const known = this.places.get(digest);
    if (known !== undefined) {
      return known;
    }
    this.places.set(digest, this.sizes.length);
    return this.sizes.push(bytes) - 1;
  }

  /** Its layers, and for each image it holds what is left of the size: its settings and the list of its layers. */
  of(manifests: ReadonlyArray<z.infer<typeof listedManifest>>): number[] {
    const places = new Set<number>();
    for (const { Digest, Size = 0, Layers } of manifests) {
      let own = Size;
      for (const layer of Layers ?? []) {
        places.add(this.place(layer.Digest, layer.Size));
        own -= layer.Size;
      }
      places.add(this.place(Digest, Math.max(0, own)));
    }
    return [...places];
  }
}

/** Every version of an image, however many there are. None for an image that is not there. */
export async function listVersions(
  ask: AskRegistry,
  image: string,
  { signal, pieces }: Pick<AskOptions, "signal"> & { pieces?: Pieces } = {},
): Promise<Version[]> {
  if (!isRegistryImageName(image)) {
    return [];
  }
  const withPieces = pieces !== undefined;
  const limit = withPieces ? VERSIONS_AT_ONCE.withPieces : VERSIONS_AT_ONCE.without;
  // By tag: one that is sent while the pages are turned can move another to the next page.
  const versions = new Map<string, Version>();
  let total = limit;
  for (let offset = 0; offset < total; offset += limit) {
    const answer = await askOne(ask, search(versionsQuery(image, limit, offset, withPieces)), {
      ...PATIENT,
      ...(signal === undefined ? {} : { signal }),
    });
    const { Page, Results } = readAs(listedVersions, answer).data.ImageList;
    total = Page?.TotalCount ?? 0;
    for (const listed of Results) {
      if (!registryTagName.safeParse(listed.Tag).success || !DIGEST.test(listed.Digest)) {
        continue;
      }
      const manifests = listed.Manifests ?? [];
      versions.set(listed.Tag, {
        tag: listed.Tag,
        digest: listed.Digest,
        bytes: listed.Size,
        pushedAt: sentAt(listed),
        builtAt: listed.LastUpdated,
        downloadedAt: listed.LastPullTimestamp,
        downloads: listed.DownloadCount,
        manifests: manifests.map(({ Digest }) => Digest),
        pieces: pieces?.of(manifests) ?? [],
      });
    }
  }
  return [...versions.values()];
}

/** Goes through every tag of every image there is, and says how far it is. */
export async function takeStock(
  ask: AskRegistry,
  {
    onRead,
    signal,
    pieces = new Pieces(),
  }: { onRead?: (read: number, total: number) => void; signal?: AbortSignal; pieces?: Pieces } = {},
): Promise<Omit<Stock, "leftovers">> {
  const stoppable = signal === undefined ? {} : { signal };
  const { images: listed, total } = await listImages(ask, { ...PATIENT, ...stoppable });
  const images: StoredImage[] = [];
  const waiting = listed.map(({ name }) => name);
  onRead?.(0, listed.length);
  const readOneAfterAnother = async (): Promise<void> => {
    for (let name = waiting.shift(); name !== undefined; name = waiting.shift()) {
      try {
        images.push({ name, versions: await listVersions(ask, name, { pieces, ...stoppable }) });
      } catch (error) {
        // A stock with a hole in it is none: the others have nothing left to go on for.
        waiting.length = 0;
        throw error;
      }
      onRead?.(images.length, listed.length);
    }
  };
  await Promise.all(Array.from({ length: IMAGES_AT_ONCE }, readOneAfterAnother));
  return {
    images: images.sort((one, other) => one.name.localeCompare(other.name, "en")),
    versions: images.reduce((sum, { versions }) => sum + versions.length, 0),
    pieces: pieces.sizes,
    partial: total > MAX_REGISTRY_IMAGES,
  };
}

/** What versions and leftovers take together, each piece once. */
export function roomOf(
  { pieces }: Pick<Stock, "pieces">,
  versions: Iterable<Pick<Version, "pieces">>,
): number {
  const counted = new Set<number>();
  let bytes = 0;
  for (const version of versions) {
    for (const piece of version.pieces) {
      if (!counted.has(piece)) {
        counted.add(piece);
        bytes += pieces[piece] ?? 0;
      }
    }
  }
  return bytes;
}
