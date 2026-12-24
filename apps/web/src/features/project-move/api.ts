import { actionEntry, type MoveProjectRequest, projectMovePlan } from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";

/** What is asked to go: everything a project has on a server, or one of its services. */
export interface MoveAsked {
  project: string;
  /** Null for the whole project. */
  service: string | null;
  /** The server it leaves and the one it goes to, by the name of their node, or `main`. */
  from: string;
  to: string;
  /** Whether a service that leaves others behind may turn on the private network of the project. */
  privateNetwork: boolean;
}

/** What a move would do, as both servers see it now. Asked again each time: any of it may have changed. */
export const movePlanQuery = ({ project, service, from, to, privateNetwork }: MoveAsked) =>
  queryOptions({
    queryKey: ["projects", project, "move", from, to, service, privateNetwork] as const,
    queryFn: ({ signal }) =>
      api.get(`/projects/${project}/move`, {
        query: {
          from,
          to,
          ...(service === null ? {} : { service, privateNetwork: String(privateNetwork) }),
        },
        schema: projectMovePlan,
        signal,
      }),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

export const projectMoveApi = {
  move: (project: string, body: MoveProjectRequest) =>
    api.post(`/projects/${project}/move`, { body, schema: actionEntry }),
};
