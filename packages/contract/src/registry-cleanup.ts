import { z } from "zod";
import { wholeNumber } from "./common";
import { registryImagePattern, registryPatternCovers, registryTagName } from "./registry";

/** A whole tag, or the start of one followed by `*`. */
export const isRegistryTagPattern = (value: string): boolean =>
  value === "*" || registryTagName.safeParse(value.endsWith("*") ? value.slice(0, -1) : value).success;

export const registryTagPattern = z
  .string()
  .trim()
  .min(1, "Required")
  .refine(isRegistryTagPattern, "Enter a tag such as 1.2.0, or the start of one and *");

export const MAX_REGISTRY_RULES = 50;
export const MAX_REGISTRY_PRODUCTION_TAGS = 20;
export const MAX_REGISTRY_KEPT_DAYS = 3650;
export const MAX_REGISTRY_KEPT_VERSIONS = 1000;

/** How long the versions a rule is about stay. */
export const registryKeep = z.discriminatedUnion("type", [
  z.object({ type: z.literal("always") }),
  /** Until that many days after they were sent. */
  z.object({ type: z.literal("days"), days: wholeNumber(1, MAX_REGISTRY_KEPT_DAYS) }),
  /** The last ones of each image. */
  z.object({ type: z.literal("latest"), count: wholeNumber(1, MAX_REGISTRY_KEPT_VERSIONS) }),
]);
export type RegistryKeep = z.output<typeof registryKeep>;

/** Rules are read from the first to the last, and the first that covers a version decides alone. */
export const registryCleanupRule = z.object({
  images: registryImagePattern,
  tags: registryTagPattern,
  keep: registryKeep,
});
export type RegistryCleanupRule = z.output<typeof registryCleanupRule>;

/** Whether a rule is about this version of this image. */
export const registryCleanupRuleCovers = (
  rule: Pick<RegistryCleanupRule, "images" | "tags">,
  image: string,
  tag: string,
): boolean => registryPatternCovers(rule.images, image) && registryPatternCovers(rule.tags, tag);

export const DEFAULT_REGISTRY_DOWNLOADED_DAYS = 90;

/** PUT .../registry/cleanup. A version that no rule covers stays for good. */
export const registryCleanupSettings = z.object({
  rules: z.array(registryCleanupRule).max(MAX_REGISTRY_RULES, `At most ${MAX_REGISTRY_RULES} rules`),
  /** The tags of what goes to production. The last of them never leaves an image, whatever the rules say. */
  production: z
    .array(registryTagPattern)
    .max(MAX_REGISTRY_PRODUCTION_TAGS, `At most ${MAX_REGISTRY_PRODUCTION_TAGS} tags`)
    .transform((tags) => [...new Set(tags)])
    .default([]),
  /** An older production version stays as well while it was downloaded within that many days. */
  downloadedDays: wholeNumber(0, MAX_REGISTRY_KEPT_DAYS).default(DEFAULT_REGISTRY_DOWNLOADED_DAYS),
  /**
   * What lost its last tag is deleted once it has had none for that many days. Null for never: a server can
   * still ask for it by its digest.
   */
  untaggedDays: wholeNumber(0, MAX_REGISTRY_KEPT_DAYS).nullable().default(null),
});
export type RegistryCleanupRequest = z.input<typeof registryCleanupSettings>;
export type RegistryCleanupSettings = z.output<typeof registryCleanupSettings>;

const amount = z.number().int().min(0);

/**
 * `off`: it has nothing to go by. `waiting`: nobody accepted yet what its rules take away. `on`: it goes by them every
 * night. `stopped`: one night had far more to take away than the others, and somebody has to look at it.
 */
export const registryCleanupState = z.enum(["off", "waiting", "on", "stopped"]);
export type RegistryCleanupState = z.infer<typeof registryCleanupState>;

/**
 * `cleaned`: versions were taken away. `nothing`: there was none to take away. `skipped`: it could not be told
 * what is there or what is used, so nothing was. `failed`: it ended before all of them were. `stopped`: there
 * were far more than on other nights, so nothing was.
 */
export const registryCleanupOutcome = z.enum(["cleaned", "nothing", "skipped", "failed", "stopped"]);
export type RegistryCleanupOutcome = z.infer<typeof registryCleanupOutcome>;

/** Servers of the panel that did not say what they run. Named to whoever may know them. */
export const silentServers = z.object({ count: amount, names: z.array(z.string()) });
export type SilentServers = z.infer<typeof silentServers>;

/** What came of the last time its rules were gone by. */
export const registryCleanupRun = z.object({
  at: z.iso.datetime(),
  outcome: registryCleanupOutcome,
  /** The versions taken away, or for one that stopped, those it was about to. */
  versions: amount,
  /** The same for what had no tag. */
  untagged: amount,
  /** The room all of it gives back, at most. */
  freedBytes: amount,
  /** Why it was skipped. No server at all when it is the registry itself that did not answer. */
  silent: silentServers,
});
export type RegistryCleanupRun = z.infer<typeof registryCleanupRun>;

/** GET .../registry/cleanup */
export const registryCleanup = z.object({
  rules: z.array(registryCleanupRule),
  production: z.array(z.string()),
  downloadedDays: amount,
  untaggedDays: amount.nullable(),
  state: registryCleanupState,
  /** Since when somebody agreed to what its rules take away. Null for nobody yet, or not since they changed. */
  accepted: z.object({ at: z.iso.datetime(), by: z.string().nullable() }).nullable(),
  /** When it next goes by its rules. Null unless it is `on`. */
  nextAt: z.iso.datetime().nullable(),
  last: registryCleanupRun.nullable(),
  /** How many days in a row it could not go by them. */
  skippedDays: amount,
});
export type RegistryCleanup = z.infer<typeof registryCleanup>;

/** Why a version stays although the rule that covers it is past. */
export const registryKeptFor = z.enum([
  /** A service of one of this panel's servers runs it, is set to, or kept it to go back to. */
  "used",
  /** It is the last production version of its image. */
  "production",
  /** It is one of production, and was downloaded lately or there is no telling when. */
  "downloaded",
  /** Nobody knows when it was sent. */
  "undated",
]);
export type RegistryKeptFor = z.infer<typeof registryKeptFor>;

const listedVersion = z.object({
  image: z.string(),
  tag: z.string(),
  bytes: amount,
  pushedAt: z.iso.datetime().nullable(),
  /** Null for one that nobody downloaded, or when there is no telling. */
  downloadedAt: z.iso.datetime().nullable(),
  /** The rule that decides, by its place in the list. */
  rule: amount,
});

export const registryLeavingVersion = listedVersion;
export type RegistryLeavingVersion = z.infer<typeof registryLeavingVersion>;
export const registryKeptVersion = listedVersion.extend({ keptFor: registryKeptFor });
export type RegistryKeptVersion = z.infer<typeof registryKeptVersion>;

/** An image that no tag names, or a list of images. */
export const registryUntaggedImage = z.object({
  image: z.string(),
  digest: z.string(),
  bytes: amount,
  /** When it was first seen without a tag. */
  since: z.iso.datetime(),
  sentAt: z.iso.datetime(),
});
export type RegistryUntaggedImage = z.infer<typeof registryUntaggedImage>;

/** The versions of each kind an answer lists at most. The counts are those of all of them. */
export const MAX_REGISTRY_LISTED_VERSIONS = 1000;

/** What a set of rules would take away at this moment. */
export const registryCleanupList = z.object({
  status: z.literal("ready"),
  /** Names this very list, for somebody to agree to it. Null while a server has not said what it runs. */
  id: z.string().nullable(),
  /** The versions the registry has. */
  versions: amount,
  /** It has more images than are looked at: this is about the last ones that were sent. */
  partial: z.boolean(),
  leaving: z.array(registryLeavingVersion),
  leavingTotal: amount,
  /** Those that stay for another reason than their rule. */
  kept: z.array(registryKeptVersion),
  keptTotal: amount,
  /** For each rule, how many versions it covers and how many of them leave. */
  rules: z.array(z.object({ versions: amount, leaving: amount })),
  /** What no tag names any more, such as what one named before it was sent again. */
  untagged: z.object({
    leaving: z.array(registryUntaggedImage),
    leavingTotal: amount,
    /** Those that stay, for now or for good, or because a service can ask for them by their digest. */
    staying: amount,
    /** What all of them take that nothing with a tag is made of. */
    bytes: amount,
  }),
  /** What the registry's images take, with a tag or without, what they share counted once. */
  usedBytes: amount,
  /** The sizes of those that leave, added up as if they shared nothing. */
  leavingBytes: amount,
  /** What nothing else uses of them: the room they give back, at most. */
  freedBytes: amount,
  silent: silentServers,
});
export type RegistryCleanupList = z.infer<typeof registryCleanupList>;

/**
 * While the registry says what each of its images is made of: the same question gets its answer once that is
 * done.
 */
const registryBeingRead = z.object({
  status: z.literal("reading"),
  /** Counted in images. The total is null until it is known. */
  read: amount,
  total: amount.nullable(),
});

/** POST .../registry/cleanup/preview: rules that may not have been saved, and what they would take away. */
export const registryCleanupPreview = z.discriminatedUnion("status", [
  registryBeingRead,
  registryCleanupList,
]);
export type RegistryCleanupPreview = z.infer<typeof registryCleanupPreview>;

/** POST .../registry/cleanup/acceptance: the list that was shown, and nothing that came since. */
export const acceptRegistryCleanupRequest = z.object({ list: z.string().min(1).max(64) });
export type AcceptRegistryCleanupRequest = z.infer<typeof acceptRegistryCleanupRequest>;

/** Tags that start the same way, as `review-12` and `review-13` do. */
export const registryTagFamily = z.object({
  /** `review-*`, a whole tag such as `latest`, or `*` for those that start in no common way. */
  pattern: z.string(),
  versions: amount,
  images: amount,
  /** Their sizes added up. */
  bytes: amount,
  lastPushedAt: z.iso.datetime().nullable(),
});
export type RegistryTagFamily = z.infer<typeof registryTagFamily>;

/** GET .../registry/cleanup/tags: how the tags there are start, for whoever writes a rule. */
export const registryTagFamilies = z.discriminatedUnion("status", [
  registryBeingRead,
  z.object({
    status: z.literal("ready"),
    families: z.array(registryTagFamily),
    versions: amount,
    images: amount,
  }),
]);
export type RegistryTagFamilies = z.infer<typeof registryTagFamilies>;
