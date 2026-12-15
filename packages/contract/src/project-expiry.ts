import { z } from "zod";

/** The furthest ahead a project can be set to expire. Past that, it is not ephemeral. */
export const MAX_EXPIRY_DAYS = 365;
/** The soonest a new date can be, so that nobody sets one that has already gone by the time it lands. */
export const MIN_EXPIRY_MINUTES = 15;
/** How long before its date a project's notification channels hear about it. */
export const EXPIRY_WARNING_HOURS = 24;

/** When a project goes, and what goes with it. Null on a project that stays. */
export const projectExpiry = z.object({
  expiresAt: z.iso.datetime(),
  /** Whether the volumes its services kept go too. Otherwise they stay, as after any deletion. */
  deleteVolumes: z.boolean(),
  /** When the notification channels were told the date is near. Null until then. */
  warnedAt: z.iso.datetime().nullable(),
  /** The date has passed: the panel is removing the project, one service at a time. */
  removing: z.boolean(),
  /** What last held the removal up. It is tried again every minute. */
  blocked: z.string().nullable(),
});
export type ProjectExpiry = z.infer<typeof projectExpiry>;

/** PUT /api/v1/projects/{project}/expiry, and the optional `expiry` of a new project. */
export const setProjectExpiryRequest = z.object({
  expiresAt: z.iso.datetime({ offset: true }),
  deleteVolumes: z.boolean().default(false),
});
export type SetProjectExpiryRequest = z.infer<typeof setProjectExpiryRequest>;

const percent = z.number().int("A whole number").min(10, "At least 10").max(100, "At most 100");

/**
 * What the server may be using at most before ephemeral projects are held back: creating one, and
 * deploying a service in one. Permanent projects are never held back.
 */
export const capacityGateSettings = z.object({
  enabled: z.boolean(),
  memoryPercent: percent,
  cpuPercent: percent,
  diskPercent: percent,
});
export type CapacityGateSettings = z.infer<typeof capacityGateSettings>;

export const defaultCapacityGate: CapacityGateSettings = {
  enabled: true,
  memoryPercent: 80,
  cpuPercent: 80,
  diskPercent: 80,
};

/** GET /api/v1/server/capacity-gate */
export const capacityGateState = z.object({
  settings: capacityGateSettings,
  /** The latest figures the gate judges by. Null when they could not be read, which holds nothing back. */
  readings: z.object({
    readAt: z.iso.datetime().nullable(),
    memoryPercent: z.number().nullable(),
    cpuPercent: z.number().nullable(),
    diskPercent: z.number().nullable(),
  }),
  /** Why an ephemeral project would be held back right now. Null when it would not. */
  refusal: z.string().nullable(),
});
export type CapacityGateState = z.infer<typeof capacityGateState>;
