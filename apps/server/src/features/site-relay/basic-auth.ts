import type { AppDeps } from "../../core/context";
import type { RouteBasicAuth, ServiceRoute } from "../../core/db/schema";
import { isDatabaseRecord } from "../databases/service";
import { COMPANION_TOKEN_CONTEXT } from "../databases/spec";
import { listServiceDomains } from "../service-tabs/domains/repo";
import { companionUser } from "../services/compile/database/companions";
import { exemptDomainIds } from "../services/compile/exceptions";
import type { ServiceRecord } from "../services/repo";
import { routeKey } from "./repo";

/**
 * A browser sends one password, so two servers in a row can't each ask for their own. A node tells its panel
 * whom its sites let in, and the panel's proxy, for the visitors it passes on, lets those through to them.
 */

/** What a service asks for on each of its addresses, by `routeKey`. One that is not there asks for nothing. */
function asked(deps: Pick<AppDeps, "db" | "secrets">, record: ServiceRecord): Map<string, RouteBasicAuth> {
  if (isDatabaseRecord(record)) {
    return new Map(
      Object.values(record.spec.database.companions).map(({ host, username, sealedToken }) => [
        routeKey({ host, path: "/", wildcard: false }),
        { users: [companionUser(username, deps.secrets.unseal(sealedToken, COMPANION_TOKEN_CONTEXT))] },
      ]),
    );
  }
  const { basicAuth, basicAuthExceptions } = record.spec;
  if (basicAuth.length === 0) {
    return new Map();
  }
  const users = basicAuth.map(({ username, passwordHash }) => `${username}:${passwordHash}`);
  // An address is only seen by the server a visitor reaches: such an exception lets nobody through from here.
  const exceptions = basicAuthExceptions.flatMap(({ kind, value, path }) =>
    kind === "path" || kind === "method" ? [{ kind, value, ...(path === undefined ? {} : { path }) }] : [],
  );
  const spared = exemptDomainIds(basicAuthExceptions);
  return new Map(
    listServiceDomains(deps.db, record.projectName, record.name).map((domain) => [
      routeKey(domain),
      spared.has(domain.id)
        ? { users, spared: true }
        : { users, ...(exceptions.length === 0 ? {} : { exceptions }) },
    ]),
  );
}

/** How much of it is said about one service. The panel takes in only so much of a node at once. */
const MAX_SAID = 64 * 1024;

/** On a node: the addresses of a service, with what each of them asks for. */
export function withBasicAuth(
  deps: Pick<AppDeps, "db" | "secrets" | "logger">,
  record: ServiceRecord,
  routes: readonly ServiceRoute[],
): ServiceRoute[] {
  if (routes.length === 0) {
    return [];
  }
  const { projectName, name } = record;
  try {
    const known = asked(deps, record);
    const said = routes.map((route) => {
      const basicAuth = known.get(routeKey(route));
      return basicAuth === undefined ? route : { ...route, basicAuth };
    });
    if (JSON.stringify(said).length <= MAX_SAID) {
      return said;
    }
    deps.logger.warn(
      { project: projectName, service: name },
      "Too many users and addresses to tell them all",
    );
    return [...routes];
  } catch (error) {
    // Whatever is wrong with one service, the panel still has to hear of them all.
    deps.logger.warn(
      { err: error, project: projectName, service: name },
      "Could not tell whom a site lets in",
    );
    return [...routes];
  }
}

/**
 * A user as a proxy reads one: a name, then bcrypt at a cost that one request can be worth, or the digest of
 * a token the panel made. A node is not asked to check what it sends, and Traefik drops a route over one user
 * it can't read.
 */
const SOUND_USER =
  /^[^\s:\p{Cc}]{1,128}:(?:\$2[aby]\$(?:0[4-9]|1[0-2])\$[./A-Za-z0-9]{53}|\{SHA\}[A-Za-z0-9+/]{27}=)$/u;

/** On a panel: whom a site of a node lets in on one of its addresses, leaving out what can't be read. */
export const soundUsers = (basicAuth: RouteBasicAuth | null | undefined): string[] => [
  ...new Set((basicAuth?.users ?? []).filter((user) => SOUND_USER.test(user))),
];
