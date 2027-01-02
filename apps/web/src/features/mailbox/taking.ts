import type { ServiceDetail } from "@opsifier/contract";

/**
 * Whether nothing takes the mail of the project for now, whatever the reason: stopped, never deployed, or failing.
 * Not said while something is being done about it, nor of a server that can't be reached.
 */
export const isOut = (detail: ServiceDetail | undefined): boolean =>
  detail !== undefined &&
  detail.replicas.running === 0 &&
  detail.activeAction === null &&
  detail.status !== "unknown" &&
  detail.staleSince == null;
