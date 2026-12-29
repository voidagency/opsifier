import { z } from "zod";
import { wholeNumber } from "./common";

/** Why attacks can't be watched for on a server, by what somebody can do about it. */
export const attackWatchProblemCode = z.enum([
  /** Neither Docker's registry nor CrowdSec's own site could be reached for what it needs. */
  "no_download",
  /** The proxy's log can't be read, so there is nothing to look at. */
  "no_visits",
  /** Any other reason, in the program's own words. */
  "failed",
]);
export type AttackWatchProblemCode = z.infer<typeof attackWatchProblemCode>;

export const attackWatchProblem = z.object({
  code: attackWatchProblemCode,
  detail: z.string().nullable(),
});
export type AttackWatchProblem = z.infer<typeof attackWatchProblem>;

/**
 * `starting`: it is being put in place, or has just started. `watching`: visits are looked at as they come.
 * `stopping`: it is being taken away.
 */
export const attackWatchState = z.enum(["off", "starting", "watching", "failed", "stopping"]);
export type AttackWatchState = z.infer<typeof attackWatchState>;

/** What an attack was after, in words anybody can follow. The rule's own name goes with it. */
export const attackKind = z.enum([
  /** Asked for many pages that don't exist, one after the other. */
  "probing",
  /** Looked for files that hold passwords or a site's settings. */
  "secrets",
  /** Looked for the sign-in page of an administration tool. */
  "admin",
  /** Tried to slip a command, a query or a path of its own into the site. */
  "injection",
  /** Tried a hole that is known in some product. */
  "known_hole",
  /** Tried many passwords. */
  "passwords",
  /** Took many pages at a pace no person has. */
  "crawling",
  "other",
]);
export type AttackKind = z.infer<typeof attackKind>;

/**
 * Why blocking an address could keep out somebody who is welcome. `signed_in`: an account of this panel is
 * signed in from it. `exempt`: an administrator lets it through without the shared password. `private`: it is
 * not an address of the internet, so everybody behind it would be kept out at once.
 */
export const knownAddress = z.enum(["signed_in", "exempt", "private"]);
export type KnownAddress = z.infer<typeof knownAddress>;

export const attacker = z.object({
  address: z.string(),
  /** Two letters, as in `MA`. Null when it isn't known. */
  country: z.string().nullable(),
  /** Whose network it is on, such as a hosting company. */
  network: z.string().nullable(),
  known: knownAddress.nullable(),
  attacks: z.number().int().positive(),
  kinds: z.array(attackKind),
  /** The rules it set off, by CrowdSec's names. */
  rules: z.array(z.string()),
  /** What it went after: `project/service`, or `panel` for the panel itself. Empty when no site has the name it asked for. */
  targets: z.array(z.string()),
  /** Some of what it asked for, without what followed the `?`, which can hold anything. */
  paths: z.array(z.string()),
  firstAt: z.iso.datetime(),
  lastAt: z.iso.datetime(),
});
export type Attacker = z.infer<typeof attacker>;

/** How many addresses an answer holds. The rest is counted. */
export const MAX_ATTACKERS = 100;
/** How long what was seen is kept. */
export const ATTACK_HISTORY_DAYS = 30;

export const attackWatchQuery = z.object({
  /** How many days back. */
  days: wholeNumber(1, ATTACK_HISTORY_DAYS).default(7),
});
export type AttackWatchQuery = z.infer<typeof attackWatchQuery>;

/** GET /api/v1/attack-watch */
export const attackWatch = z.object({
  state: attackWatchState,
  problem: attackWatchProblem.nullable(),
  /** CrowdSec's version, which the panel's own comes with. */
  engineVersion: z.string(),
  /** Null while it is off. */
  since: z.iso.datetime().nullable(),
  /** The last visit it was handed, whoever it was from. Null until there is one. */
  lastVisitAt: z.iso.datetime().nullable(),
  /**
   * Whether an address below may be one that a visitor made up. It may for as long as the proxy writes its
   * log as text, as it did before 0.45.2: from then on it writes JSON, once it has been restarted. A node of
   * an earlier version doesn't say, and nothing can be done about it before its update.
   */
  addressesCanBeForged: z.boolean().default(false),
  /** The days the figures below are about. */
  days: z.number().int().positive(),
  attacks: z.number().int().nonnegative(),
  addresses: z.number().int().nonnegative(),
  /** How many of those addresses are known, each of which would have been a mistake to block. */
  knownAddresses: z.number().int().nonnegative(),
  /** Attacks in each slice of the period, oldest first: hours for one day, days otherwise. */
  timeline: z.array(z.object({ at: z.iso.datetime(), attacks: z.number().int().nonnegative() })),
  /** Known ones first, then those that did the most. At most {@link MAX_ATTACKERS}. */
  attackers: z.array(attacker),
});
export type AttackWatch = z.infer<typeof attackWatch>;

/** PUT /api/v1/attack-watch */
export const attackWatchRequest = z.strictObject({
  enabled: z.boolean(),
});
export type AttackWatchRequest = z.infer<typeof attackWatchRequest>;
