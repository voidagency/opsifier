import {
  actionEntry,
  type CopyFilesRequest,
  fileSource,
  fileSourceList,
  type SaveFileSourceRequest,
} from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { serviceKey } from "../services/api";

const base = (project: string, service: string) => `/projects/${project}/services/${service}/file-sources`;

export const fileSourcesQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...serviceKey(project, service), "file-sources"] as const,
    queryFn: ({ signal }) => api.get(base(project, service), { schema: fileSourceList, signal }),
    staleTime: 0,
  });

export const fileSourcesApi = {
  create: (project: string, service: string, body: SaveFileSourceRequest) =>
    api.post(base(project, service), { body, schema: fileSource }),
  update: (project: string, service: string, id: string, body: SaveFileSourceRequest) =>
    api.put(`${base(project, service)}/${id}`, { body, schema: fileSource }),
  remove: (project: string, service: string, id: string) => api.delete(`${base(project, service)}/${id}`),
  compare: (project: string, service: string, id: string) =>
    api.post(`${base(project, service)}/${id}/compare`, { schema: actionEntry }),
  copy: (project: string, service: string, id: string, body: CopyFilesRequest) =>
    api.post(`${base(project, service)}/${id}/copy`, { body, schema: actionEntry }),
};
