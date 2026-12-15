import {
  MAX_EXPIRY_DAYS,
  MIN_EXPIRY_MINUTES,
  type ProjectExpiry,
  type SetProjectExpiryRequest,
} from "@opsifier/contract";
import { badRequest } from "../../core/errors";
import type { ProjectRow } from "../projects/repo";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** What a project's page shows of its date. Null on a project that stays. */
export function expiryOf(project: ProjectRow, now: number): ProjectExpiry | null {
  if (project.expiresAt === null) {
    return null;
  }
  return {
    expiresAt: project.expiresAt.toISOString(),
    deleteVolumes: project.expiryDeletesVolumes,
    warnedAt: project.expiryWarnedAt?.toISOString() ?? null,
    removing: project.expiresAt.getTime() <= now,
    blocked: project.expiryBlocked,
  };
}

/** A date has to be ahead, but not so far that the project is not ephemeral any more. */
export function parseExpiry(
  request: SetProjectExpiryRequest,
  now: number,
): { expiresAt: Date; deleteVolumes: boolean } {
  const at = Date.parse(request.expiresAt);
  if (Number.isNaN(at)) {
    throw badRequest("validation_failed", "Some fields need attention.", { expiresAt: "Not a date" });
  }
  if (at < now + MIN_EXPIRY_MINUTES * MINUTE_MS) {
    throw badRequest("validation_failed", "Some fields need attention.", {
      expiresAt: `At least ${MIN_EXPIRY_MINUTES} minutes from now`,
    });
  }
  if (at > now + MAX_EXPIRY_DAYS * DAY_MS) {
    throw badRequest("validation_failed", "Some fields need attention.", {
      expiresAt: `At most ${MAX_EXPIRY_DAYS} days from now`,
    });
  }
  return { expiresAt: new Date(at), deleteVolumes: request.deleteVolumes };
}
