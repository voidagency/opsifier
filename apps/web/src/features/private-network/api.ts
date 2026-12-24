import { privateNetworkState, projectNetworkState } from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";

/** Where every server of the panel stands. For administrators. */
export const privateNetworkQuery = queryOptions({
  queryKey: ["private-network"] as const,
  queryFn: ({ signal }) => api.get("/private-network", { schema: privateNetworkState, signal }),
  staleTime: 0,
});

/** Where the services of a project answer, and from which of its servers. For whoever runs the project. */
export const projectNetworkQuery = (project: string) =>
  queryOptions({
    queryKey: ["projects", project, "private-network"] as const,
    queryFn: ({ signal }) =>
      api.get(`/projects/${project}/private-network`, { schema: projectNetworkState, signal }),
    staleTime: 0,
  });

export const privateNetworkApi = {
  setPort: (server: string, port: number) =>
    api.put(`/private-network/servers/${server}`, { body: { port }, schema: privateNetworkState }),
  turn: (project: string, enabled: boolean) =>
    api.put(`/projects/${project}/private-network`, { body: { enabled }, schema: projectNetworkState }),
};
