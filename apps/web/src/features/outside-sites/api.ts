import {
  type ActionEntry,
  actionEntry,
  actionsTopic,
  type OutsideSite,
  outsideReadingPage,
  outsideSite,
  outsideSiteList,
  type SaveOutsideSiteRequest,
} from "@opsifier/contract";
import {
  infiniteQueryOptions,
  type QueryClient,
  queryOptions,
  useInfiniteQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";
import { api } from "../../lib/api";
import { useTopic } from "../../lib/realtime";

/**
 * How long until something is asked for again. Not all that goes on has an Action to tell of it, such as a reading
 * that its schedule started, so its end is asked for.
 */
export const outsidePace = (isBusy: boolean): number => (isBusy ? 3_000 : 30_000);
const READINGS_PAGE = 20;

const SITES = "/outside-sites";
export const outsideSitePath = (id: string) => `${SITES}/${encodeURIComponent(id)}`;

/** All that is known of these sites is under it, and read again with it. */
export const outsideSitesKey = ["outside-sites"] as const;
const historyKey = (id: string) => ["outside-readings", id] as const;

const isBusy = ({ atWork, reading }: OutsideSite) => atWork !== null || reading !== null;

export const outsideSitesQuery = queryOptions({
  queryKey: [...outsideSitesKey, "list"] as const,
  queryFn: ({ signal }) => api.get(SITES, { schema: outsideSiteList, signal }),
  refetchInterval: ({ state }) => outsidePace(state.data?.sites.some(isBusy) ?? false),
});

export const outsideSiteQuery = (id: string) =>
  queryOptions({
    queryKey: [...outsideSitesKey, "site", id] as const,
    queryFn: ({ signal }) => api.get(outsideSitePath(id), { schema: outsideSite, signal }),
    refetchInterval: ({ state }) => outsidePace(state.data !== undefined && isBusy(state.data)),
  });

/** Read once, afresh, for the form that replaces all of it: nothing moves under who fills it in. */
export const outsideSiteFormQuery = (id: string) =>
  queryOptions({
    queryKey: ["outside-site-form", id] as const,
    queryFn: ({ signal }) => api.get(outsideSitePath(id), { schema: outsideSite, signal }),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  });

/** Newest first, a page at a time. */
const outsideHistoryQuery = (id: string) =>
  infiniteQueryOptions({
    queryKey: historyKey(id),
    queryFn: ({ pageParam, signal }) =>
      api.get(`${outsideSitePath(id)}/readings`, {
        query: { limit: READINGS_PAGE, before: pageParam },
        schema: outsideReadingPage,
        signal,
      }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: ({ next }) => next ?? undefined,
  });

/** What was found of a site so far, read again each time the site tells of a later reading. */
export function useOutsideHistory({ id, last }: Pick<OutsideSite, "id" | "last">) {
  const history = useInfiniteQuery({ ...outsideHistoryQuery(id), enabled: last !== null });
  const { data, refetch } = history;
  const newest = data?.pages[0]?.readings[0]?.until;
  const told = last?.at;
  useEffect(() => {
    if (newest !== undefined && told !== undefined && newest !== told) {
      void refetch();
    }
  }, [newest, told, refetch]);
  return history;
}

export const outsideSitesApi = {
  add: (body: SaveOutsideSiteRequest) => api.post(SITES, { body, schema: outsideSite }),
  save: (id: string, body: SaveOutsideSiteRequest) =>
    api.put(outsideSitePath(id), { body, schema: outsideSite }),
  remove: (id: string) => api.delete(outsideSitePath(id)),
  read: (id: string) => api.post(`${outsideSitePath(id)}/readings`, { schema: actionEntry }),
};

export const refreshOutsideSites = (queryClient: QueryClient): Promise<void> =>
  queryClient.invalidateQueries({ queryKey: outsideSitesKey });

/** Has a site shown as it was just saved. With another address it is another site, and its history is gone. */
export async function takeOutsideSite(queryClient: QueryClient, site: OutsideSite): Promise<void> {
  queryClient.setQueryData(outsideSiteQuery(site.id).queryKey, site);
  queryClient.removeQueries({ queryKey: historyKey(site.id) });
  await refreshOutsideSites(queryClient);
}

export async function forgetOutsideSite(queryClient: QueryClient, id: string): Promise<void> {
  queryClient.removeQueries({ queryKey: outsideSiteQuery(id).queryKey });
  queryClient.removeQueries({ queryKey: historyKey(id) });
  await refreshOutsideSites(queryClient);
}

/** Reads the sites again when one of them is read, changed or removed, whoever asked for it. */
export function useLiveOutsideSites(): void {
  const queryClient = useQueryClient();
  useTopic<ActionEntry>(actionsTopic, ({ type }) => {
    if (type.startsWith("outside.")) {
      void refreshOutsideSites(queryClient);
    }
  });
}
