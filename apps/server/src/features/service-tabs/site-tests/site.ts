import { isProtectedPurpose } from "@opsifier/contract";
import { PROXY_CONTAINER } from "../../../bootstrap/proxy-container";
import type { AppDeps } from "../../../core/context";
import { gateToken, gateUsersOf, gateWeek } from "../../server-purpose/gate";
import { protectionInForce } from "../../server-purpose/shared";
import { projectProxyNetworkName, qualifiedName } from "../../services/compile";
import { GATE_COOKIE } from "../../services/compile/protection";
import type { ServiceRecord } from "../../services/repo";
import type { ServiceTarget } from "../../services/service";
import { BASIC_AUTH_PASSWORD_CONTEXT } from "../../services/spec";
import { heldRelay } from "../../site-relay/node-routes";
import { mainDomain } from "../domains/repo";
import { externalUrl, listDomainRows } from "../domains/service";

/** Where a service's site is, as its visitors know it. */
export interface Site {
  /** Its scheme and its host, such as https://shop.example.com. */
  origin: string;
  /** Every address that is the service's own. */
  hosts: string[];
}

/** Whether something of it was put in place. A stack, or a service since its new name, has no version noted. */
export const isDeployed = ({ deployed, applied }: Pick<ServiceRecord, "deployed" | "applied">): boolean =>
  deployed !== null || applied !== null;

/** A wildcard domain names no site of its own: nothing can be opened at `*.example.com`. */
const namedDomains = (deps: Pick<AppDeps, "db">, target: ServiceTarget) =>
  listDomainRows(deps.db, target).filter((row) => !row.wildcard);

/** Null for a service nobody can visit. */
export function siteOf(deps: Pick<AppDeps, "db">, target: ServiceTarget): Site | null {
  const rows = namedDomains(deps, target);
  const main = mainDomain(rows);
  if (main === undefined) {
    return null;
  }
  return { origin: new URL(externalUrl(main)).origin, hosts: [...new Set(rows.map(({ host }) => host))] };
}

/** The port the service's program listens on, as its main domain sends visitors there. */
export function portOf(deps: Pick<AppDeps, "db">, target: ServiceTarget): number | null {
  return mainDomain(listDomainRows(deps.db, target))?.port ?? null;
}

export interface SiteRoute {
  /** What `docker run` needs for a browser to reach the site. */
  network: string[];
  /** The proxy, as the container reaches it. Null when everything is simulated. */
  proxy: string | null;
}

/**
 * A browser of ours goes where a visitor's goes, through the proxy, without leaving the server: the
 * site's addresses lead to the proxy whatever its DNS says, so a site whose domain still points
 * elsewhere can be checked before it moves.
 */
export async function routeToSite(deps: AppDeps, target: ServiceTarget, site: Site): Promise<SiteRoute> {
  const network = projectProxyNetworkName(target.projectName);
  const proxy = await deps.docker.inspectPlainContainer(PROXY_CONTAINER);
  const address = proxy?.networks.find(({ name }) => name === network)?.address ?? null;
  if (address === null && deps.tools.kind !== "fake") {
    throw new Error("The proxy is not on this project's network yet. Deploy the service again, then try.");
  }
  return {
    network: [
      `--network=${network}`,
      ...(address === null ? [] : site.hosts.map((host) => `--add-host=${host}:${address}`)),
    ],
    proxy: address,
  };
}

/**
 * On a node: whether the site's visitors all come through its panel's server, which shows them the certificate it
 * has. This server has none for that name, and what its proxy shows in its place is seen by our browser only.
 */
export const isShownElsewhere = ({ db }: Pick<AppDeps, "db">, { origin }: Site): boolean =>
  (heldRelay(db)?.hosts ?? []).some(({ host, direct }) => !direct && host === new URL(origin).hostname);

/** The running container of the service on this very server, for a test to share its network. */
export async function containerOf(deps: AppDeps, target: ServiceTarget): Promise<string | null> {
  const [tasks, { nodeId }] = await Promise.all([
    deps.docker.listTasks({ service: qualifiedName(target.projectName, target.serviceName) }),
    deps.docker.swarmInfo(),
  ]);
  return (
    tasks.find((task) => task.state === "running" && task.nodeId === nodeId && task.containerId !== null)
      ?.containerId ?? null
  );
}

export interface SiteCookie {
  name: string;
  value: string;
  url: string;
}

/**
 * A server that is not in production asks for a password on every site. The panel gives its own browser
 * what it gives a person's once they typed it: a cookie, good on these addresses only, for a week.
 */
export function gateCookies(deps: AppDeps, site: Site): SiteCookie[] {
  const state = protectionInForce(deps.db);
  const users = gateUsersOf(state);
  if (!isProtectedPurpose(state.purpose) || users.length === 0) {
    return [];
  }
  const { protocol } = new URL(site.origin);
  return site.hosts.map((host) => ({
    name: GATE_COOKIE,
    value: gateToken(deps.secrets, users, host, gateWeek(deps.now())),
    url: `${protocol}//${host}`,
  }));
}

/**
 * A server that is not in production, before anyone was given its password: its sites are locked, to
 * the panel's browser as to everyone. An exemption of the service's own may still open some of it.
 */
export function isLocked(
  { db }: Pick<AppDeps, "db">,
  { projectName, serviceName }: Pick<ServiceTarget, "projectName" | "serviceName">,
): boolean {
  const state = protectionInForce(db);
  return (
    isProtectedPurpose(state.purpose) &&
    gateUsersOf(state).length === 0 &&
    !state.allowlist.some(({ project, service }) => project === projectName && service === serviceName)
  );
}

export interface SitePassword {
  username: string;
  password: string;
}

/** The site's own password, when it asks for one. `unknown` when it was set before the panel kept them. */
export function sitePassword(deps: AppDeps, { spec }: ServiceRecord): SitePassword | "unknown" | null {
  const known = spec.basicAuth.find(({ sealedPassword }) => sealedPassword !== null);
  if (known === undefined || known.sealedPassword === null) {
    return spec.basicAuth.length > 0 ? "unknown" : null;
  }
  return {
    username: known.username,
    password: deps.secrets.unseal(known.sealedPassword, BASIC_AUTH_PASSWORD_CONTEXT),
  };
}
