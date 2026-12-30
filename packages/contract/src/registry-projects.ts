import { z } from "zod";
import { projectName, wholeNumber } from "./common";
import {
  MAX_REGISTRY_ACCESS_IMAGES,
  MAX_REGISTRY_TAGS,
  REGISTRY_PAGE_SIZE,
  registryImagePattern,
  registrySettingsState,
} from "./registry";

const count = z.number().int().min(0);

/** How many projects one registry can be opened to, one by one. */
export const MAX_REGISTRY_SHARES = 500;

/**
 * PUT .../registry/projects: the images one project can take from a registry with no password to type, or
 * every project with null. Only that one changes. Without an image, it is taken back.
 */
export const saveRegistryShareRequest = z.object({
  project: projectName.nullable(),
  images: z
    .array(registryImagePattern)
    .max(MAX_REGISTRY_ACCESS_IMAGES, `At most ${MAX_REGISTRY_ACCESS_IMAGES} images`)
    .transform((images) => [...new Set(images)]),
});
export type SaveRegistryShareRequest = z.input<typeof saveRegistryShareRequest>;
export type SaveRegistryShareFields = z.output<typeof saveRegistryShareRequest>;

export const registryShare = z.object({
  /** Null for every project, those made later included. */
  project: z.string().nullable(),
  images: z.array(z.string()),
  /** The services that take an image it opens, and have no password of their own for it. */
  services: count,
  /** Of these, those nothing else opens it to: without this share, their next deployment is refused. */
  relying: count,
});
export type RegistryShare = z.infer<typeof registryShare>;

/** GET .../registry/projects */
export const registryShares = z.object({
  shares: z.array(registryShare),
  /** Shares for projects the caller has no part in. */
  hidden: count,
  /** Where it answers, and how many services take an image at each, with a password of their own or not. */
  addresses: z.array(z.object({ host: z.string(), services: count })),
  /** The servers that did not answer, so what they run is not counted. */
  missing: z.array(z.string()),
  /** The projects the caller can open it to. */
  projects: z.array(z.string()),
  /** Whether the caller can open it to every project at once. */
  everywhere: z.boolean(),
});
export type RegistryShares = z.infer<typeof registryShares>;

export const savedRegistryShares = registryShares.extend({ settings: registrySettingsState });
export type SavedRegistryShares = z.infer<typeof savedRegistryShares>;

/**
 * Whether the images of a registry can be taken now. `silent`: it does not answer, or its server does not.
 * `no-address`: it has no address on HTTPS, and Docker takes nothing from it without one.
 */
export const registryToPullState = z.enum(["answering", "stopped", "silent", "no-address"]);
export type RegistryToPullState = z.infer<typeof registryToPullState>;

export const registryToPull = z.object({
  /** What goes in front of its images. Null while it has none. */
  address: z.string().nullable(),
  state: registryToPullState,
  /** Its service, for those who see the project it is in. */
  project: z.string().nullable(),
  service: z.string().nullable(),
});
export type RegistryToPull = z.infer<typeof registryToPull>;

export const imageToPull = z.object({
  /** The address of its registry and its name, such as `registry.example.com/team/site`, without a tag. */
  image: z.string(),
  newestTag: z.string().nullable(),
  /** When a version of it was last sent. */
  pushedAt: z.iso.datetime().nullable(),
});
export type ImageToPull = z.infer<typeof imageToPull>;

const page = (last: number) => wholeNumber(1, last).default(1);

/** GET /api/v1/projects/{project}/images-to-pull */
export const imagesToPullQuery = z.object({
  search: z.string().trim().max(200, "This is too long").default(""),
  page: page(1000),
});
export type ImagesToPullQuery = z.input<typeof imagesToPullQuery>;
export type ImagesToPullFields = z.output<typeof imagesToPullQuery>;

/** What a project can take from the registries of its panel, the last sent first. */
export const imagesToPull = z.object({
  images: z.array(imageToPull),
  page: z.number().int().min(1),
  /** How many the search found, on every page. */
  found: count,
  /** How many there are for this project. */
  total: count,
  /** Whether a registry has more images than are read of one, and this misses the rest. */
  partial: z.boolean(),
  /** The registries open to this project. One that does not answer has no image in the list. */
  registries: z.array(registryToPull),
});
export type ImagesToPull = z.infer<typeof imagesToPull>;

/** GET /api/v1/projects/{project}/images-to-pull/tags */
export const tagsToPullQuery = z.object({
  image: z.string().trim().min(1, "Required").max(512, "This is too long"),
  page: page(Math.ceil(MAX_REGISTRY_TAGS / REGISTRY_PAGE_SIZE)),
});
export type TagsToPullQuery = z.input<typeof tagsToPullQuery>;
export type TagsToPullFields = z.output<typeof tagsToPullQuery>;

export const tagToPull = z.object({
  tag: z.string(),
  digest: z.string(),
  bytes: count,
  pushedAt: z.iso.datetime().nullable(),
  /** `linux/amd64`, and one more for each processor it is also made for. */
  platforms: z.array(z.string()),
});
export type TagToPull = z.infer<typeof tagToPull>;

/** The versions of an image, the last sent first. */
export const tagsToPull = z.object({
  image: z.string(),
  tags: z.array(tagToPull),
  page: z.number().int().min(1),
  /** How many there are to go through, page by page. */
  found: count,
  /** How many it has, when that is more than can be gone through. */
  total: count,
});
export type TagsToPull = z.infer<typeof tagsToPull>;
