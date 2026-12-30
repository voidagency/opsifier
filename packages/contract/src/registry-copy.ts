import { z } from "zod";
import { resourceName } from "./common";
import { nodeChoice } from "./panel-nodes";

const amount = z.number().int().min(0);
const moment = z.iso.datetime();

/** How many registries can follow the same one. */
export const MAX_REGISTRY_COPIES = 3;
/** What is no longer in the original stays in its copies for as many days. */
export const REGISTRY_COPY_KEPT_DAYS = 7;
/** The versions that only a copy has, listed at most. */
export const MAX_REGISTRY_ONLY_HERE = 100;

/** POST .../registry/copies: another registry of the same project, which takes everything this one has. */
export const createRegistryCopyRequest = z.object({ name: resourceName, node: nodeChoice });
export type CreateRegistryCopyRequest = z.infer<typeof createRegistryCopyRequest>;

/**
 * `waiting`: nothing was compared yet. `copying`: it lacks versions, and they are on their way, or it is about
 * to find out what it lacks of what its original has now. `current`: it had everything the last time both were
 * compared. `late`: something is in the way, or was for a while.
 */
export const registryCopyState = z.enum(["waiting", "copying", "current", "late"]);
export type RegistryCopyState = z.infer<typeof registryCopyState>;

/** What is in the way of a copy. */
export const registryCopyProblem = z.enum([
  /** The registry it copies does not answer, or its server does not. */
  "original-silent",
  /** The registry it copies was deleted. */
  "original-gone",
  /** The registry it copies has no image left. Nothing is taken away from the copy for that. */
  "original-empty",
  /** The registry it copies has more versions than one server can tell another of. */
  "too-many",
  /** The registry it copies is on another server and has no address on HTTPS. */
  "no-address",
  /** The copy's server does not reach that address. */
  "unreachable",
  /** What answers at that address does not know the copy. */
  "refused",
  /** The disk of the copy is almost full. */
  "full",
  /** The copy does not answer, or its server does not. */
  "silent",
  /** One of the two servers runs another version of the panel. */
  "outdated",
  /** It does not have versions it was asked for several times, or the panel can't write beside its images. */
  "failed",
]);
export type RegistryCopyProblem = z.infer<typeof registryCopyProblem>;

/** A version that is in a copy, and never was in the registry it copies as far as the copy knows. */
export const registryOnlyHere = z.object({
  image: z.string(),
  tag: z.string(),
  bytes: amount,
  pushedAt: moment.nullable(),
  /** The registry it copies has another version under this tag, which it takes once this one is deleted. */
  differs: z.boolean(),
});
export type RegistryOnlyHere = z.infer<typeof registryOnlyHere>;

/** How far a registry is with copying another. */
export const registryCopyProgress = z.object({
  problem: registryCopyProblem.nullable(),
  /** The last time it had everything the original had. Null for one that never did. */
  currentAt: moment.nullable(),
  /** When both were last compared. */
  comparedAt: moment.nullable(),
  /** What it lacks, and what that takes at most. Null until both were compared. */
  missing: z.object({ versions: amount, bytes: amount }).nullable(),
  /** The versions it has. Null while there is no telling. */
  versions: amount.nullable(),
  /** Those that are no longer in the original, and leave the copy in their turn. */
  leaving: amount,
  /** Far more than usual are to leave at once: how many. They stay until somebody agrees. */
  stopped: amount.nullable(),
  /** Those that differ from the original come first. */
  onlyHere: z.array(registryOnlyHere),
  onlyHereDiffering: amount,
  onlyHereTotal: amount,
});
export type RegistryCopyProgress = z.infer<typeof registryCopyProgress>;

/** A service, and the server it is on: null for the panel's own. */
const place = z.object({ project: z.string(), service: z.string(), node: z.string().nullable() });

export const registryCopy = place.extend({
  state: registryCopyState,
  /** On the server of the original, it would be lost with it. */
  sameServer: z.boolean(),
  ...registryCopyProgress.shape,
});
export type RegistryCopy = z.infer<typeof registryCopy>;

/** What stands in the way of making a copy on a server. */
export const registryCopyObstacle = z.enum(["closed", "silent", "outdated", "no-address"]);
export type RegistryCopyObstacle = z.infer<typeof registryCopyObstacle>;

/** GET .../registry/copies, asked of a registry or of one of its copies. */
export const registryCopies = z.object({
  /** What the one that was asked about is. */
  role: z.enum(["original", "copy"]),
  original: place.extend({
    /** `gone`: it was deleted. `silent`: it does not answer, or its server does not. */
    state: z.enum(["answering", "silent", "gone"]),
    /** Where its images are pulled from, and whether that is on HTTPS. */
    address: z.string().nullable(),
    https: z.boolean(),
    versions: amount.nullable(),
    bytes: amount.nullable(),
  }),
  copies: z.array(registryCopy),
  /** Copies in projects the caller has no part in. */
  hidden: amount,
  /** The servers one can be made on, the original's included. */
  places: z.array(
    z.object({
      /** What to send as `node`. */
      node: z.string(),
      label: z.string().nullable(),
      sameServer: z.boolean(),
      freeBytes: amount.nullable(),
      obstacle: registryCopyObstacle.nullable(),
    }),
  ),
  /** The Action that is putting a copy in the place of the original. */
  switching: z.string().nullable(),
});
export type RegistryCopies = z.infer<typeof registryCopies>;

/** POST .../registry/copy/switch, asked of the copy. */
export const switchRegistryRequest = z.object({
  /** The name of the copy again, as a person typed it. */
  confirm: z.string().min(1, "Required"),
  /**
   * Goes on although the original does not answer, and so without what the copy does not have. When it does
   * answer nothing is lost, whatever this says.
   */
  withoutOriginal: z.boolean().default(false),
});
export type SwitchRegistryRequest = z.input<typeof switchRegistryRequest>;

/** POST .../registry/copy/removals: agrees to as many versions leaving the copy as were shown. */
export const agreeRegistryRemovalsRequest = z.object({ versions: amount });
export type AgreeRegistryRemovalsRequest = z.infer<typeof agreeRegistryRemovalsRequest>;
