import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isRegistryImageName } from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../../core/context";
import { writeFileAtomic } from "../../../core/proxy";
import { DIGEST } from "../client";
import { findImages } from "../images-folder";
import { type Cited, keyOfNamed, readManifest } from "../manifests";
import type { RegistryRecord } from "../record";
import { type Leftover, Pieces } from "./versions";

/**
 * What no tag names any more: what a tag that was sent again named before, or what a deletion that was cut
 * short left behind. A registry deletes none of it by itself, and says nowhere that it has any. So it is
 * looked for in its files, which are where the OCI image layout has them.
 */

/** Where the layout names an entry. One without it has no tag. */
const TAG = "org.opencontainers.image.ref.name";
/** An image, which holds no other. Whatever says that it is anything else is read for what it holds. */
const HOLDS_NONE = new Set([
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
]);
/** Kept with the images, and so moved with them. The date of a file is the day it was sent, long before maybe. */
const SINCE_FILE = ".opsifier-untagged.json";
const DAY_MS = 86_400_000;

const layout = z.object({
  manifests: z
    .array(
      z.object({
        mediaType: z.string().optional().catch(undefined),
        digest: z.string().regex(DIGEST),
        annotations: z.record(z.string(), z.unknown()).nullish(),
      }),
    )
    .nullish(),
});
const storedSince = z.object({ since: z.record(z.string(), z.iso.datetime()) });

/** The manifests of one image, each read once. */
class Manifests {
  private readonly read = new Map<string, Promise<Cited | null>>();

  constructor(private readonly folder: string) {}

  placeOf(digest: string): string {
    return join(this.folder, "blobs", ...digest.split(":"));
  }

  /** Null for one that is not there or can't be read. */
  cited(digest: string): Promise<Cited | null> {
    const known =
      this.read.get(digest) ??
      readFile(this.placeOf(digest)).then(
        (bytes) => readManifest(digest, bytes),
        () => null,
      );
    this.read.set(digest, known);
    return known;
  }

  /** All that one holds and what that holds in its turn, itself first and each after what holds it. */
  async under(digest: string): Promise<Map<string, Cited>> {
    const reached = new Map<string, Cited>();
    const waiting = [digest];
    for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
      const cited = reached.has(next) ? null : await this.cited(next);
      if (cited !== null) {
        reached.set(next, cited);
        waiting.push(...cited.manifests);
      }
    }
    return reached;
  }
}

/** The names of the images there are folders of, however deep they are. */
async function imagesIn(root: string, name = ""): Promise<string[]> {
  const entries = await readdir(join(root, name), { withFileTypes: true });
  const isImage = entries.some((entry) => entry.isFile() && entry.name === "index.json");
  const found = isImage && isRegistryImageName(name) ? [name] : [];
  for (const entry of entries) {
    // No image starts with a `.` or a `_`, as what a registry keeps for itself does.
    if (entry.isDirectory() && /^[a-z0-9]/.test(entry.name) && !(isImage && entry.name === "blobs")) {
      found.push(...(await imagesIn(root, name === "" ? entry.name : `${name}/${entry.name}`)));
    }
  }
  return found;
}

/** What one image has left without a tag. It fails when that can't be told for sure. */
async function leftIn(
  root: string,
  image: string,
  pieces: Pieces,
  sinceOf: (digest: string) => string,
): Promise<Leftover[]> {
  const folder = join(root, ...image.split("/"));
  const entries =
    layout.parse(JSON.parse(await readFile(join(folder, "index.json"), "utf8"))).manifests ?? [];
  const there = new Set(entries.map(({ digest }) => digest));
  const named = new Set(
    entries.filter(({ annotations }) => annotations?.[TAG] !== undefined).map(({ digest }) => digest),
  );
  if (named.size === there.size) {
    return [];
  }
  const manifests = new Manifests(folder);
  const held = new Set<string>();
  for (const { digest, mediaType = "" } of entries) {
    if (!HOLDS_NONE.has(mediaType)) {
      const cited = await manifests.cited(digest);
      if (cited === null) {
        throw new Error(`What ${digest} holds can't be read.`);
      }
      for (const one of cited.manifests) {
        held.add(one);
      }
    }
  }
  const leftovers: Leftover[] = [];
  for (const digest of there) {
    const cited = named.has(digest) || held.has(digest) ? null : await manifests.cited(digest);
    // What is about another, as a signature is, is found through that one, and stays with it.
    if (cited === null || (cited.subject !== null && there.has(cited.subject))) {
      continue;
    }
    const under = await manifests.under(digest);
    const made = new Set(
      [...under.values()].flatMap(({ files }) =>
        [...files].map(([file, bytes]) => pieces.place(file, bytes)),
      ),
    );
    leftovers.push({
      image,
      digest,
      held: [...under.keys()].slice(1),
      bytes: [...made].reduce((sum, piece) => sum + (pieces.sizes[piece] ?? 0), 0),
      pieces: [...made],
      sentAt: (await stat(manifests.placeOf(digest))).mtime.toISOString(),
      since: sinceOf(digest),
    });
  }
  return leftovers;
}

type Known = ReadonlyMap<string, string>;

/** Without it, all there is counts as seen for the first time, and stays that much longer. */
async function readSince({ logger }: Pick<AppDeps, "logger">, place: string): Promise<Known> {
  const text = await readFile(place, "utf8").catch(() => null);
  if (text === null) {
    return new Map();
  }
  try {
    return new Map(Object.entries(storedSince.parse(JSON.parse(text)).since));
  } catch (error) {
    logger.warn({ err: error, place }, "Since when images have no tag can't be read");
    return new Map();
  }
}

const isSame = (one: Known, other: Known): boolean =>
  one.size === other.size && [...one].every(([key, since]) => other.get(key) === since);

/**
 * What a registry has left without a tag, or one image of it. Going through all of them also notes which are
 * seen that way for the first time. In doubt about an image, nothing of it is left over.
 */
export async function findLeftovers(
  deps: Pick<AppDeps, "config" | "docker" | "logger" | "now">,
  record: RegistryRecord,
  { image, pieces = new Pieces() }: { image?: string; pieces?: Pieces } = {},
): Promise<Leftover[]> {
  const images = await findImages(deps, record);
  if (images === null || images.disk === null || images.disk === "missing") {
    return [];
  }
  const root = images.path;
  const place = join(root, SINCE_FILE);
  const known = await readSince(deps, place);
  const now = new Date(deps.now()).toISOString();
  const leftovers: Leftover[] = [];
  const next = new Map<string, string>();
  try {
    for (const name of image === undefined ? await imagesIn(root) : [image]) {
      const sinceOf = (digest: string) => known.get(keyOfNamed({ image: name, digest })) ?? now;
      try {
        const left = await leftIn(root, name, pieces, sinceOf);
        leftovers.push(...left);
        for (const one of left) {
          next.set(keyOfNamed(one), one.since);
        }
      } catch (error) {
        deps.logger.info({ err: error, image: name }, "What an image has left without a tag can't be told");
        for (const [key, since] of known) {
          if (key.startsWith(`${name}@`)) {
            next.set(key, since);
          }
        }
      }
    }
    if (image === undefined && !isSame(known, next)) {
      await writeFileAtomic(place, JSON.stringify({ since: Object.fromEntries(next) }), 0o600);
    }
  } catch (error) {
    deps.logger.warn({ err: error, root }, "Could not go through what a registry has left without a tag");
  }
  return leftovers;
}

/**
 * Whether it has had no tag for that many days. What was sent on the last day waits whatever was chosen: an
 * image is often sent before the tag that is to name it.
 */
export const isPast = ({ since, sentAt }: Leftover, days: number, now: number): boolean =>
  now - Date.parse(since) >= days * DAY_MS && now - Date.parse(sentAt) >= DAY_MS;
