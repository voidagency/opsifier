import {
  vulnerabilityCounts,
  vulnerabilitySeverity,
  watchSource,
  watchTargetStatuses,
} from "@opsifier/contract";
import { z } from "zod";
import { actionSource } from "../../core/actions/source";
import { LINK_PREFIX } from "../../core/link/protocol";

/**
 * What a panel and its nodes say to each other for the watch. Each server keeps what was found in its own
 * services, as it does of everything else about them. The panel has them looked at one after the other, and
 * hears what changed there, to tell people with what changed here.
 */
export const WATCH_PREFIX = `${LINK_PREFIX}/security-watch`;
/** Looks at one service. */
export const LOOK_PATH = `${WATCH_PREFIX}/look`;
/** Says whether it has room for a scan now. */
export const ROOM_PATH = `${WATCH_PREFIX}/room`;
/** Tells what there is to tell people, once. */
export const NEWS_PATH = `${WATCH_PREFIX}/news`;
/** Says what somebody made an exception for. */
export const EXCEPTED_PATH = `${WATCH_PREFIX}/excepted`;

/** What a node says is kept, shown and sent on, so all of it has a size. What is too long is cut. */
const text = (max: number) => z.string().transform((value) => value.slice(0, max));
const atMost = <T extends z.ZodType>(item: T, max: number) =>
  z.array(item).transform((items) => items.slice(0, max));
/** More than any image was seen to have. */
const MAX_FINDINGS = 10_000;
/** The rest of a longer list is told the next time. */
const MAX_NEWS = 1000;

export const lookOrder = z.object({
  project: z.string().min(1),
  service: z.string().min(1),
  /** Who is behind the survey, for the Action it starts there. */
  by: actionSource,
});
export type LookOrder = z.infer<typeof lookOrder>;

const amount = z.number().int().nonnegative();

/** What came of looking at one service. */
export const lookedAt = z.object({
  source: watchSource,
  status: z.enum(watchTargetStatuses),
  reason: text(2000).nullable(),
  actionId: text(64).nullable(),
  /** Null unless it is done. */
  result: z.object({ id: text(64), counts: vulnerabilityCounts, new: amount, fixed: amount }).nullable(),
});
export type LookedAt = z.infer<typeof lookedAt>;

export const roomSaid = z.object({
  /** Why heavy work should wait there. Null when it need not. */
  refusal: text(500).nullable(),
});

/** One thing to tell, as a node wrote it down. */
export const nodeNews = z.object({
  id: amount,
  at: amount,
  kind: z.enum(["new", "fixed", "counts_again", "scan_failed", "check_failed"]),
  project: z.string(),
  service: z.string(),
  findings: atMost(
    z.object({
      key: text(5000),
      advisory: text(200),
      packageName: text(500),
      installedVersion: text(200),
      fixedVersion: text(500).nullable(),
      severity: vulnerabilitySeverity,
      excepted: z.literal(true).optional(),
    }),
    MAX_FINDINGS,
  ),
  reason: text(2000).nullable(),
});
export type NodeNews = z.infer<typeof nodeNews>;

/** The last thing a panel heard of a node, which need not say it again. */
export const lastHeard = z.object({ id: amount, at: amount });
export type LastHeard = z.infer<typeof lastHeard>;

export const newsAsked = z.object({
  heard: lastHeard.nullable(),
  /** For how long the panel wants what was found kept, there as here. */
  retentionDays: z.number().int().min(1),
  /** How long the watch has looked at this server for: a duration, since two servers never agree on the time. */
  watchedForMs: z.number().int().nonnegative(),
});
export type NewsAsked = z.infer<typeof newsAsked>;

export const newsTold = z.object({ news: atMost(nodeNews, MAX_NEWS) });

/** What the exceptions in force on a node cover, for a panel about to tell people of it. */
export const exceptedSaid = z.object({
  items: atMost(z.object({ project: z.string(), service: z.string(), key: text(5000) }), MAX_FINDINGS),
});
