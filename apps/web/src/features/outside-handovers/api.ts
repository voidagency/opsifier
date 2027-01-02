import {
  actionEntry,
  type HandOverRequest,
  type OutsideHandover,
  type OutsideHandoverSettings,
  outsideHandover,
  outsideHandoverList,
  outsideHandoverTable,
  type SaveOutsideHandoverRequest,
} from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { outsidePace, outsideSitePath, outsideSitesKey } from "../outside-sites/api";

const ALL = "/outside-handovers";
const sitePath = (site: string) => `${outsideSitePath(site)}/handovers`;
const pathOf = (site: string, id: string) => `${sitePath(site)}/${encodeURIComponent(id)}`;

export const outsideHandoversApi = {
  write: (site: string, body: SaveOutsideHandoverRequest) =>
    api.post(sitePath(site), { body, schema: outsideHandover }),
  /** Once one was given to them, only its signs can change. */
  change: (site: string, id: string, body: SaveOutsideHandoverRequest) =>
    api.put(pathOf(site, id), { body, schema: outsideHandover }),
  handOver: (site: string, id: string, body: HandOverRequest) =>
    api.post(`${pathOf(site, id)}/handed`, { body, schema: outsideHandover }),
  remove: (site: string, id: string) => api.delete(pathOf(site, id)),
  /** At one site, or at all that were handed something. */
  look: (site: string | null) => api.post(`${ALL}/look`, { body: { site }, schema: actionEntry }),
  settle: (body: OutsideHandoverSettings) =>
    api.put(`${ALL}/settings`, { body, schema: outsideHandoverTable }),
};

/** Those of one site. Nothing in it moves by itself: each look tells of its end. */
export const siteHandoversQuery = (site: string) =>
  queryOptions({
    queryKey: [...outsideSitesKey, "handovers", site] as const,
    queryFn: ({ signal }) => api.get(sitePath(site), { schema: outsideHandoverList, signal }),
  });

/** One of them. They are kept few, so there is no address to read a single one. */
export const handoverQuery = (site: string, id: string) =>
  queryOptions({
    ...siteHandoversQuery(site),
    select: ({ handovers }): OutsideHandover | null => handovers.find((one) => one.id === id) ?? null,
  });

/** What every site was handed. */
export const handoverTableQuery = queryOptions({
  queryKey: [...outsideSitesKey, "handovers"] as const,
  queryFn: ({ signal }) => api.get(ALL, { schema: outsideHandoverTable, signal }),
  refetchInterval: ({ state }) => outsidePace(state.data?.looking != null),
});
