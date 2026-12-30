import {
  isAllowlistIp,
  isAllowlistPath,
  isExemptMethod,
  type StoredBasicAuthException,
} from "@opsifier/contract";
import { exceptionRouterName, NO_METHOD_OVERRIDE_MIDDLEWARE, sendsElsewhere } from "../../../core/proxy";
import type { ProxyRouter } from "./domains";

/**
 * What an address holds when the site behind may read it as one outside the folder it seems to be in.
 * Traefik settles a plain `..` itself, but compares an encoded slash, percent sign or semicolon as it
 * came, and passes the address on as it came: many servers then read `/files/..%2fadmin` as `/admin`.
 * So here is every form servers are known to undo: a segment that starts with two dots; a dot, a slash,
 * a backslash or a percent sign that is encoded, the last to be undone twice; a backslash; a semicolon,
 * since some take what follows it off a segment before they read its dots; and a control character,
 * where some end the address. Encoded or not: how much of it Traefik decodes first is up to its version.
 */
const WAY_OUT = String.raw`(?i)/\.\.|;|\\|[[:cntrl:]]|%(?:[01]|2[5ef]|3b|5c|7f)`;

/** Exactly one path, or everything under a path that ends in `/*`, for an address that stays there. */
function pathCondition(value: string): string | null {
  if (!isAllowlistPath(value)) {
    return null;
  }
  return value.endsWith("/*")
    ? `(PathPrefix(\`${value.slice(0, -1)}\`) && !PathRegexp(\`${WAY_OUT}\`))`
    : `Path(\`${value}\`)`;
}

/** The path a condition is for, when it is one {@link pathCondition} writes, to the letter. */
function readPath(condition: string): string | null {
  const [, exact, folder] = /^(?:Path\(`([^`]*)`\)|\(PathPrefix\(`([^`]*)`\) && .*\))$/.exec(condition) ?? [];
  const value = exact ?? `${folder ?? ""}*`;
  return pathCondition(value) === condition ? value : null;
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

/**
 * Whether a condition is one {@link requestCondition} writes: read, then written again the same. One an
 * earlier version left in a file, which let more through, is not.
 */
export function isRequestCondition(condition: string): boolean {
  const ip = /^ClientIP\(`([^`]*)`\)$/.exec(condition)?.[1];
  if (ip !== undefined) {
    return requestCondition("ip", ip) === condition;
  }
  const [, method, onPath] = /^\(Method\(`([A-Z]+)`\) && (.*)\)$/.exec(condition) ?? [];
  const path = readPath(onPath ?? condition);
  return path !== null && (method === undefined || requestCondition("method", method, path) === condition);
}

/** Whether a condition lets a method through, which then needs the method override headers taken off. */
export const isMethodCondition = (condition: string): boolean => condition.startsWith("(Method(");

/**
 * One condition per exception that names requests rather than a whole domain, each once. A value
 * that can't be read gives none, so a damaged entry asks for the password rather than opening more.
 */
export function exceptionConditions(
  exceptions: ReadonlyArray<Pick<StoredBasicAuthException, "kind" | "value" | "path">>,
): string[] {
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
 * route, however many exceptions there are. A route that sends to HTTPS or on to another name does so
 * before any password is asked, so it needs none.
 */
export function exceptionRouters(
  name: string,
  router: ProxyRouter,
  withoutAuth: readonly string[],
  conditions: readonly string[],
): Record<string, ProxyRouter> {
  if (conditions.length === 0 || sendsElsewhere(router.middlewares)) {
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
