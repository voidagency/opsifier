import {
  isRegistryImageName,
  MAX_REGISTRY_IMAGES,
  MAX_REGISTRY_TAGS,
  type RegistryImage,
  type RegistryTag,
  registryTagName,
} from "@opsifier/contract";
import { z } from "zod";
import type { HttpAnswer } from "./http";
import { type AskOptions, type RegistryRequest, RegistryUnreachableError } from "./transport";

/** Asks one registry, as one of its accounts. */
export type AskRegistry = (
  requests: readonly RegistryRequest[],
  options?: AskOptions,
) => Promise<HttpAnswer[]>;

/** How many images one answer lists. */
const IMAGES_AT_ONCE = 200;
export const DIGEST = /^sha(?:256:[0-9a-f]{64}|512:[0-9a-f]{128})$/;
const PLATFORM_PART = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/**
 * What a registry says is somebody else's: the names, the dates and the sizes of an image come from whoever
 * pushed it. So each value is taken for what it should be or left out, and none is ever shown as a page.
 */
export const amount = z
  .union([z.string().regex(/^\d{1,15}$/), z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)])
  .transform(Number)
  .catch(0);

/** A date to the millisecond. An image that was given none says the year 1, which is no date. */
export const moment = z.unknown().transform((value): string | null => {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) || at <= 0 ? null : new Date(at).toISOString();
});

/** The two dates Zot has for a tag, to ask for and to read. */
export const SENT = "PushTimestamp TaggedTimestamp";
export const sent = { PushTimestamp: moment, TaggedTimestamp: moment };

/**
 * When a tag was sent. One date says when what it names was first there, the other when the image first had
 * a tag of that name. So an image given a second tag is as new as that tag, and a tag sent again as new as
 * what it names since. The same sent again under the same tag changes neither.
 */
export const sentAt = ({ PushTimestamp, TaggedTimestamp }: Record<keyof typeof sent, string | null>) =>
  (TaggedTimestamp ?? "") > (PushTimestamp ?? "") ? TaggedTimestamp : PushTimestamp;

const tagName = registryTagName.nullish().catch(null);

const listedImages = z.object({
  data: z.object({
    RepoListWithNewestImage: z.object({
      Page: z.object({ TotalCount: z.number().int().min(0) }),
      Results: z.array(
        z.object({
          Name: z.string(),
          LastUpdated: moment,
          Size: amount,
          DownloadCount: amount,
          NewestImage: z.object({ Tag: tagName }).nullish().catch(null),
        }),
      ),
    }),
  }),
});

const listedTags = z.object({
  data: z.object({
    ImageList: z.object({
      Results: z.array(
        z.object({
          Tag: z.string(),
          Digest: z.string(),
          Size: amount,
          ...sent,
          LastUpdated: moment,
          DownloadCount: amount,
          Manifests: z
            .array(z.object({ Platform: z.object({ Os: z.string(), Arch: z.string() }) }))
            .nullish()
            .catch(null),
        }),
      ),
    }),
  }),
});

export const tagNames = z.object({ tags: z.array(z.string()).nullable() });

function jsonOf({ status, body }: HttpAnswer): unknown {
  if (status !== 200) {
    throw new RegistryUnreachableError(`The registry answered ${status}.`);
  }
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new RegistryUnreachableError("The registry's answer can't be read.");
  }
}

export function readAs<T>(schema: z.ZodType<T>, answer: HttpAnswer): T {
  const read = schema.safeParse(jsonOf(answer));
  if (!read.success) {
    throw new RegistryUnreachableError("The registry's answer is not what was asked for.");
  }
  return read.data;
}

export async function askOne(
  ask: AskRegistry,
  request: RegistryRequest,
  options?: AskOptions,
): Promise<HttpAnswer> {
  const [answer] = await ask([request], options);
  if (answer === undefined) {
    throw new RegistryUnreachableError("The registry did not answer.");
  }
  return answer;
}

export const search = (query: string): RegistryRequest => ({
  method: "POST",
  path: "/v2/_zot/ext/search",
  body: JSON.stringify({ query }),
});

const imagesQuery = (limit: number, offset: number): string =>
  `{RepoListWithNewestImage(requestedPage:{limit:${limit},offset:${offset},sortBy:UPDATE_TIME}){Page{TotalCount} Results{Name LastUpdated Size DownloadCount NewestImage{Tag}}}}`;

const tagsQuery = (image: string): string =>
  `{ImageList(repo:"${image}"){Results{Tag Digest Size ${SENT} LastUpdated DownloadCount Manifests{Platform{Os Arch}}}}}`;

/** An image without the number of its tags, which takes a question of its own. */
export type ListedImage = Omit<RegistryImage, "tags">;

async function listPage(ask: AskRegistry, limit: number, offset: number, options?: AskOptions) {
  const answer = await askOne(ask, search(imagesQuery(limit, offset)), options);
  const { Page, Results } = readAs(listedImages, answer).data.RepoListWithNewestImage;
  return {
    total: Page.TotalCount,
    images: Results.filter(({ Name }) => isRegistryImageName(Name)).map(
      (image): ListedImage => ({
        name: image.Name,
        newestTag: image.NewestImage?.Tag ?? null,
        bytes: image.Size,
        pushedAt: image.LastUpdated,
        downloads: image.DownloadCount,
      }),
    ),
    /** What was given, the names left out included, so that the next page starts where this one ended. */
    given: Results.length,
  };
}

/** The images there are, the last to be pushed first, up to as many as a page of the panel goes through. */
export async function listImages(
  ask: AskRegistry,
  options?: AskOptions,
  atMost = MAX_REGISTRY_IMAGES,
): Promise<{ images: ListedImage[]; total: number }> {
  // By name: one pushed while the list is read moves to its start, and would be there twice.
  const images = new Map<string, ListedImage>();
  let offset = 0;
  let total = 0;
  while (offset < atMost) {
    const page = await listPage(ask, IMAGES_AT_ONCE, offset, options);
    for (const image of page.images) {
      images.set(image.name, images.get(image.name) ?? image);
    }
    total = page.total;
    offset += page.given;
    if (page.given < IMAGES_AT_ONCE) {
      break;
    }
  }
  return { images: [...images.values()], total: Math.max(total, images.size) };
}

/** How many images there are, and when one was last pushed. */
export async function summarize(
  ask: AskRegistry,
  options?: AskOptions,
): Promise<{ images: number; lastPushedAt: string | null }> {
  const { total, images } = await listPage(ask, 1, 0, options);
  return { images: total, lastPushedAt: images[0]?.pushedAt ?? null };
}

/** How many tags each image has, in the order they are given. Null for one it did not say it of. */
export async function countTags(
  ask: AskRegistry,
  images: readonly string[],
  options?: AskOptions,
): Promise<Array<number | null>> {
  const answers = await ask(
    images.map((image) => ({ method: "GET" as const, path: `/v2/${image}/tags/list` })),
    options,
  );
  return answers.map((answer) => {
    try {
      return readAs(tagNames, answer).tags?.length ?? 0;
    } catch {
      return null;
    }
  });
}

/** `linux/amd64`. What goes with an image without being one, such as how it was built, says `unknown`. */
function platformsOf(
  manifests: ReadonlyArray<{ Platform: { Os: string; Arch: string } }> | null | undefined,
): string[] {
  const names = (manifests ?? []).flatMap(({ Platform: { Os, Arch } }) =>
    PLATFORM_PART.test(Os) && PLATFORM_PART.test(Arch) && Os !== "unknown" ? [`${Os}/${Arch}`] : [],
  );
  return [...new Set(names)].sort();
}

const latestFirst = (a: RegistryTag, b: RegistryTag): number =>
  (b.pushedAt ?? "").localeCompare(a.pushedAt ?? "") || a.tag.localeCompare(b.tag);

/** The tags of one image, the latest first by the dates they are to have. None for an image that is not there. */
export async function listTags(
  ask: AskRegistry,
  image: string,
  options?: AskOptions,
  redate: (tag: RegistryTag) => RegistryTag = (tag) => tag,
): Promise<{ tags: RegistryTag[]; total: number }> {
  if (!isRegistryImageName(image)) {
    return { tags: [], total: 0 };
  }
  const { Results } = readAs(listedTags, await askOne(ask, search(tagsQuery(image)), options)).data.ImageList;
  const tags = Results.filter(
    ({ Tag, Digest }) => registryTagName.safeParse(Tag).success && DIGEST.test(Digest),
  ).map(
    (tag): RegistryTag =>
      redate({
        tag: tag.Tag,
        digest: tag.Digest,
        bytes: tag.Size,
        pushedAt: sentAt(tag),
        builtAt: tag.LastUpdated,
        downloads: tag.DownloadCount,
        platforms: platformsOf(tag.Manifests),
      }),
  );
  return { tags: tags.sort(latestFirst).slice(0, MAX_REGISTRY_TAGS), total: tags.length };
}

/**
 * Whether the registry goes by its latest settings, asked as the account that only those have. Without the
 * account it says who it doesn't know, and without its right what it may not see: both files are in use
 * once it says anything else, which is that there is no such image.
 */
export async function goesBySettings(
  ask: AskRegistry,
  image: string,
  options?: AskOptions,
): Promise<boolean> {
  const { status } = await askOne(ask, { method: "GET", path: `/v2/${image}/tags/list` }, options);
  return status === 200 || status === 404;
}
