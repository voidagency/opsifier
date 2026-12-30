import { builtRefKind, imageBuilderPlatform, imagePlatform } from "@opsifier/contract";
import { z } from "zod";

/** What the panel asks of the server that builds, itself or one of its nodes, and what comes back. */

const account = z.object({ address: z.string(), username: z.string(), password: z.string() });

/** What the builder may take of the server, and where it looks first for what comes from Docker Hub. */
export const builderOrder = z.object({
  cpus: z.number().positive(),
  memoryMb: z.number().int().positive(),
  cacheGb: z.number().int().positive(),
  mirror: z.string().nullable(),
});
export type BuilderOrder = z.infer<typeof builderOrder>;

export const prepareOrder = z.object({
  builder: builderOrder,
  /** The account of the mirror, for the images the builder is measured with. */
  accounts: z.array(account),
});
export type PrepareOrder = z.infer<typeof prepareOrder>;

export const preparedBuilder = z.object({
  /** The version of BuildKit. */
  engine: z.string(),
  platforms: z.array(imageBuilderPlatform),
});
export type PreparedBuilder = z.infer<typeof preparedBuilder>;

/** Takes the builder away, and there is nothing more to say of it. */
export const removeOrder = z.object({});

/** Whether a server has what it takes to build. What it answers is its builder, started if need be. */
export const checkOrder = prepareOrder.extend({
  /** The processor the next build is for, if there is one. */
  platform: imagePlatform.nullable(),
  /** The registries that have to answer it. */
  registries: z.array(z.object({ address: z.string() })),
});
export type CheckOrder = z.infer<typeof checkOrder>;

/** Whether a server has room for that much code, before any of it is sent. */
export const roomOrder = z.object({ bytes: z.number().nonnegative() });

const named = z.object({ key: z.string(), value: z.string() });

/**
 * Everything one build needs beside its code, secrets included and in the clear: it only ever travels inside
 * the link between a panel and its node, and nothing of it stays on the server once the build is over. What
 * opens the repository is not in it: the panel fetches the code itself.
 */
export const buildOrder = z.object({
  /** Keeps the caches of one project's builds from another's. */
  project: z.string(),
  ref: z.object({ kind: builtRefKind, name: z.string() }),
  commit: z.string(),
  dockerfile: z.string(),
  context: z.string(),
  stage: z.string(),
  arguments: z.array(named),
  secrets: z.array(named),
  platform: imagePlatform,
  fresh: z.boolean(),
  /** Where the image goes, by address and repository. It is sent there without any name. */
  targets: z.array(z.object({ address: z.string(), repository: z.string() })).min(1),
  /** The accounts it is sent with, and that its base images are read with. */
  accounts: z.array(account),
  builder: builderOrder,
});
export type BuildOrder = z.infer<typeof buildOrder>;

/** The same for a node, which was sent the code and gave it this name. */
export const sentOrder = buildOrder.extend({ code: z.string() });

export const builtImage = z.object({
  digest: z.string(),
  /** What it was built with, which may have been made for it. */
  builder: preparedBuilder,
});
export type BuiltImage = z.infer<typeof builtImage>;
