import {
  type DomainsOverview,
  domainsOverview,
  overviewDomain,
  type SaveCustomDomainRequest,
  type SaveDomainRequest,
} from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { pathOn } from "../nodes/chosen";

export const domainsOverviewKey = ["domains"] as const;

export const domainsOverviewQuery = queryOptions({
  queryKey: ["domains", "overview"] as const,
  queryFn: ({ signal }) => api.get("/domains", { schema: domainsOverview, signal }),
  refetchInterval: 15_000,
});

/** Whether visitors only get to a node through the panel's server, since its own port 443 doesn't answer. */
export const isShut = (overview: DomainsOverview | undefined, node: string | null): boolean => {
  const visitors = overview?.nodes?.find(({ name }) => name === node)?.visitors ?? null;
  return visitors === "link" || visitors === "none";
};

/** Where the DNS records of the domains a server answers for should point. Null while it isn't known. */
export const addressOf = (overview: DomainsOverview | undefined, node: string | null): string | null =>
  (node === null || isShut(overview, node)
    ? overview?.serverIp
    : overview?.nodes?.find(({ name }) => name === node)?.serverIp) ?? null;

/** The address a node's domains can lead to as well: the panel's own server passes their visitors on. */
export const passedOnBy = (overview: DomainsOverview | undefined, node: string | null): string | null =>
  node === null || isShut(overview, node) ? null : addressOf(overview, null);

export const overviewApi = {
  /** A custom domain belongs to the server that answers for it: a node, or the panel's own with null. */
  createCustom: (node: string | null, body: SaveCustomDomainRequest) =>
    api.post(pathOn(node, "/domains/custom"), { body, schema: overviewDomain }),
  updateCustom: (node: string | null, id: string, body: SaveCustomDomainRequest) =>
    api.put(pathOn(node, `/domains/custom/${id}`), { body, schema: overviewDomain }),
  deleteCustom: (node: string | null, id: string) => api.delete(pathOn(node, `/domains/custom/${id}`)),
  createService: (project: string, service: string, body: SaveDomainRequest) =>
    api.post(`/projects/${project}/services/${service}/domains`, { body }),
  updateService: (project: string, service: string, id: string, body: SaveDomainRequest) =>
    api.put(`/projects/${project}/services/${service}/domains/${id}`, { body }),
  deleteService: (project: string, service: string, id: string) =>
    api.delete(`/projects/${project}/services/${service}/domains/${id}`),
};
