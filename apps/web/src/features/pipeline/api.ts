import {
  type DeliveryEnvironment,
  pipelineSettings,
  projectPipeline,
  type SavePipelineRequest,
} from "@opsifier/contract";
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";

const KEY = ["pipeline"] as const;

const pathOf = (project: string) => `/projects/${encodeURIComponent(project)}/pipeline`;

/** The whole panel, and what was declared in each project. No other server is asked anything for it. */
export const pipelineQuery = queryOptions({
  queryKey: [...KEY, "panel"] as const,
  queryFn: ({ signal }) => api.get("/pipeline", { schema: pipelineSettings, signal }),
  staleTime: 30_000,
});

/** One project, with what holds a pipeline back from each of its services: every server says so of its own. */
export const projectPipelineQuery = (project: string) =>
  queryOptions({
    queryKey: [...KEY, "project", project] as const,
    queryFn: ({ signal }) => api.get(pathOf(project), { schema: projectPipeline, signal }),
  });

export const pipelineApi = {
  save: (body: SavePipelineRequest) => api.put("/pipeline", { body, schema: pipelineSettings }),
  turn: (project: string, on: boolean) => api.put(pathOf(project), { body: { on }, schema: projectPipeline }),
  declare: (project: string, service: string, environment: DeliveryEnvironment | null) =>
    api.put(`${pathOf(project)}/services/${encodeURIComponent(service)}`, {
      body: { environment },
      schema: projectPipeline,
    }),
};

/** What changes in one place shows in all of them: the settings, the project and the services' own pages. */
export const refreshPipeline = (queryClient: QueryClient): Promise<void> =>
  queryClient.invalidateQueries({ queryKey: KEY });
