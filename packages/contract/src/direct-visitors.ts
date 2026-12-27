import { z } from "zod";
import { dnsLock, dnsRecordName } from "./dns";

export const directActionTypes = {
  /** Sends names straight to the server their sites are on. */
  send: "direct-visitors.send",
  /** Has their visitors come through the panel's server again. */
  bring: "direct-visitors.bring",
  /** The decision itself, for a whole server. */
  setting: "direct-visitors.setting",
} as const;

/**
 * The way a site's visitors take. `direct`: its name leads straight to the server it is on. `panel`: it
 * leads to the panel's server, which passes them on. `changing`: for now some come one way and some the
 * other. `elsewhere`: neither, as behind a CDN. `unknown`: nobody could say where it leads.
 */
export const visitorsPath = z.enum(["direct", "changing", "panel", "elsewhere", "unknown"]);
export type VisitorsPath = z.infer<typeof visitorsPath>;

/** Why this panel leaves a name where it leads. Each {@link DnsLock} is one too. */
export const directObstacle = z.enum([
  ...dnsLock.options,
  /** No connected DNS account holds its zone. */
  "no_account",
  /** A wildcard: its certificate can't be asked for by the server itself. */
  "wildcard",
  /** Another server answers on that name as well, or on one that follows it. */
  "shared",
  /** Its project is on its way from one server to another. */
  "moving",
  /** It is one of the panel's own. */
  "panel_name",
  /** Given a record of its own, it would take from another one what a wildcard answers for that one. */
  "hides_another",
]);
export type DirectObstacle = z.infer<typeof directObstacle>;

/** Why no name can be sent to a server for now, by what somebody can do about it. */
export const directServerProblem = z.enum([
  /** The panel does not reach it. */
  "away",
  /** It runs another version than the panel. */
  "outdated",
  /** Nobody knows its public address, or it is the panel's own. */
  "no_address",
  /** Its proxy does not answer there on port 443. */
  "https_closed",
  /** Nor on port 80, which it takes to renew its certificates. */
  "http_closed",
]);
export type DirectServerProblem = z.infer<typeof directServerProblem>;

export const directSite = z.object({
  /** `shop.example.com`, or `*.shop.example.com`. */
  name: z.string(),
  services: z.array(z.object({ project: z.string(), service: z.string() })),
  path: visitorsPath,
  /** What was chosen for this name alone. Null: it goes the way of its server. */
  choice: z.enum(["direct", "panel"]).nullable(),
  /** Null for one this panel can send either way. */
  obstacle: directObstacle.nullable(),
  /** Why it did not go the last time. It is tried again by itself. */
  problem: z.string().nullable(),
});
export type DirectSite = z.infer<typeof directSite>;

export const directServer = z.object({
  /** The name of the node. */
  node: z.string(),
  /** Every name of its sites leads straight to it, as far as this panel can have it so. */
  on: z.boolean(),
  /** Where its visitors would go. */
  address: z.string().nullable(),
  problem: directServerProblem.nullable(),
  /**
   * The password asked of its visitors once they come straight to it. `same`: the one they are asked now.
   * `own`: this server's, as now. `lost`: none any more, though the panel's server asks for one. `none`:
   * there never was any. Null while the server can't be asked.
   */
  password: z.enum(["same", "own", "lost", "none"]).nullable(),
  sites: z.array(directSite),
  /** The Action at work on its names. */
  actionId: z.string().nullable(),
});
export type DirectServer = z.infer<typeof directServer>;

/** GET /api/v1/direct-visitors */
export const directVisitorsState = z.object({ servers: z.array(directServer) });
export type DirectVisitorsState = z.infer<typeof directVisitorsState>;

/** PUT /api/v1/direct-visitors/{node}: for all of its sites, and forgets what was chosen for one alone. */
export const setDirectVisitorsRequest = z.strictObject({
  on: z.boolean(),
  /** The sites open without the password they ask for now: the server's own purpose asks for none. */
  withoutPassword: z.boolean().default(false),
});
export type SetDirectVisitorsRequest = z.input<typeof setDirectVisitorsRequest>;

/** PUT /api/v1/direct-visitors/{node}/names/{name}: for one name, whatever its server does. */
export const setDirectNameRequest = z.strictObject({
  direct: z.boolean(),
  withoutPassword: z.boolean().default(false),
});
export type SetDirectNameRequest = z.input<typeof setDirectNameRequest>;

const node = z.string().min(1).max(32);
export const directServerPath = z.object({ node });
export const directNamePath = z.object({ node, name: dnsRecordName });
