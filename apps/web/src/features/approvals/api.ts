import { type Approval, approval, approvalList } from "@opsifier/contract";
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";

const BASE = "/approvals";
const KEY = ["approvals"] as const;

const pathOf = (id: string) => `${BASE}/${encodeURIComponent(id)}`;

/** One request, asked again while its answer or its end can still come from elsewhere. */
export const approvalQuery = (id: string) =>
  queryOptions({
    queryKey: [...KEY, "one", id] as const,
    queryFn: ({ signal }) => api.get(pathOf(id), { schema: approval, signal }),
    retry: false,
    refetchInterval: ({ state }) =>
      state.data?.status === "running" ? 1_000 : state.data?.status === "waiting" ? 15_000 : false,
  });

export const approvalsQuery = queryOptions({
  queryKey: [...KEY, "all"] as const,
  queryFn: ({ signal }) => api.get(BASE, { schema: approvalList, signal }),
  refetchInterval: 15_000,
});

/** Only those still to answer: what every page of the panel asks for. */
export const waitingApprovalsQuery = queryOptions({
  queryKey: [...KEY, "waiting"] as const,
  queryFn: ({ signal }) => api.get(BASE, { schema: approvalList, query: { waiting: "true" }, signal }),
  refetchInterval: 30_000,
});

export const approvalsApi = {
  /** What is approved is what was read, which `revision` stands for: the panel refuses anything else. */
  approve: (id: string, revision: string) =>
    api.post(`${pathOf(id)}/approve`, { body: { revision }, schema: approval }),
  refuse: (id: string, comment: string) =>
    api.post(`${pathOf(id)}/refuse`, { body: comment === "" ? {} : { comment }, schema: approval }),
};

/** Shows the answer at once, here and in the lists. */
export async function keepAnswer(queryClient: QueryClient, answered: Approval): Promise<void> {
  queryClient.setQueryData(approvalQuery(answered.id).queryKey, answered);
  await queryClient.invalidateQueries({ queryKey: KEY });
}
