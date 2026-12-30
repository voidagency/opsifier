import {
  type RegistryCopyProgress,
  registryCopyProblem,
  registryCopyProgress,
  registryImageName,
  registryTagName,
  resourceName,
} from "@opsifier/contract";
import { z } from "zod";
import { LINK_PREFIX } from "../../../core/link/protocol";
import { DIGEST } from "../client";
import { storedAddress, storedStandby } from "../spec";

/** How many of the addresses of a registry its copies try. */
export const MAX_WAYS = 10;

/** What the panel asks the server of a registry or of its copy, one path for each operation. */
export const COPIES_PATH = `${LINK_PREFIX}/registry-copies`;
/** The versions of a registry that has some hundred thousand of them. With more it is said to have too many. */
export const MAX_LISTING_BYTES = 32 * 1024 * 1024;
/** Such a list, with what else is said along with it. */
export const MAX_TOLD_BYTES = MAX_LISTING_BYTES + 1024 * 1024;

/** The id of a service, which it keeps wherever it goes. */
export const registryId = z.uuid();
/** Whatever a project or a service can have been called. */
const name = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);
const bytes = z.number().int().min(0);
const moment = z.iso.datetime().nullable();
const passwordHash = z.string().regex(/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/);

/** One version of an image, and when it was sent and last downloaded, as the registry that has it says. */
export const listedVersion = z.object({
  tag: registryTagName,
  digest: z.string().regex(DIGEST),
  bytes,
  sentAt: moment,
  downloadedAt: moment,
});
export type ListedVersion = z.infer<typeof listedVersion>;

const listedImages = z.array(z.object({ name: registryImageName, versions: z.array(listedVersion) }));

/** Everything a registry has at one moment. */
export interface Listing {
  /** The same for the same content. */
  mark: string;
  images: z.infer<typeof listedImages>;
}

/** A list as it is told: without its content for whoever has it already. */
export const toldListing = z.object({
  mark: z.string().max(64),
  images: listedImages.nullable(),
});
export type ToldListing = z.infer<typeof toldListing>;

/** Of a copy nothing is known of yet. */
export const NOTHING_KNOWN: RegistryCopyProgress = {
  problem: null,
  currentAt: null,
  comparedAt: null,
  missing: null,
  versions: null,
  leaving: 0,
  stopped: null,
  onlyHere: [],
  onlyHereDiffering: 0,
  onlyHereTotal: 0,
};

export const namedRegistry = z.object({ id: registryId, project: name, service: name });

/** A registry of a server, and what it has to do with others. */
export const surveyedRegistry = namedRegistry.extend({
  answering: z.boolean(),
  /** What its images take on the disk. Null when there is no telling. */
  usedBytes: bytes.nullable(),
  addresses: z.array(storedAddress),
  /** The copies it lets in. */
  copies: z.array(z.object({ id: registryId, passwordHash })),
  copyOf: namedRegistry
    .extend({
      passwordHash,
      serving: z.boolean(),
      progress: registryCopyProgress,
      /** Its original has something else than what the two were last compared by. */
      isBehind: z.boolean(),
    })
    .nullable(),
});
export type SurveyedRegistry = z.infer<typeof surveyedRegistry>;

/** `rooms`: measures the disks as well, for somebody who looks. */
export const surveyRequest = z.object({ rooms: z.boolean() });

export const survey = z.object({
  registries: z.array(surveyedRegistry),
  /** What is left on the disk where new services go. Null when it was not measured. */
  freeBytes: bytes.nullable(),
});
export type Survey = z.infer<typeof survey>;

/** What a registry has, for whoever may know it already. `fresh`: nothing of it is remembered from before. */
export const listRequest = z.object({
  id: registryId,
  known: z.string().max(64).nullable(),
  fresh: z.boolean(),
});

export const listAnswer = z.object({
  /** Null when the registry does not answer, or has too many versions. */
  listing: toldListing.nullable(),
  hasTooMany: z.boolean(),
  /** What the one that takes its place takes over. */
  standby: storedStandby,
});

export const followRequest = z.object({
  id: registryId,
  /** The registry it copies, as it is called now, and the ways to it, the first to try before the others. */
  original: namedRegistry.extend({ ways: z.array(z.url({ protocol: /^https?$/ })).max(MAX_WAYS) }),
  /** What the panel knows to be in the way. */
  problem: registryCopyProblem.nullable(),
  listing: toldListing.nullable(),
  standby: storedStandby.nullable(),
});
export type FollowRequest = z.infer<typeof followRequest>;

export const followAnswer = z.object({
  /** It has to be told everything its original has: it has not kept what it was told before. */
  needsListing: z.boolean(),
});

export const createCopyRequest = z.object({
  project: name,
  service: resourceName,
  original: namedRegistry,
  actorEmail: z.string().nullable(),
});

export const createCopyAnswer = z.object({ id: registryId });

export const accountsRequest = z.object({
  id: registryId,
  copies: z.array(z.object({ id: registryId, passwordHash })),
});

/** For as long nobody pushes to a registry, counted by its own server. With 0 they do again at once. */
export const holdRequest = z.object({ id: registryId, seconds: z.number().int().min(0).max(3600) });

/** Whether a registry was seen to go by what was just saved for it. */
export const appliedAnswer = z.object({ applied: z.boolean() });

/**
 * Whether a copy has everything of the list with this mark. `thorough`: what it was found to have before is
 * looked into again, down to the layers.
 */
export const settleRequest = z.object({
  id: registryId,
  mark: z.string().max(64),
  thorough: z.boolean(),
});
export const settleAnswer = z.object({
  complete: z.boolean(),
  /** What was asked for is under way. When not, something else had to end first: it is to be asked again. */
  begun: z.boolean(),
  progress: registryCopyProgress,
});

/** One version of a registry, to look for on its address. */
export const sample = z.object({
  image: registryImageName,
  tag: registryTagName,
  digest: z.string().regex(DIGEST),
});
export type Sample = z.infer<typeof sample>;

/** Has a copy let in whoever its original does, and the panel with a password of this moment. */
export const serveRequest = z.object({
  id: registryId,
  tryHash: passwordHash,
  /** What the services of the panel sign in to the original with. Null when that is not known here. */
  services: z.string().min(1).nullable(),
});
export const serveAnswer = appliedAnswer.extend({
  addresses: z.array(storedAddress),
  /** Null for one that has nothing. */
  sample: sample.nullable(),
});

export const assignRequest = z.object({
  registries: z.array(z.object({ id: registryId, addresses: z.array(storedAddress) })).max(2),
});

/** Makes a copy the original. For as long nobody pushes to it, unless the panel lets them in before. */
export const promoteRequest = holdRequest;

/** Makes a registry the copy of another, whatever it was. */
export const demoteRequest = z.object({ id: registryId, original: namedRegistry });

/** Agrees to as many versions leaving a copy as were shown. */
export const agreeRequest = z.object({ id: registryId, versions: bytes });
export const agreeAnswer = z.object({ agreed: z.boolean() });

export const nothing = z.object({});
