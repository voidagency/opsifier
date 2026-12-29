import type {
  DomainsOverview,
  OverviewDomain,
  TemplateInstall,
  TemplateInstallList,
} from "@opsifier/contract";
import { domainsOverview, templateInstallList } from "@opsifier/contract";
import type { Context } from "hono";
import type { z } from "zod";
import type { AppDeps, AppEnv } from "../../core/context";
import { requestAccess } from "../access/guard";
import { certificatesInForce, tlsStateFor } from "../domains/service";
import { siteRelaysOf } from "../site-relay/panel";
import { listSiteRelays, routeKey } from "../site-relay/repo";
import { within } from "./client";
import { isOnNode } from "./directory";
import { type ForwardOptions, forwarded } from "./forward";
import { hasJoined, nodesOf } from "./manager";
import { listNodeRows, type NodeRow } from "./repo";
import { listNodes } from "./service";

/** A page that shows several servers waits this long for the slowest, and then says which is missing. */
const ASK_TIMEOUT_MS = 5000;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;

export type Answered<T> = Array<{ node: NodeRow; value: T | null }>;

/**
 * Asks each of these nodes what the caller asked this panel, in the caller's name. Null for one that
 * can't be reached, takes too long, or has nothing to say to them.
 */
export function askNodes<T>(
  deps: AppDeps,
  c: Context<AppEnv>,
  nodes: readonly NodeRow[],
  schema: z.ZodType<T>,
  options: Pick<ForwardOptions, "path" | "actor"> = {},
): Promise<Answered<T>> {
  return Promise.all(
    nodes.map(async (node) => {
      const deadline = performance.now() + ASK_TIMEOUT_MS;
      try {
        const remote = nodesOf(deps).reach(node);
        await within(ASK_TIMEOUT_MS, remote.sync());
        const { body: _, ...request } = forwarded(deps, c, { ...options, method: "GET" });
        const value = await remote.client.json(schema, {
          ...request,
          timeoutMs: deadline - performance.now(),
          maxBytes: MAX_PAGE_BYTES,
        });
        return { node, value };
      } catch (error) {
        deps.logger.debug({ err: error, node: node.id }, "A node did not answer for a page of every server");
        return { node, value: null };
      }
    }),
  );
}

/** The nodes the caller has a part in. The others have never heard of them. */
export function nodesKnowing(deps: AppDeps, c: Context<AppEnv>): NodeRow[] {
  const seen = new Set(listNodes(deps, requestAccess(deps, c)).nodes.map((node) => node.id));
  return listNodeRows(deps.db).filter((node) => seen.has(node.id) && hasJoined(node));
}

/** Asks them all: as the caller where they have a part, and as somebody signed out everywhere else. */
export async function askEveryNode<T>(
  deps: AppDeps,
  c: Context<AppEnv>,
  schema: z.ZodType<T>,
): Promise<Answered<T>> {
  const known = c.get("principal") === null ? [] : nodesKnowing(deps, c);
  const others = listNodeRows(deps.db).filter(
    (node) => hasJoined(node) && !known.some(({ id }) => id === node.id),
  );
  const answers = await Promise.all([
    askNodes(deps, c, known, schema),
    askNodes(deps, c, others, schema, { actor: { kind: "none" } }),
  ]);
  return answers.flat();
}

/** The nodes a project has services on. */
export const nodesWith = (deps: Pick<AppDeps, "db">, project: string): NodeRow[] =>
  listNodeRows(deps.db).filter((node) => isOnNode(deps.db, project, node.id));

const byAddress = (one: OverviewDomain, other: OverviewDomain): number =>
  Number(one.destination === "custom") - Number(other.destination === "custom") ||
  one.host.localeCompare(other.host, "en") ||
  one.path.localeCompare(other.path, "en");

/** The domains of this server and of every node the caller has a part in. */
export async function withNodeDomains(
  deps: AppDeps,
  c: Context<AppEnv>,
  own: DomainsOverview,
): Promise<DomainsOverview> {
  const nodes = nodesKnowing(deps, c);
  if (nodes.length === 0) {
    return own;
  }
  const [answers, certificates] = await Promise.all([
    askNodes(deps, c, nodes, domainsOverview),
    certificatesInForce(deps),
  ]);
  // Visitors this server passes on speak HTTPS with it, whatever the node has for that name.
  const passedOn = new Set(
    listSiteRelays(deps.db)
      .filter(({ direct }) => !direct)
      .map(routeKey),
  );
  const elsewhere = answers.flatMap(({ node, value }) =>
    (value?.domains ?? []).map((domain) => ({
      ...domain,
      ...(passedOn.has(routeKey(domain)) ? { tls: tlsStateFor(domain, certificates) } : {}),
      node: node.name,
    })),
  );
  return {
    ...own,
    domains: [...own.domains, ...elsewhere].sort(byAddress),
    nodes: answers.map(({ node, value }) => ({
      name: node.name,
      serverIp: value === null ? (node.system?.serverIp ?? null) : value.serverIp,
      available: value !== null,
      visitors: siteRelaysOf(deps).visitorsTo(node.id),
    })),
  };
}

/** Says where the services of an install are. All of them are on one server. */
export const installedOn = (install: TemplateInstall, node: string): TemplateInstall => ({
  ...install,
  components: install.components.map((component) => ({
    ...component,
    service: { ...component.service, node },
  })),
});

/** What was installed in a project from templates, on this server and on its nodes. */
export async function withNodeInstalls(
  deps: AppDeps,
  c: Context<AppEnv>,
  project: string,
  own: TemplateInstallList,
): Promise<TemplateInstallList> {
  const answers = await askNodes(deps, c, nodesWith(deps, project), templateInstallList);
  const elsewhere = answers.flatMap(({ node, value }) =>
    (value?.installs ?? []).map((install) => installedOn(install, node.name)),
  );
  return elsewhere.length === 0
    ? own
    : {
        installs: [...own.installs, ...elsewhere].sort((one, other) =>
          one.createdAt.localeCompare(other.createdAt),
        ),
      };
}
