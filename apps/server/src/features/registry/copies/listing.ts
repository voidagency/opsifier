import { createHash } from "node:crypto";
import type { AppDeps } from "../../../core/context";
import { listVersions, type Version } from "../cleanup/versions";
import { type ListedImage, listImages } from "../client";
import { askingAs, type RegistryRecord } from "../record";
import type { AskOptions } from "../transport";
import { datesIn } from "./inherited";
import type { ListedVersion, Listing } from "./wire";

/** An image is read again after as long, whether anything about it seems to have moved or not. */
const READ_AGAIN_MS = 60 * 60_000;
/**
 * And each time until as long after its last push. What names a version twice sends the second name right
 * after the first, and that one changes nothing in what is said of the image.
 */
const SETTLED_MS = 60 * 60_000;
const IMAGES_AT_ONCE = 4;
const PATIENT = { seconds: 60 };

interface Read {
  about: string;
  at: number;
  versions: ListedVersion[];
}

const toListed = ({ tag, digest, bytes, pushedAt, downloadedAt }: Version): ListedVersion => ({
  tag,
  digest,
  bytes,
  sentAt: pushedAt,
  downloadedAt,
});

const byTag = (one: ListedVersion, other: ListedVersion): number => (one.tag < other.tag ? -1 : 1);
const byName = (one: { name: string }, other: { name: string }): number => (one.name < other.name ? -1 : 1);

/** Whether what was read of an image still says what it has. */
function isCurrent(read: Read | undefined, about: string, { pushedAt }: ListedImage, now: number): boolean {
  return (
    read !== undefined &&
    read.about === about &&
    now - read.at < READ_AGAIN_MS &&
    (pushedAt === null || read.at - Date.parse(pushedAt) >= SETTLED_MS)
  );
}

/**
 * What the registries of one server have, version by version. Asked every few minutes, it reads again only
 * the images that moved. It asks their search, which counts nothing as downloaded.
 */
export class Listings {
  private readonly held = new Map<string, Map<string, Read>>();

  constructor(private readonly deps: AppDeps) {}

  /**
   * All of it, however many images there are, since what is left out here would never be copied. `bytes` is how
   * long the list is as it is told to another server.
   */
  async read(
    record: RegistryRecord,
    options: Pick<AskOptions, "signal"> = {},
  ): Promise<Listing & { bytes: number }> {
    const { deps } = this;
    const ask = askingAs(deps, record);
    const dates = await datesIn(deps, record);
    const { images } = await listImages(ask, { ...PATIENT, ...options }, Number.POSITIVE_INFINITY);
    const before = this.held.get(record.id ?? "") ?? new Map<string, Read>();
    const after = new Map<string, Read>();
    const waiting = [...images];
    const readOneAfterAnother = async (): Promise<void> => {
      for (let image = waiting.shift(); image !== undefined; image = waiting.shift()) {
        const about = JSON.stringify(image);
        const known = before.get(image.name);
        const now = deps.now();
        after.set(
          image.name,
          known !== undefined && isCurrent(known, about, image, now)
            ? known
            : {
                about,
                at: now,
                versions: (await listVersions(ask, image.name, options))
                  .map((version) => toListed(dates.ofVersion(image.name, version)))
                  .sort(byTag),
              },
        );
      }
    };
    await Promise.all(Array.from({ length: IMAGES_AT_ONCE }, readOneAfterAnother));
    this.held.set(record.id ?? "", after);
    const listed = [...after]
      .map(([name, { versions }]) => ({ name, versions }))
      .filter(({ versions }) => versions.length > 0)
      .sort(byName);
    const told = JSON.stringify(listed);
    return {
      mark: createHash("sha256").update(told).digest("base64url"),
      images: listed,
      bytes: Buffer.byteLength(told),
    };
  }

  /** The next reading starts over. */
  forget(id: string): void {
    this.held.delete(id);
  }
}

const listings = new WeakMap<AppDeps, Listings>();

export function listingsOf(deps: AppDeps): Listings {
  const known = listings.get(deps) ?? new Listings(deps);
  listings.set(deps, known);
  return known;
}
