import { actionEntry, boxDependencies, type UpdateBoxDependenciesRequest } from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../../../lib/api";
import { serviceKey } from "../../api";

/** The Action types of this tab, as the server records them. */
export const CHECK_ACTION_TYPE = "box.dependencies-check";
export const UPDATE_ACTION_TYPE = "box.dependencies-update";

const path = (project: string, service: string) =>
  `/projects/${project}/services/${service}/box/dependencies`;

export const boxDependenciesKey = (project: string, service: string) =>
  [...serviceKey(project, service), "box", "dependencies"] as const;

/** What the last check found and the last update did. Reading it asks the package managers nothing. */
export const boxDependenciesQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: boxDependenciesKey(project, service),
    queryFn: ({ signal }) => api.get(path(project, service), { schema: boxDependencies, signal }),
    staleTime: 0,
  });

export const boxDependenciesApi = {
  check: (project: string, service: string) =>
    api.post(`${path(project, service)}/check`, { schema: actionEntry }),
  update: (project: string, service: string, body: UpdateBoxDependenciesRequest) =>
    api.post(`${path(project, service)}/update`, { body, schema: actionEntry }),
};
