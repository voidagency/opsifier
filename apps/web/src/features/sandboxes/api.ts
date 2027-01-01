import {
  type CreateSandboxRequest,
  type SandboxState,
  type SaveSandboxModelRequest,
  type SaveSandboxRulesRequest,
  sandbox,
  sandboxList,
  sandboxModel,
  sandboxRules,
} from "@opsifier/contract";
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { projectsKey } from "../projects/api";

const KEY = ["sandboxes"] as const;
const SETTLING_MS = 3_000;
const REFRESH_MS = 15_000;

const isSettling = (state: SandboxState): boolean => state === "making" || state === "ending";

/** The rules sandboxes follow, what may be copied into one, and those there are. */
export const sandboxesQuery = queryOptions({
  queryKey: KEY,
  queryFn: ({ signal }) => api.get("/sandboxes", { schema: sandboxList, signal }),
  refetchInterval: ({ state }) =>
    state.data?.sandboxes.some((one) => isSettling(one.state)) === true ? SETTLING_MS : REFRESH_MS,
});

const modelPath = (project: string) => `/sandboxes/models/${encodeURIComponent(project)}`;

export const sandboxesApi = {
  save: (body: SaveSandboxRulesRequest) => api.put("/sandboxes/settings", { body, schema: sandboxRules }),
  choose: (project: string, body: SaveSandboxModelRequest) =>
    api.put(modelPath(project), { body, schema: sandboxModel }),
  leaveOut: (project: string) => api.delete(modelPath(project)),
  make: (body: CreateSandboxRequest) => api.post("/sandboxes", { body, schema: sandbox }),
  end: (id: string) => api.delete(`/sandboxes/${encodeURIComponent(id)}`, { schema: sandbox }),
};

/** A sandbox is a project as well, which the other pages list. */
export async function refreshSandboxes(queryClient: QueryClient): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: KEY }),
    queryClient.invalidateQueries({ queryKey: projectsKey }),
  ]);
}
