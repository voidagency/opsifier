import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../../core/context";
import { forbidden } from "../../core/errors";

/** What the API answers to any other change on a demonstration. */
export const DEMO_READ_ONLY = "demo_read_only";

/**
 * Every change a demonstration accepts: signing in and out, from a browser or the app, and the
 * operations on services, which the simulated driver plays without running anything. Anything else
 * is refused, routes added later included, so the panel stays the same for every visitor until it
 * starts again.
 */
const ACCEPTED: readonly RegExp[] = [
  /^\/api\/v1\/auth\/(login|logout)$/,
  /^\/api\/v1\/auth\/cli\/(start|token)$/,
  /^\/api\/v1\/auth\/cli\/requests\/[^/]+\/(approve|deny)$/,
  /^\/api\/v1\/projects\/[^/]+\/services\/[^/]+\/(deploy|restart|stop|start)$/,
  /^\/api\/v1\/projects\/[^/]+\/services\/[^/]+\/vulnerabilities$/,
  /^\/api\/v1\/actions\/[^/]+\/cancel$/,
];

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

export function isDemoChangeAccepted(method: string, path: string): boolean {
  if (READS.has(method)) {
    return true;
  }
  return method === "POST" && ACCEPTED.some((pattern) => pattern.test(path));
}

/** Refuses, for everyone, the changes a demonstration does not accept. */
export function refuseDemoChanges(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!isDemoChangeAccepted(c.req.method, c.req.path)) {
      throw forbidden(
        DEMO_READ_ONLY,
        "This is a demonstration: you can deploy, restart, stop and start services, and nothing else can be changed.",
      );
    }
    return next();
  };
}
