import { z } from "zod";
import { resourceName, wholeNumber } from "./common";
import { nodeChoice } from "./panel-nodes";
import { servicePath } from "./services";

/** The type of a service that keeps container images for others to pull. */
export const REGISTRY_TYPE = "registry";
/** Where a registry listens, on its project's network and behind its domains. */
export const REGISTRY_PORT = 5000;

/** POST /api/v1/projects/{project}/registries */
export const createRegistryRequest = z.object({ name: resourceName, node: nodeChoice });
export type CreateRegistryRequest = z.infer<typeof createRegistryRequest>;

const NAME_PART = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const IMAGE_NAME = new RegExp(`^${NAME_PART}(?:/${NAME_PART})*$`);
const MAX_IMAGE_NAME_LENGTH = 200;

export const isRegistryImageName = (value: string): boolean =>
  value.length <= MAX_IMAGE_NAME_LENGTH && IMAGE_NAME.test(value);

/** Whether some image name starts this way. What follows can hold a `/` as well. */
const startsAName = (start: string): boolean => start === "" || isRegistryImageName(`${start}a`);

/** A whole name, or the start of one followed by `*`. */
export const isRegistryImagePattern = (value: string): boolean =>
  value.endsWith("*") ? startsAName(value.slice(0, -1)) : isRegistryImageName(value);

/** Whether an access that opens `pattern` opens this image. */
export const registryPatternCovers = (pattern: string, image: string): boolean =>
  pattern.endsWith("*") ? image.startsWith(pattern.slice(0, -1)) : image === pattern;

/** The name of an image in a registry, without the registry's address and without a tag. */
export const registryImageName = z
  .string()
  .trim()
  .min(1, "Required")
  .refine(
    isRegistryImageName,
    "Use lowercase letters, digits, dots, dashes and underscores, and / in between",
  );

export const registryImagePattern = z
  .string()
  .trim()
  .min(1, "Required")
  .refine(isRegistryImagePattern, "Enter an image such as team/site, or the start of a name and *");

export const registryTagName = z
  .string()
  .min(1, "Required")
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/, "Enter a tag such as 1.2.0");

/** `pull` only downloads. `push` also sends images, and replaces a tag by sending it again. */
export const registryAccessLevels = ["pull", "push"] as const;
export const registryAccessLevel = z.enum(registryAccessLevels);
export type RegistryAccessLevel = z.infer<typeof registryAccessLevel>;

export const MAX_REGISTRY_ACCESSES = 200;
export const MAX_REGISTRY_ACCESS_IMAGES = 50;

/** What `docker login` is given as the user. The panel's own accounts start with `opsifier`. */
export const registryAccessName = z
  .string()
  .trim()
  .min(1, "Required")
  .max(64, "Must be at most 64 characters")
  .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/, "Use lowercase letters, digits, dots, dashes and underscores")
  .refine((name) => !/^opsifier(?:$|[._-])/.test(name), "Names starting with opsifier are reserved");

const accessSettings = {
  /** Each opens one image, or every image whose name starts that way. */
  images: z
    .array(registryImagePattern)
    .min(1, "Name at least one image")
    .max(MAX_REGISTRY_ACCESS_IMAGES, `At most ${MAX_REGISTRY_ACCESS_IMAGES} images`)
    .transform((images) => [...new Set(images)]),
  level: registryAccessLevel,
  /** The access stops working then. Null for one that lasts until somebody removes it. */
  expiresAt: z.iso.datetime().nullable().default(null),
};

/** POST .../registry/accesses. The password is the panel's to make, never typed. */
export const createRegistryAccessRequest = z.object({ name: registryAccessName, ...accessSettings });
export type CreateRegistryAccessRequest = z.input<typeof createRegistryAccessRequest>;
export type CreateRegistryAccessFields = z.output<typeof createRegistryAccessRequest>;

/** PUT .../registry/accesses/{access}. The password stays the one it has. */
export const updateRegistryAccessRequest = z.object(accessSettings);
export type UpdateRegistryAccessRequest = z.input<typeof updateRegistryAccessRequest>;
export type UpdateRegistryAccessFields = z.output<typeof updateRegistryAccessRequest>;

/** Who can pull or push what, and until when. Its password is only ever in the answer that made it. */
export const registryAccess = z.object({
  id: z.string(),
  name: z.string(),
  images: z.array(z.string()),
  level: registryAccessLevel,
  createdAt: z.iso.datetime(),
  /** Null when there is no telling. */
  createdBy: z.string().nullable(),
  /** Since when its password is the one in use. */
  passwordSince: z.iso.datetime(),
  expiresAt: z.iso.datetime().nullable(),
  /** Its end has passed: it opens nothing until it is given another one. */
  ended: z.boolean(),
});
export type RegistryAccess = z.infer<typeof registryAccess>;

/**
 * Whether the registry goes by what is saved. `applied`: it was asked, and does. `pending`: it had not
 * said so in time, and is asked again when the page is read. `stopped`: it does as soon as it starts.
 */
export const registrySettingsState = z.enum(["applied", "pending", "stopped"]);
export type RegistrySettingsState = z.infer<typeof registrySettingsState>;

/** GET .../registry/accesses */
export const registryAccessList = z.object({ accesses: z.array(registryAccess) });
export type RegistryAccessList = z.infer<typeof registryAccessList>;

/** What a change to the accesses answers. */
export const savedRegistryAccess = z.object({ access: registryAccess, settings: registrySettingsState });
export type SavedRegistryAccess = z.infer<typeof savedRegistryAccess>;

/** The one time a password is shown: when it is made. */
export const registryAccessWithPassword = savedRegistryAccess.extend({ password: z.string() });
export type RegistryAccessWithPassword = z.infer<typeof registryAccessWithPassword>;

export const registryAccessPath = servicePath.extend({ access: z.string().min(1).max(64) });

/** DELETE .../registry/accesses/{access} */
export const removedRegistryAccess = z.object({ id: z.string(), settings: registrySettingsState });
export type RemovedRegistryAccess = z.infer<typeof removedRegistryAccess>;

/** `starting`: it runs and does not answer yet. `unreachable`: it should, and nobody can tell why it doesn't. */
export const registryState = z.enum(["answering", "starting", "stopped", "unreachable"]);
export type RegistryState = z.infer<typeof registryState>;

/**
 * Where its images are: on the disk the rest of the service is on, or on one mounted for them alone. `missing`
 * says that their folder has gone, as when that disk was not mounted again.
 */
export const registryDisk = z.enum(["server", "own", "missing"]);
export type RegistryDisk = z.infer<typeof registryDisk>;

/** GET .../registry */
export const registryOverview = z.object({
  state: registryState,
  settings: registrySettingsState,
  /** What goes in front of an image's name, from its main domain. Null while it has none. */
  address: z.string().nullable(),
  /** The same images answer under these as well. */
  otherAddresses: z.array(z.string()),
  /** Docker refuses to sign in to a registry that is not on HTTPS. */
  https: z.boolean(),
  /** Null while it does not answer. */
  images: z.number().int().min(0).nullable(),
  lastPushedAt: z.iso.datetime().nullable(),
  /** What its images take on the disk, what they share counted once. Null when it could not be measured. */
  usedBytes: z.number().int().min(0).nullable(),
  /** What is left on the disk they are on, which may not be the server's. */
  freeBytes: z.number().int().min(0).nullable(),
  /** Null until it first runs, and when there is no telling. */
  disk: registryDisk.nullable(),
  accesses: z.object({ total: z.number().int().min(0), ended: z.number().int().min(0) }),
  /** The registry it takes everything from, when it is a copy. Nobody pulls from it or pushes to it then. */
  copyOf: z.object({ project: z.string(), service: z.string() }).nullable().default(null),
});
export type RegistryOverview = z.infer<typeof registryOverview>;

export const registryImageSorts = ["pushed", "name", "size", "downloads"] as const;
export const registryImageSort = z.enum(registryImageSorts);
export type RegistryImageSort = z.infer<typeof registryImageSort>;

export const REGISTRY_PAGE_SIZE = 50;
/** The images a registry is asked for at most. Past this the list says that it is not whole. */
export const MAX_REGISTRY_IMAGES = 2000;

/** GET .../registry/images */
export const registryImagesQuery = z.object({
  search: z.string().trim().max(MAX_IMAGE_NAME_LENGTH, "This is too long").default(""),
  sort: registryImageSort.default("pushed"),
  page: wholeNumber(1, MAX_REGISTRY_IMAGES / REGISTRY_PAGE_SIZE).default(1),
});
export type RegistryImagesQuery = z.input<typeof registryImagesQuery>;
export type RegistryImagesFields = z.output<typeof registryImagesQuery>;

const bytes = z.number().int().min(0);

export const registryImage = z.object({
  name: z.string(),
  /** Null when the registry gave the image and not its tags. */
  tags: z.number().int().min(0).nullable(),
  newestTag: z.string().nullable(),
  /** All its tags together, what they share counted once. */
  bytes,
  pushedAt: z.iso.datetime().nullable(),
  downloads: z.number().int().min(0),
});
export type RegistryImage = z.infer<typeof registryImage>;

export const registryImagePage = z.object({
  images: z.array(registryImage),
  page: z.number().int().min(1),
  /** How many the search found, on every page. */
  found: z.number().int().min(0),
  /** How many the registry has. */
  total: z.number().int().min(0),
  /** Whether it has more than {@link MAX_REGISTRY_IMAGES}, and the search missed the rest. */
  partial: z.boolean(),
});
export type RegistryImagePage = z.infer<typeof registryImagePage>;

/** GET .../registry/image. The name is in the query, since it can hold a `/`. */
export const registryImageQuery = z.object({ name: registryImageName });
export type RegistryImageQuery = z.infer<typeof registryImageQuery>;

export const registryTag = z.object({
  tag: z.string(),
  digest: z.string(),
  bytes,
  pushedAt: z.iso.datetime().nullable(),
  /** When the image was built, as it says itself. */
  builtAt: z.iso.datetime().nullable(),
  downloads: z.number().int().min(0),
  /** `linux/amd64`, and one more for each processor it is also made for. */
  platforms: z.array(z.string()),
});
export type RegistryTag = z.infer<typeof registryTag>;

/** The tags of one image a page shows at most, the latest first. */
export const MAX_REGISTRY_TAGS = 500;

export const registryImageDetail = z.object({
  name: z.string(),
  tags: z.array(registryTag),
  /** How many tags it has, when that is more than are listed. */
  total: z.number().int().min(0),
});
export type RegistryImageDetail = z.infer<typeof registryImageDetail>;

/** DELETE .../registry/tags */
export const deleteRegistryTagRequest = z.object({
  image: registryImageName,
  tag: registryTagName,
  /** The tag again, as a person typed it. */
  confirm: z.string().min(1, "Required"),
});
export type DeleteRegistryTagRequest = z.input<typeof deleteRegistryTagRequest>;

export const deletedRegistryTag = z.object({ image: z.string(), tag: z.string() });
export type DeletedRegistryTag = z.infer<typeof deletedRegistryTag>;

/** The address of a registry and the name of an image in it, without a tag. */
function isAddressedImage(value: string): boolean {
  const [address = "", ...name] = value.split("/");
  return /^[a-z0-9.-]+(?::\d{1,5})?$/.test(address) && isRegistryImageName(name.join("/"));
}

/**
 * GET /api/v1/image-users: an image with its registry's address, such as `registry.example.com/team/site`.
 * One that has several names, as in a registry with several domains, is given with a comma between them.
 */
export const imageUsersQuery = z.object({
  image: z
    .string()
    .trim()
    .min(1, "Required")
    .max(8192, "This is too long")
    .refine(
      (value) => value.split(",").every(isAddressedImage),
      "Enter an image with its registry's address, such as registry.example.com/team/site",
    ),
});
export type ImageUsersQuery = z.infer<typeof imageUsersQuery>;

/** A service of this panel that runs that image, is set to, or kept a version of it to go back to. */
export const imageUser = z.object({
  projectName: z.string(),
  serviceName: z.string(),
  /** Null for one that names a digest alone. */
  tag: z.string().nullable(),
  digest: z.string().nullable(),
  /** Null for the panel's own server. */
  node: z.string().nullable(),
  /** It runs another version, and kept this one to go back to. */
  kept: z.boolean().default(false),
});
export type ImageUser = z.infer<typeof imageUser>;

export const imageUsers = z.object({
  users: z.array(imageUser),
  /** Services that use it, in projects the caller has no part in. */
  hidden: z.number().int().min(0),
  /** The servers that did not answer, so what they run is not counted. */
  missing: z.array(z.string()),
  /** Whether there are servers the caller has no part in, which were not asked. */
  unasked: z.boolean(),
});
export type ImageUsers = z.infer<typeof imageUsers>;
