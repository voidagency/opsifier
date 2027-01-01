import { actionEntry, type OutsideLogRequest, outsideLogCountList } from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { outsidePace, outsideSitePath, outsideSitesKey } from "../outside-sites/api";

const countsPath = (site: string) => `${outsideSitePath(site)}/log-counts`;

export const outsideLogsApi = {
  /** All that is kept of them, the newest first. */
  list: (site: string, signal?: AbortSignal) =>
    api.get(countsPath(site), { schema: outsideLogCountList, signal }),
  ask: (site: string, body: OutsideLogRequest) => api.post(countsPath(site), { body, schema: actionEntry }),
};

/** Nothing in it moves by itself: it is only asked for again while something is being counted. */
export const siteLogCountsQuery = (site: string, isAtWork: boolean) =>
  queryOptions({
    queryKey: [...outsideSitesKey, "log-counts", site] as const,
    queryFn: ({ signal }) => outsideLogsApi.list(site, signal),
    refetchInterval: ({ state }) =>
      isAtWork || (state.data?.counts.some(({ status }) => status === "running") ?? false)
        ? outsidePace(true)
        : false,
  });
