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
 * So here is every form servers are known to undo: a segment that starts with two dots; a dot, a slash or
 * a backslash that is encoded; a backslash; a semicolon, since some take what follows it off a segment
 * before they read its dots; a control character, where some end the address; and an encoded percent sign
 * that makes one of these once undone. Encoded or not: how much of it Traefik decodes first is up to its
 * version.
 */
const WAY_OUT = String.raw`(?i)/\.\.|;|\\|[[:cntrl:]]|%(?:[01]|2[ef]|3b|5c|7f|25${undoneAgain()})`;

/**
 * What may not follow an encoded percent sign, for a server that undoes an address twice: the rest of a
 * character of the list above, or of another percent sign, each of its two digits encoded in turn or not;
 * the same with a percent sign in the place of a digit, which takes a third time; and the four digits
 * some scripts write a character with. Anything else is a percent sign in a file's name: `20% off.png`, or
 * `a%20b.png` as it was saved, whose address says `a%2520b.png`.
 */
function undoneAgain(): string {
  const either = (digit: string, encoded: string) => `(?:${digit}|%${encoded})`;
  const anyDigit = either("[0-9a-f]", "3[0-9]|%[46][1-6]");
  return `(?:${[
    either("[01]", "3[01]"),
    either("2", "32") + either("[5ef]", "35|%[46][56]"),
    either("3", "33") + either("b", "[46]2"),
    either("5", "35") + either("c", "[46]3"),
    either("7", "37") + either("f", "[46]6"),
    `${anyDigit}?%25`,
    "u[0-9a-f]{4}",
  ].join("|")})`;
}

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

const ADDRESS = String.raw`ClientIP\(\`[^\`]*\`\)`;
const ONE_MORE_ADDRESS = new RegExp(String.raw` \|\| ${ADDRESS}`, "g");
const FIRST_ADDRESS = new RegExp(String.raw`\(${ADDRESS} \|\| `);

/**
 * The rule of an {@link exceptionRouters} route, for visitors another server passes on. They all reach this
 * proxy from the server's own loopback, so an address says nothing of them, and one that holds the loopback
 * would let every one of them in. Null when the exceptions name nothing but addresses.
 */
export function ruleWithoutAddresses(rule: string): string | null {
  const kept = rule.replace(ONE_MORE_ADDRESS, "").replace(FIRST_ADDRESS, "(");
  return kept.includes("ClientIP(") ? null : kept;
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
