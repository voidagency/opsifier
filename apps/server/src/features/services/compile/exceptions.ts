import {
  isAllowlistIp,
  isAllowlistPath,
  isExemptMethod,
  type StoredBasicAuthException,
} from "@opsifier/contract";
import {
  exceptionRouterName,
  NO_METHOD_OVERRIDE_MIDDLEWARE,
  REDIRECT_HTTPS_MIDDLEWARE,
} from "../../../core/proxy";
import type { ProxyRouter } from "./domains";

/** Exactly one path, or everything under a path that ends in `/*`. */
function pathCondition(value: string): string | null {
  if (!isAllowlistPath(value)) {
    return null;
  }
  return value.endsWith("/*") ? `PathPrefix(\`${value.slice(0, -1)}\`)` : `Path(\`${value}\`)`;
}

/**
 * The Traefik condition for the requests a service's exception, or an exemption from the server's
 * gate, lets through: one path, one address or range, or one method on one path. A method alone
 * lets nothing through, since most sites answer a POST or an OPTIONS to a page with that page. Null
 * for anything that can't be read: it then lets nothing through.
 */
export function requestCondition(
  kind: "path" | "ip" | "method",
  value: string,
  path?: string,
): string | null {
  if (kind === "ip") {
    return isAllowlistIp(value) ? `ClientIP(\`${value}\`)` : null;
  }
  if (kind === "path") {
    return pathCondition(value);
  }
  const onPath = path === undefined ? null : pathCondition(path);
  return isExemptMethod(value) && onPath !== null ? `(Method(\`${value}\`) && ${onPath})` : null;
}

/** Whether a condition lets a method through, which then needs the method override headers taken off. */
export const isMethodCondition = (condition: string): boolean => condition.startsWith("(Method(");

/**
 * One condition per exception that names requests rather than a whole domain, each once. A value
 * that can't be read gives none, so a damaged entry asks for the password rather than opening more.
 */
export function exceptionConditions(exceptions: readonly StoredBasicAuthException[]): string[] {
  const conditions = exceptions.flatMap((exception) => {
    if (exception.kind === "domain") {
      return [];
    }
    const condition = requestCondition(exception.kind, exception.value, exception.path);
    return condition === null ? [] : [condition];
  });
  return [...new Set(conditions)];
}

/** The ids of the domains whose routes never ask for the service's basic auth. */
export const exemptDomainIds = (exceptions: readonly StoredBasicAuthException[]): Set<string> =>
  new Set(exceptions.filter((exception) => exception.kind === "domain").map((exception) => exception.value));

/**
 * The twin of one route, for the requests its service's exceptions let through without its basic
 * auth: the route's rule and any one of the conditions, its middlewares but that one, and just above
 * the route, so that a twin never takes a request another route would have answered. One twin per
 * route, however many exceptions there are. A route that sends to HTTPS does so before any password
 * is asked, so it needs none.
 */
export function exceptionRouters(
  name: string,
  router: ProxyRouter,
  withoutAuth: readonly string[],
  conditions: readonly string[],
): Record<string, ProxyRouter> {
  if (conditions.length === 0 || router.middlewares?.[0] === REDIRECT_HTTPS_MIDDLEWARE) {
    return {};
  }
  const { middlewares: _ignored, ...route } = router;
  const middlewares = [
    ...(conditions.some(isMethodCondition) ? [NO_METHOD_OVERRIDE_MIDDLEWARE] : []),
    ...withoutAuth,
  ];
  return {
    [exceptionRouterName(name)]: {
      ...route,
      rule: `(${router.rule}) && (${conditions.join(" || ")})`,
      priority: (router.priority ?? router.rule.length) + 1,
      ...(middlewares.length > 0 ? { middlewares } : {}),
    },
  };
}
