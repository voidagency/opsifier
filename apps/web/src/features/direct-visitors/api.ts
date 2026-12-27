import {
  type ActionEntry,
  actionsTopic,
  directVisitorsState,
  type SetDirectNameRequest,
  type SetDirectVisitorsRequest,
} from "@opsifier/contract";
import { queryOptions, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { useTopic } from "../../lib/realtime";

const BASE = "/direct-visitors";
export const directVisitorsKey = ["direct-visitors"] as const;

export const directVisitorsQuery = queryOptions({
  queryKey: directVisitorsKey,
  queryFn: ({ signal }) => api.get(BASE, { schema: directVisitorsState, signal }),
  staleTime: 15_000,
});

export const directVisitorsApi = {
  setServer: (node: string, body: SetDirectVisitorsRequest) =>
    api.put(`${BASE}/${node}`, { body, schema: directVisitorsState }),
  setName: (node: string, name: string, body: SetDirectNameRequest) =>
    api.put(`${BASE}/${node}/names/${encodeURIComponent(name)}`, { body, schema: directVisitorsState }),
};

/** Reads it again once a name was sent somewhere, by whoever, or a project went to another server. */
export function useDirectVisitorsRefresh(): void {
  const queryClient = useQueryClient();
  useTopic<ActionEntry>(actionsTopic, ({ type, finishedAt }) => {
    if (finishedAt !== null && /^(direct-visitors|dns)\.|^project\.move$|^service\.domains$/.test(type)) {
      void queryClient.invalidateQueries({ queryKey: directVisitorsKey });
    }
  });
}
