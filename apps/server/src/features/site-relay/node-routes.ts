import type { DbHandle } from "../../core/db";
import type { LinkRelay } from "../../core/link/protocol";
import {
  exceptionOrigin,
  exceptionRouterName,
  type ProxyGuard,
  REDIRECT_HTTPS_MIDDLEWARE,
  RELAYED_ENTRY_POINT,
} from "../../core/proxy";
import { routeRule } from "../services/compile/domains";
import { ruleWithoutAddresses } from "../services/compile/exceptions";
import { getSetting } from "../system/repo";

/** On a node: what its panel last said of the visitors it passes on. */
export const RELAY_SETTING = "link_relay";

export const heldRelay = (db: DbHandle): LinkRelay | null =>
  (getSetting(db, RELAY_SETTING) as LinkRelay | null | undefined) ?? null;

interface Router extends Record<string, unknown> {
  rule: string;
  entryPoints?: string[];
  middlewares?: string[];
  tls?: unknown;
}

const PREFIX = "relayed-";

/** An exception's twin is found by the name of the route it was made from, so it keeps following it. */
function relayedName(name: string): string {
  const origin = exceptionOrigin(name);
  return origin === null ? `${PREFIX}${name}` : exceptionRouterName(`${PREFIX}${origin}`);
}

/**
 * On a node: a service's routes, with a twin of each for the visitors its panel's proxy passes on. The
 * panel's proxy holds the certificate of those names, so this one asks for none unless they lead here as
 * well. Nothing else changes for them: the service's own rules are applied here, to every visitor. All but
 * the exceptions it makes for an address, since no visitor's own is seen here.
 */
export function withRelayedRoutes(config: unknown, hosts: LinkRelay["hosts"]): unknown {
  const { http } = (config ?? {}) as { http?: { routers?: Record<string, Router> } };
  const routers = Object.entries(http?.routers ?? {});
  if (hosts.length === 0 || routers.length === 0) {
    return config;
  }
  const passedOn = hosts.map((host) => ({ ...host, start: ruleStart(host) }));
  const added: Record<string, Router> = {};
  for (const [name, router] of routers) {
    const host = passedOn.find(({ start }) => router.rule.includes(start));
    // What only sends people to HTTPS has done so before they were passed on.
    if (host === undefined || router.middlewares?.[0] === REDIRECT_HTTPS_MIDDLEWARE) {
      added[name] = router;
      continue;
    }
    const { tls, ...twin } = router;
    added[name] = tls === undefined || host.direct ? router : { ...twin, tls: {} };
    const rule = exceptionOrigin(name) === null ? router.rule : ruleWithoutAddresses(router.rule);
    if (rule !== null) {
      added[relayedName(name)] = { ...twin, rule, entryPoints: [RELAYED_ENTRY_POINT] };
    }
  }
  return { ...(config as object), http: { ...http, routers: added } };
}

/** How the rule of every route on this host begins. */
const ruleStart = ({ host, wildcard }: { host: string; wildcard: boolean }): string =>
  routeRule(host, "/", wildcard).split(" && ")[0] as string;

/**
 * Adds them to whatever is about to reach a node's proxy, whichever compiler it comes from. It comes
 * first, so that everything the other guards do to a route is done to its twin as well.
 */
export function relayedRoutesGuard(db: DbHandle, node: boolean, inner: ProxyGuard): ProxyGuard {
  return {
    apply: (file, config) =>
      inner.apply(
        file,
        node && !file.startsWith("_") ? withRelayedRoutes(config, heldRelay(db)?.hosts ?? []) : config,
      ),
    forget: (file) => inner.forget?.(file),
  };
}
