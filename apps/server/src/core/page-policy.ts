import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "./context";

/** Names the policy one answer of the panel needs when a browser opens it as a page. Never sent. */
export const PAGE_POLICY_HEADER = "x-opsifier-page-policy";

/**
 * Carries an answer's own policy past the panel's, which every answer gets on its way out: set around
 * the panel's headers, it replaces their policy with the one the answer named, if it named one.
 */
export function ownPagePolicy(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    const policy = c.res.headers.get(PAGE_POLICY_HEADER);
    if (policy !== null) {
      c.res.headers.delete(PAGE_POLICY_HEADER);
      c.res.headers.set("Content-Security-Policy", policy);
    }
  };
}
