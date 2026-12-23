import { actionDetail, actionEntry, actionPage } from "@opsifier/contract";
import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";

const PAGE_SIZE = 15;

/** Newest first, a page at a time: what happened on one server, or on all of them with null. */
export const activityQuery = (node: string | null) =>
  infiniteQueryOptions({
    queryKey: ["actions", "activity", node] as const,
    queryFn: ({ pageParam, signal }) =>
      api.get("/actions", {
        query: { limit: PAGE_SIZE, cursor: pageParam, node },
        schema: actionPage,
        signal,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    staleTime: 0,
  });

/** Always fetched afresh: a cached log would miss the lines written since it was last opened. */
export const actionDetailQuery = (id: string) =>
  queryOptions({
    queryKey: ["actions", "detail", id] as const,
    queryFn: ({ signal }) => api.get(`/actions/${id}`, { schema: actionDetail, signal }),
    staleTime: 0,
    gcTime: 0,
  });

export const actionsApi = {
  cancel: (id: string) => api.post(`/actions/${id}/cancel`, { schema: actionEntry }),
};
