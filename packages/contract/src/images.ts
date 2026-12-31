import { z } from "zod";
import { actionOrigin } from "./actions";
import { projectName, resourceName, wholeNumber } from "./common";
import {
  imageRefKind,
  imageRefPattern,
  imageTagName,
  imageTagTemplate,
  repositoryRef,
  rulesPreview,
  SHORT_COMMIT_CHARS,
  unknownTemplateWords,
} from "./image-rules";
import { nodeChoice } from "./panel-nodes";
import { asRepeated, asRequested } from "./requests";
import { buildSecretName, buildVariablesText, saveBuildSecretRequest } from "./service-tabs/environment";
import { buildPath, githubRepository, gitRef, gitRemoteUrl, isSafeRelativeFile } from "./service-tabs/source";

export const MAX_IMAGES_PER_PROJECT = 100;
export const MAX_IMAGE_RULES = 30;
export const MAX_NAMES_PER_RULE = 8;
/** The registries one build sends its image to. */
export const MAX_IMAGE_TARGETS = 4;
/** The other registries a build may read base images from. */
export const MAX_IMAGE_READS = 8;
/** More than this in one look at a repository is no work of a team, and none of it is built by itself. */
export const MAX_NEW_AT_ONCE = 30;
/** The builds kept of each image. The registries keep what they were sent. */
export const IMAGE_BUILDS_KEPT = 500;

/** Every build is an Action of this type, from the moment its turn comes. */
export const imageBuildActionType = "image.build";
/** Gives an image already built one more name, without building anything. */
export const imageTagActionType = "image.tag";
/** Starts a server's builder with its limits, or takes it away. */
export const imageBuilderActionType = "image.builder";

/**
 * The processor an image is made for. It is chosen for each image and never read from the server that builds
 * it: what is built on one processor usually runs on another.
 */
export const imagePlatforms = ["linux/amd64", "linux/arm64"] as const;
export const imagePlatform = z.enum(imagePlatforms);
export type ImagePlatform = z.infer<typeof imagePlatform>;
export const defaultImagePlatform: ImagePlatform = "linux/amd64";

/** Why something did not go as asked. `code` is what a translation is found by. */
export const imageProblem = z.object({
  code: z.string(),
  message: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});
export type ImageProblem = z.infer<typeof imageProblem>;

// Destinations: the registries, and the account the panel uses at each.

export const DOCKER_HUB = "docker.io";
/** The other names of Docker Hub, which would each look like another registry. */
const DOCKER_HUB_ALIASES: ReadonlySet<string> = new Set([
  "hub.docker.com",
  "index.docker.io",
  "registry.docker.io",
  "registry-1.docker.io",
  "registry.hub.docker.com",
  "www.docker.com",
  "docker.com",
]);

function normalizeRegistryAddress(value: string): string {
  const host = value
    .toLowerCase()
    .replace(/^https:\/\//, "")
    .replace(/\/(?:v[12]\/?)?$/, "")
    .replace(/:443$/, "");
  return DOCKER_HUB_ALIASES.has(host) ? DOCKER_HUB : host;
}

/** Where a registry is: a host name, and a port when it isn't the usual one. It is only reached over HTTPS. */
export const registryAddress = z
  .string()
  .trim()
  .min(1, "Required")
  .max(255, "This is too long")
  .overwrite(normalizeRegistryAddress)
  .regex(
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::[1-9][0-9]{0,4})?$/,
    "Enter an address such as registry.example.com",
  )
  // Without either, Docker would read it as the first part of a name on Docker Hub.
  .refine((value) => /[.:]/.test(value), "Enter an address such as registry.example.com")
  .refine((value) => value.split(":")[0] !== "localhost", "Enter an address the servers can reach");

const REPOSITORY_PART = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";

/** The name of an image in a registry, without the registry's address nor what follows the colon. */
export const registryRepository = z
  .string()
  .trim()
  .min(1, "Required")
  .max(200, "This is too long")
  .regex(new RegExp(`^${REPOSITORY_PART}(?:/${REPOSITORY_PART})*$`), "Use a name such as team/app");

/** `external`: a registry somebody runs elsewhere, whose address and account were typed here. */
export const imageDestinationKind = z.enum(["external"]);
export type ImageDestinationKind = z.infer<typeof imageDestinationKind>;

const destinationName = z.string().trim().min(1, "Required").max(64, "Must be at most 64 characters");
const accountName = z
  .string()
  .trim()
  .min(1, "Required")
  .max(256, "This is too long")
  // It is written before a colon, and the password after it.
  .regex(/^[^\s:]+$/, "Must not contain a space or a colon");
const accountPassword = z.string().min(1, "Required").max(4096, "This is too long");

export const imageDestination = z.object({
  id: z.string(),
  name: z.string(),
  kind: imageDestinationKind,
  address: z.string(),
  username: z.string(),
  /** How many images are sent there or read from it. */
  images: z.number().int(),
  /** The last time the panel signed in there. Null before the first. */
  lastCheckAt: z.iso.datetime().nullable(),
  problem: imageProblem.nullable(),
  createdAt: z.iso.datetime(),
});
export type ImageDestination = z.infer<typeof imageDestination>;

/** GET /api/v1/image-destinations. No password is ever in it. */
export const imageDestinationList = z.object({ items: z.array(imageDestination) });
export type ImageDestinationList = z.infer<typeof imageDestinationList>;

/** POST /api/v1/image-destinations. The panel signs in with it before keeping it. */
export const createImageDestinationRequest = z.object({
  name: destinationName,
  address: registryAddress,
  username: accountName,
  password: accountPassword,
});
export type CreateImageDestinationRequest = z.input<typeof createImageDestinationRequest>;

/** PUT /api/v1/image-destinations/{id}. Leaving the password out keeps it, unless the address changes. */
export const updateImageDestinationRequest = createImageDestinationRequest.extend({
  password: accountPassword.optional(),
});
export type UpdateImageDestinationRequest = z.input<typeof updateImageDestinationRequest>;

export const imageDestinationPath = z.object({ id: z.string().min(1).max(64) });

// Builders: the servers that may build, and how much of themselves they give to it.

/** What a server's builder may take. The rest of the server never has to wait for it. */
export const imageBuilderLimits = z.object({
  cpus: z.number().min(0.5, "At least half a core").max(256, "This is too much").multipleOf(0.5),
  memoryMb: z
    .number()
    .int("Must be a whole number")
    .min(1024, "At least 1 GB")
    .max(1024 * 1024),
  /** The builds it runs at the same time. The others wait their turn. */
  atOnce: z.number().int("Must be a whole number").min(1).max(8, "At most 8"),
  /** What it may keep on disk from one build to the next. */
  cacheGb: z.number().int("Must be a whole number").min(5, "At least 5 GB").max(4096),
});
export type ImageBuilderLimits = z.infer<typeof imageBuilderLimits>;

/**
 * How a processor's programs run on this server: `own` is its own processor, `kernel` the emulator the server
 * has, `bundled` the one that comes with the builder. The times are those of the same small piece of work.
 */
export const imageBuilderPlatform = z.object({
  platform: imagePlatform,
  way: z.enum(["own", "kernel", "bundled"]),
  ownMs: z.number().int().nullable(),
  kernelMs: z.number().int().nullable(),
  bundledMs: z.number().int().nullable(),
});
export type ImageBuilderPlatform = z.infer<typeof imageBuilderPlatform>;

export const imageBuilder = imageBuilderLimits.extend({
  /** The name of the server, `main` for the panel's own. */
  server: z.string(),
  /** Builds the images that name no server. */
  isDefault: z.boolean(),
  /** The registry tried first for whatever comes from Docker Hub. */
  mirror: z.object({ id: z.string(), name: z.string(), address: z.string() }).nullable(),
  /** `idle`: it starts with the next build. `failed`: the last attempt to start it did not work. */
  status: z.enum(["idle", "preparing", "ready", "failed"]),
  problem: imageProblem.nullable(),
  /** The version of the program that builds. */
  engine: z.string().nullable(),
  platforms: z.array(imageBuilderPlatform),
  preparedAt: z.iso.datetime().nullable(),
  /** How many images are built there and nowhere else. */
  images: z.number().int(),
  running: z.number().int(),
  waiting: z.number().int(),
  /** Which of the others would build the images that name no server, were this one no more. Null when none would. */
  heir: z.string().nullable(),
});
export type ImageBuilder = z.infer<typeof imageBuilder>;

/** GET /api/v1/image-builders */
export const imageBuilderList = z.object({ items: z.array(imageBuilder) });
export type ImageBuilderList = z.infer<typeof imageBuilderList>;

/** PUT /api/v1/image-builders/{server}: lets this server build, or changes what its builder may take. */
export const saveImageBuilderRequest = imageBuilderLimits.extend({
  /** The id of a destination. Null goes straight to Docker Hub. */
  mirror: z.string().min(1).max(64).nullable().default(null),
  /** True makes it the one that builds the images that name no server, in place of the one before. */
  isDefault: z.boolean().default(false),
});
export type SaveImageBuilderRequest = z.input<typeof saveImageBuilderRequest>;

export const imageBuilderPath = z.object({ server: z.string().min(1).max(32) });

// Images: what to build, from where, for whom.

const stripRoot = (value: string) => value.replace(/^(?:\.?\/)+/, "");

/** A file of the repository, from its root. */
const repositoryFile = z
  .string()
  .trim()
  .min(1, "Required")
  .max(1024, "This is too long")
  .overwrite(stripRoot)
  .refine((value) => value !== "" && isSafeRelativeFile(value), "Use a path inside the repository");

const stageName = z
  .string()
  .trim()
  .max(128, "This is too long")
  .regex(/^(?:[A-Za-z0-9][A-Za-z0-9._-]*)?$/, "Use the name of a stage of the Dockerfile");

export const imageSource = z.discriminatedUnion("type", [
  z.object({ type: z.literal("github"), repository: githubRepository }),
  z.object({ type: z.literal("git"), url: gitRemoteUrl }),
]);
export type ImageSource = z.infer<typeof imageSource>;

/** How the image is made, unless the rule that takes a branch or a tag says otherwise. */
export const imageRecipe = z.object({
  dockerfile: repositoryFile.default("Dockerfile"),
  /** The folder the Dockerfile copies from, seen from the root of the repository like the Dockerfile itself. */
  context: buildPath.default("/"),
  /** Blank for the last stage. */
  stage: stageName.default(""),
});
export type ImageRecipe = z.infer<typeof imageRecipe>;

/** One rule as it is sent: what to follow, how to call it, and what it changes of the image's own recipe. */
export const saveImageRule = z
  .object({
    /** The rule it takes the place of. A new one has none. */
    id: z.string().min(1).max(32).optional(),
    on: imageRefKind,
    pattern: imageRefPattern,
    tags: z.array(imageTagTemplate).min(1, "Required").max(MAX_NAMES_PER_RULE, "Too many names"),
    /** Null keeps the image's, here and below. */
    dockerfile: repositoryFile.nullable().default(null),
    context: buildPath.nullable().default(null),
    stage: stageName.nullable().default(null),
    /**
     * `NAME=value` lines, added to the image's own arguments and winning over them. Left out, the rule keeps
     * those it has.
     */
    arguments: buildVariablesText.optional(),
  })
  .superRefine((rule, context) => {
    for (const [index, template] of rule.tags.entries()) {
      const [unknown] = unknownTemplateWords(rule.pattern, template);
      if (unknown !== undefined) {
        context.addIssue({
          code: "custom",
          path: ["tags", index],
          message: `{${unknown}} is not in the pattern`,
        });
      }
    }
  });
export type SaveImageRule = z.input<typeof saveImageRule>;

const imageRules = z
  .array(saveImageRule)
  .max(MAX_IMAGE_RULES, `At most ${MAX_IMAGE_RULES} rules`)
  .superRefine((rules, context) => {
    const seen = new Set<string>();
    for (const [index, rule] of rules.entries()) {
      const key = `${rule.on}:${rule.pattern}`;
      if (seen.has(key)) {
        context.addIssue({
          code: "custom",
          path: [index, "pattern"],
          message: "A rule above already takes this",
        });
      }
      seen.add(key);
    }
  });

const saveImageTarget = z.object({
  /** The id of a destination. */
  destination: z.string().min(1, "Required").max(64),
  repository: registryRepository,
});

const imageFields = {
  source: imageSource,
  ...imageRecipe.shape,
  /** `NAME=value` lines. They can be read back from the image: a password belongs in a build secret. */
  arguments: buildVariablesText.optional(),
  platform: imagePlatform.default(defaultImagePlatform),
  /**
   * The server that builds it. Null for whichever is the default at the time, as when it is left out of a new
   * image. Left out of a change, it stays as it was, a server that is gone included.
   */
  server: nodeChoice.nullable().optional(),
  targets: z
    .array(saveImageTarget)
    .min(1, "Choose where to send it")
    .max(MAX_IMAGE_TARGETS, `At most ${MAX_IMAGE_TARGETS} registries`),
  /** The ids of the other destinations whose private images this one is built on. */
  reads: z.array(z.string().min(1).max(64)).max(MAX_IMAGE_READS).default([]),
  /** In order: the first that takes a branch or a tag is the one. */
  rules: imageRules.default([]),
  /** Looks at the repository every few minutes, and builds what the rules take. */
  watch: z.boolean().default(true),
};

/** POST /api/v1/projects/{project}/images */
export const createImageRequest = z.object({ name: resourceName, ...imageFields });
export type CreateImageRequest = z.input<typeof createImageRequest>;

/** PUT /api/v1/projects/{project}/images/{image}. Arguments left out stay as they are. */
export const updateImageRequest = z.object(imageFields);
export type UpdateImageRequest = z.input<typeof updateImageRequest>;

/** DELETE /api/v1/projects/{project}/images/{image}. `confirm` is the image's exact name. */
export const deleteImageRequest = z.object({ confirm: z.string() });
export type DeleteImageRequest = z.infer<typeof deleteImageRequest>;

export const imagePath = z.object({ project: projectName, image: resourceName });
export const imageBuildPath = imagePath.extend({ number: wholeNumber(1, 2 ** 31) });
export const imageSecretPath = imagePath.extend({ name: buildSecretName });

/** PUT .../secrets/{name}. What is left out stays as it was. A value can be replaced, and never read back. */
export const saveImageSecretRequest = z.object({
  /** Has to be there the first time. */
  value: saveBuildSecretRequest.shape.value.optional(),
  /**
   * Gives it to the builds of Git tags and to no other. The steps of a build may do what they like with what
   * they are given, and whoever pushes a branch writes them.
   */
  tagsOnly: z.boolean().optional(),
});
export type SaveImageSecretRequest = z.input<typeof saveImageSecretRequest>;

export const imageRule = z.object({
  id: z.string(),
  on: imageRefKind,
  pattern: z.string(),
  tags: z.array(z.string()),
  dockerfile: z.string().nullable(),
  context: z.string().nullable(),
  stage: z.string().nullable(),
  /** The names of its own arguments. */
  arguments: z.array(z.string()),
});
export type ImageRule = z.infer<typeof imageRule>;

const destinationSummary = z.object({ id: z.string(), name: z.string(), address: z.string() });

export const imageTarget = z.object({ destination: destinationSummary, repository: z.string() });
export type ImageTarget = z.infer<typeof imageTarget>;

/** What tells the panel about a push at once, instead of at the next look at the repository. */
export const imageSignal = z.object({
  /** Relative to the panel's address, which the browser knows better than the server. */
  path: z.string(),
  /** Put on GitHub by the panel itself, as opposed to by hand. */
  managed: z.boolean(),
  /** The repository changed since it was made: it is refused until it is made again. */
  paused: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type ImageSignal = z.infer<typeof imageSignal>;

/** Where a Git host says that something was pushed. The id names the signal and proves nothing. */
export const imageSignalPath = (id: string) => `/api/v1/images/hook/${id}`;

/** POST .../signal. */
export const issuedImageSignal = z.object({
  signal: imageSignal,
  /** For whoever puts it on the Git host by hand. Shown here and nowhere else, and null when GitHub was given it. */
  secret: z.string().nullable(),
  /** GitHub's words when it did not let the panel put it there. Nothing is wrong: it can be put there by hand. */
  refusal: z.string().nullable(),
});
export type IssuedImageSignal = z.infer<typeof issuedImageSignal>;

/** What a signal answers: whether the panel goes and looks at the repository for it. */
export const imageSignalAnswer = z.object({ looking: z.boolean() });
export type ImageSignalAnswer = z.infer<typeof imageSignalAnswer>;

/** POST .../look: what was new in the repository, read there and then. */
export const imageLook = z.object({
  /** The Git tags that were moved since their version was given. It is given once, so nothing is built. */
  moved: z.array(z.string()),
  /** How many builds were put in line. */
  builds: z.number().int(),
  /** How many branches and tags were new, when they were more than the panel builds by itself. */
  tooMany: z.number().int().nullable(),
});
export type ImageLook = z.infer<typeof imageLook>;

export const imageDeployKey = z.object({
  publicKey: z.string(),
  fingerprint: z.string(),
  /** The one repository it may be offered to. Null until it has been used for one. */
  boundTo: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type ImageDeployKey = z.infer<typeof imageDeployKey>;

/** GET /api/v1/projects/{project}/images/{image}/settings. Values of arguments and secrets are never in it. */
export const imageSettings = z.object({
  projectName: z.string(),
  name: z.string(),
  source: imageSource,
  deployKey: imageDeployKey.nullable(),
  dockerfile: z.string(),
  context: z.string(),
  stage: z.string(),
  arguments: z.array(z.string()),
  /** When each value was last set, and whether only the builds of Git tags are given it. */
  secrets: z.array(z.object({ name: z.string(), updatedAt: z.iso.datetime(), tagsOnly: z.boolean() })),
  platform: imagePlatform,
  server: z.string().nullable(),
  /** The server it was built on, which is no longer one of the panel's. Nothing builds it until one is chosen. */
  lostServer: z.string().nullable(),
  targets: z.array(imageTarget),
  reads: z.array(destinationSummary),
  rules: z.array(imageRule),
  watch: z.boolean(),
  signal: imageSignal.nullable(),
  /** Whether the panel can put its signal on GitHub by itself. */
  githubConfigured: z.boolean(),
});
export type ImageSettings = z.infer<typeof imageSettings>;

/** POST .../arguments/reveal: the text of every argument, for whoever may change it. */
export const imageArguments = z.object({
  arguments: z.string(),
  /** By the id of the rule, for those that have some. */
  rules: z.record(z.string(), z.string()),
});
export type ImageArguments = z.infer<typeof imageArguments>;

// Builds.

/** `waiting`: its turn has not come. The other states are those of any Action. */
export const imageBuildStatus = z.enum(["waiting", "running", "succeeded", "failed", "cancelled"]);
export type ImageBuildStatus = z.infer<typeof imageBuildStatus>;

/** `manual`: a person. `push`: a signal from the Git host. `watch`: the regular look. `retry`: one done again. */
export const imageBuildTrigger = z.enum(["manual", "push", "watch", "retry"]);
export type ImageBuildTrigger = z.infer<typeof imageBuildTrigger>;

/**
 * What became of a name in one registry. `kept`: it was left where it was, on a newer image or on the same
 * version. `refused`: a version of that name already holds something else.
 */
export const imageNameOutcome = z.enum(["pending", "done", "kept", "refused", "failed"]);
export type ImageNameOutcome = z.infer<typeof imageNameOutcome>;

export const imageBuildName = z.object({
  name: z.string(),
  /** False for a version, which is given once. */
  moves: z.boolean(),
  /** By registry and repository, such as `docker.io/team/app`. */
  outcomes: z.record(z.string(), imageNameOutcome),
});
export type ImageBuildName = z.infer<typeof imageBuildName>;

/**
 * Why a build waits. `turn`: for the ones before it. `no_server`: no server may build it. `server_gone`: the
 * one chosen for its image is no longer one of the panel's, and somebody has to choose another. `trouble`: for
 * something it needs, and that others need too, to work again. It then starts by itself.
 */
export const imageBuildWait = z.object({
  reason: z.enum(["turn", "no_server", "server_gone", "trouble"]),
  /** What is wrong with what it needs. */
  problem: imageProblem.nullable(),
  /** How many go before it on the same server, whoever they belong to. */
  ahead: z.number().int(),
});
export type ImageBuildWait = z.infer<typeof imageBuildWait>;

export const builtRefKind = z.enum(["branch", "tag", "commit"]);
export type BuiltRefKind = z.infer<typeof builtRefKind>;

export const imageBuild = z.object({
  projectName: z.string(),
  imageName: z.string(),
  /** From 1, for each image. */
  number: z.number().int(),
  status: imageBuildStatus,
  wait: imageBuildWait.nullable(),
  trigger: imageBuildTrigger,
  actorEmail: z.string().nullable(),
  origin: actionOrigin,
  /** What the origin leaves out: an API key's name, or who pushed. */
  originDetail: z.string().nullable(),
  /** What the program that asked for it knows it by. Null when it was asked for without a key. */
  requestKey: z.string().nullable(),
  /** The repository it was read from, as it was then. Null for a viewer, as what a service is made of. */
  repository: z.string().nullable(),
  ref: z.object({ kind: builtRefKind, name: z.string() }),
  commit: z.string(),
  /** Null for a viewer. */
  recipe: z.object({ dockerfile: z.string(), context: z.string(), stage: z.string() }).nullable(),
  /** Every step was done again, whatever the server had kept. */
  fresh: z.boolean(),
  names: z.array(imageBuildName),
  /** Somebody chose these names, in place of those of the rules. Doing it again takes a maintainer too. */
  chosen: z.boolean(),
  /** The registries and repositories it goes to, such as `docker.io/team/app`. */
  repositories: z.array(z.string()),
  /** Where it was built, or will be. Null when no server may build. */
  server: z.string().nullable(),
  platform: imagePlatform,
  /** What names this exact image in every registry. */
  digest: z.string().nullable(),
  /** What a server downloads of it, all layers together. */
  sizeBytes: z.number().nullable(),
  /**
   * The same for the image built before it, for the same processor. Null for a first one. A server behind this version
   * does not say.
   */
  sizeBefore: z.number().nullable().default(null),
  /** The build whose image it gave names to, when the same code was already built. */
  reusedBuild: z.number().int().nullable(),
  problem: imageProblem.nullable(),
  /** The Action that holds its log. Null while it waits. */
  actionId: z.string().nullable(),
  /** How many times it went back in line behind the others, for something they need as well. */
  returns: z.number().int(),
  requestedAt: z.iso.datetime(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
});
export type ImageBuild = z.infer<typeof imageBuild>;

const MB = 1_000_000;

/**
 * What an image gained on the one before it, once that is worth a word: a fifth more, and 50 MB at least. Something
 * was often left in it that no container needs, and every server that runs it finds room for that.
 */
export function gainedBytes({
  sizeBytes,
  sizeBefore,
}: Pick<ImageBuild, "sizeBytes" | "sizeBefore">): number | null {
  if (sizeBytes === null || sizeBefore === null) {
    return null;
  }
  const gained = sizeBytes - sizeBefore;
  return gained >= 50 * MB && gained >= sizeBefore / 5 ? gained : null;
}

/** What a build that was asked for is answered with. */
export const askedImageBuild = imageBuild.extend(asRepeated);
export type AskedImageBuild = z.infer<typeof askedImageBuild>;

/**
 * What the panel calls the image of a commit nobody chose a name for: the code, then the build that made it.
 * The same code can be built twice and give two images, such as when a secret changed, and each has its name.
 */
export const commitImageName = (commit: string, build: number): string =>
  `commit-${commit.slice(0, SHORT_COMMIT_CHARS)}-${build}`;

/** GET .../builds: the newest first. */
export const listImageBuildsQuery = z.object({
  limit: wholeNumber(1, 100).default(20),
  /** The number to go on from, itself left out. */
  before: wholeNumber(1, 2 ** 31).optional(),
});
export type ListImageBuildsQuery = z.infer<typeof listImageBuildsQuery>;

export const imageBuildPage = z.object({
  items: z.array(imageBuild),
  /** Pass as `before` to load the next page. Null when there is nothing more. */
  next: z.number().int().nullable(),
});
export type ImageBuildPage = z.infer<typeof imageBuildPage>;

/** POST .../builds */
export const startImageBuildRequest = z
  .object({
    /**
     * A commit has no name of its own. Without one that somebody chose, it has to be where a branch or a tag
     * that the rules take is, or was when the panel looked. It is built as that one would be, and named after
     * the commit and its build.
     */
    ref: z.object({ kind: builtRefKind, name: gitRef }),
    /** The names to give, in place of those of the rules. Takes a maintainer of the project. */
    names: z.array(imageTagName).min(1, "Required").max(MAX_NAMES_PER_RULE, "Too many names").optional(),
    /** Does every step again and reads the base images again, instead of using what the server kept. */
    fresh: z.boolean().default(false),
    /** Takes over a name that a registry already gives to an image this panel didn't build. */
    replace: z.boolean().default(false),
    ...asRequested,
  })
  .refine(({ ref }) => ref.kind !== "commit" || /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref.name), {
    path: ["ref", "name"],
    message: "Enter the whole commit, 40 characters",
  });
export type StartImageBuildRequest = z.input<typeof startImageBuildRequest>;

/** A name of the image as the registries have it now, after this panel gave it. */
export const imageTag = z.object({
  name: z.string(),
  moves: z.boolean(),
  /** The build it leads to. */
  build: z.number().int(),
  digest: z.string(),
  /** Who gave it by hand. Null when a build did. */
  actorEmail: z.string().nullable(),
  /** For a version, the commit its Git tag was moved to since. The image stays what it was. */
  movedTo: z.string().nullable(),
  updatedAt: z.iso.datetime(),
});
export type ImageTag = z.infer<typeof imageTag>;

export const listImageTagsQuery = z.object({
  /** Only the names that hold this. */
  q: z.string().trim().max(128).default(""),
  limit: wholeNumber(1, 200).default(100),
});

/** GET .../tags: the last given first. */
export const imageTagList = z.object({
  items: z.array(imageTag),
  /** How many there are in all. */
  total: z.number().int(),
});
export type ImageTagList = z.infer<typeof imageTagList>;

/** POST .../tags: gives the image of a build one more name, in every registry it is in. Builds nothing. */
export const giveImageTagRequest = z.object({
  name: imageTagName,
  /** The number of the build. */
  build: z.number().int().min(1),
  /** Takes over a name that a registry already gives to an image this panel didn't build. */
  replace: z.boolean().default(false),
});
export type GiveImageTagRequest = z.input<typeof giveImageTagRequest>;

/** One image, as the list shows it. */
export const imageEntry = z.object({
  projectName: z.string(),
  name: z.string(),
  /** `owner/repo` on GitHub, otherwise the address. Null for a viewer. */
  repository: z.string().nullable(),
  platform: imagePlatform,
  /** Where it is built. Null when no server may build. */
  server: z.string().nullable(),
  /** The server chosen for it, once that one is no longer the panel's: somebody has to choose another. */
  lostServer: z.string().nullable(),
  repositories: z.array(z.string()),
  /**
   * The branches and tags of its repository that its rules take, in their order. None for a viewer, and from a
   * server behind this version.
   */
  rules: z.array(z.object({ on: imageRefKind, pattern: z.string() })).default([]),
  watch: z.boolean(),
  /** Whether what its rules take is built by itself: the panel looks at the repository, or is told of a push. */
  followed: z.boolean(),
  /** The last time the panel looked at the repository. */
  watchedAt: z.iso.datetime().nullable(),
  /** What kept the repository from being read the last time. Null when nothing did. */
  repositoryProblem: imageProblem.nullable(),
  /** The ids of the troubles that keep it from being built, among those of the list. */
  troubles: z.array(z.string()),
  /** The last build that isn't waiting. */
  lastBuild: imageBuild.nullable(),
  waiting: z.number().int(),
  /** The last names given. */
  tags: z.array(imageTag),
  createdAt: z.iso.datetime(),
});
export type ImageEntry = z.infer<typeof imageEntry>;

/**
 * One thing that keeps several images from being built: the host of their code, a registry they go to, or the
 * server that builds them. It is told once, whatever the number of images. Their builds wait for it to be
 * over, and nobody has to start them again.
 */
export const imageTrouble = z.object({
  id: z.string(),
  kind: z.enum(["host", "registry", "server"]),
  /** Such as `github.com`, the name or the address of a registry, or a server, `main` for the panel's own. */
  name: z.string(),
  problem: imageProblem,
  since: z.iso.datetime(),
  /** How many of the images the caller may see it holds. */
  images: z.number().int(),
});
export type ImageTrouble = z.infer<typeof imageTrouble>;

/** GET /api/v1/images: every image the caller may see. */
export const imageList = z.object({
  items: z.array(imageEntry),
  troubles: z.array(imageTrouble),
  /** What runs, then what waits, in the order it goes. */
  queue: z.array(imageBuild),
  /** Whether the caller may create one. */
  canCreate: z.boolean(),
  /** What an image needs before it can be built: a server that may build and a registry to send it to. */
  ready: z.object({ server: z.boolean(), destination: z.boolean() }),
});
export type ImageList = z.infer<typeof imageList>;

/** GET .../refs: the branches and tags of the repository, read there and then. */
export const imageRefs = z.object({
  items: z.array(repositoryRef),
  /** The repository has more of them than the panel lists. */
  cut: z.boolean(),
});
export type ImageRefs = z.infer<typeof imageRefs>;

/** POST /api/v1/projects/{project}/images/preview: what rules would make of a repository. Saves nothing. */
export const previewImageRequest = z
  .object({
    /** An image that exists, whose repository and deploy key are used unless `source` says otherwise. */
    image: resourceName.optional(),
    source: imageSource.optional(),
    ...imageRecipe.shape,
    rules: imageRules,
  })
  .refine(({ image, source }) => image !== undefined || source !== undefined, {
    path: ["source"],
    message: "Required",
  });
export type PreviewImageRequest = z.input<typeof previewImageRequest>;

export const imagePreview = z.object({
  ...rulesPreview.shape,
  /** In the order of the rules, each with the recipe it ends up with. */
  rules: z.array(rulesPreview.shape.rules.element.extend({ recipe: imageRecipe })),
  refs: imageRefs,
});
export type ImagePreview = z.infer<typeof imagePreview>;
