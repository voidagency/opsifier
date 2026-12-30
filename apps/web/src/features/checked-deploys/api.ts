import {
  actionEntry,
  type CheckedDeployDetail,
  type CheckedDeploySettings,
  type CheckedDeploysDocument,
  checkedDeployActionType,
  checkedDeployDetail,
  checkedDeploySettings,
  checkedDeploysDocument,
  checkedRevertActionType,
  type StartCheckedDeployRequest,
} from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api, isApiError } from "../../lib/api";
import { serviceKey } from "../services/api";

/** The Action types of a checked deployment and of its way back, as the server records them. */
export const CHECKED_ACTION_TYPES: readonly string[] = [checkedDeployActionType, checkedRevertActionType];

/** Not a failure: this person may not deploy the service, or its server's panel is too old to know of this. */
export const isOutOfReach = (error: unknown): boolean =>
  isApiError(error) && (error.status === 403 || error.status === 404 || error.code === "node_outdated");

/** What runs is not what is saved for as long as a new version proves itself: nothing is waiting then. */
export const isProving = (active: { type: string } | null | undefined): boolean =>
  CHECKED_ACTION_TYPES.includes(active?.type ?? "");

const path = (project: string, service: string) => `/projects/${project}/services/${service}/checked-deploys`;
const deployPath = (project: string, service: string, id: string) =>
  `${path(project, service)}/${encodeURIComponent(id)}`;

/** Where the API keeps a picture of a page, before or after. */
export const checkedPicturePath = (project: string, service: string, id: string, file: string) =>
  `${deployPath(project, service, id)}/files/${encodeURIComponent(file)}`;

export const checkedDeploysKey = (project: string, service: string) =>
  [...serviceKey(project, service), "checked-deploys"] as const;

/** Whether the service can be deployed with a check, what that looks at and after, and the newest ones. */
export const checkedDeploysQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: checkedDeploysKey(project, service),
    queryFn: ({ signal }) =>
      api.get<CheckedDeploysDocument>(path(project, service), { schema: checkedDeploysDocument, signal }),
    staleTime: 0,
  });

/** One with each of its pages. Undoing it later changes what it says. */
export const checkedDeployQuery = (project: string, service: string, id: string) =>
  queryOptions({
    queryKey: [...checkedDeploysKey(project, service), id] as const,
    queryFn: ({ signal }) =>
      api.get<CheckedDeployDetail>(deployPath(project, service, id), { schema: checkedDeployDetail, signal }),
    staleTime: 0,
  });

export const checkedDeploysApi = {
  start: (project: string, service: string, request: StartCheckedDeployRequest) =>
    api.post(path(project, service), { body: request, schema: actionEntry }),
  save: (project: string, service: string, settings: CheckedDeploySettings) =>
    api.put(`${path(project, service)}/settings`, { body: settings, schema: checkedDeploySettings }),
  revert: (project: string, service: string, id: string, confirm: string) =>
    api.post(`${deployPath(project, service, id)}/revert`, { body: { confirm }, schema: actionEntry }),
};
