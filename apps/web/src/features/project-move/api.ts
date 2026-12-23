import { actionEntry, type MoveProjectRequest, projectMovePlan } from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";

/** What a move would do, as both servers see it now. Asked again each time: any of it may have changed. */
export const movePlanQuery = (project: string, from: string, to: string) =>
  queryOptions({
    queryKey: ["projects", project, "move", from, to] as const,
    queryFn: ({ signal }) =>
      api.get(`/projects/${project}/move`, { query: { from, to }, schema: projectMovePlan, signal }),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

export const projectMoveApi = {
  move: (project: string, body: MoveProjectRequest) =>
    api.post(`/projects/${project}/move`, { body, schema: actionEntry }),
};
