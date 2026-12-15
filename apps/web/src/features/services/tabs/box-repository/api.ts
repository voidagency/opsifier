import {
  actionEntry,
  boxRepository,
  boxRepositoryAccess,
  boxRepositoryStatus,
  type CloneBoxRepositoryRequest,
  type CommitBoxRepositoryRequest,
  type PushBoxRepositoryRequest,
  repositoryDiff,
  type SaveBoxRepositoryRequest,
  type SaveBoxRepositoryTokenRequest,
  type SwitchBoxBranchRequest,
} from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../../../lib/api";
import { serviceKey } from "../../api";

/** The Action types of this tab, as the server records them. */
export const CLONE_ACTION_TYPE = "box.repository-clone";
export const PULL_ACTION_TYPE = "box.repository-pull";
export const SWITCH_ACTION_TYPE = "box.repository-switch";
export const COMMIT_ACTION_TYPE = "box.repository-commit";
export const PUSH_ACTION_TYPE = "box.repository-push";

const path = (project: string, service: string) => `/projects/${project}/services/${service}/box/repository`;

export const boxRepositoryKey = (project: string, service: string) =>
  [...serviceKey(project, service), "box", "repository"] as const;

/** What the panel keeps: the address, the folder, and which credentials there are. */
export const boxRepositoryQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: boxRepositoryKey(project, service),
    queryFn: ({ signal }) => api.get(path(project, service), { schema: boxRepository, signal }),
    staleTime: 0,
  });

/**
 * What Git says in the box right now. Files change there without the panel knowing, in an editor for
 * one, so it is asked again when somebody comes back to the page.
 */
export const boxRepositoryStatusQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...boxRepositoryKey(project, service), "status"] as const,
    queryFn: ({ signal }) =>
      api.get(`${path(project, service)}/status`, { schema: boxRepositoryStatus, signal }),
    staleTime: 0,
    refetchOnWindowFocus: true,
  });

export const boxRepositoryDiffQuery = (project: string, service: string, file: string) =>
  queryOptions({
    queryKey: [...boxRepositoryKey(project, service), "diff", file] as const,
    queryFn: ({ signal }) =>
      api.get(`${path(project, service)}/diff`, { query: { path: file }, schema: repositoryDiff, signal }),
    staleTime: 0,
    refetchOnWindowFocus: true,
  });

export const boxRepositoryApi = {
  link: (project: string, service: string, body: SaveBoxRepositoryRequest) =>
    api.put(path(project, service), { body, schema: boxRepository }),
  unlink: (project: string, service: string) => api.delete(path(project, service), { schema: boxRepository }),
  makeKey: (project: string, service: string) =>
    api.post(`${path(project, service)}/ssh-key`, { schema: boxRepository }),
  deleteKey: (project: string, service: string) =>
    api.delete(`${path(project, service)}/ssh-key`, { schema: boxRepository }),
  saveToken: (project: string, service: string, body: SaveBoxRepositoryTokenRequest) =>
    api.put(`${path(project, service)}/token`, { body, schema: boxRepository }),
  deleteToken: (project: string, service: string) =>
    api.delete(`${path(project, service)}/token`, { schema: boxRepository }),
  test: (project: string, service: string) =>
    api.post(`${path(project, service)}/test`, { schema: boxRepositoryAccess }),
  clone: (project: string, service: string, body: CloneBoxRepositoryRequest) =>
    api.post(`${path(project, service)}/clone`, { body, schema: actionEntry }),
  pull: (project: string, service: string) =>
    api.post(`${path(project, service)}/pull`, { schema: actionEntry }),
  switchBranch: (project: string, service: string, body: SwitchBoxBranchRequest) =>
    api.post(`${path(project, service)}/branch`, { body, schema: actionEntry }),
  commit: (project: string, service: string, body: CommitBoxRepositoryRequest) =>
    api.post(`${path(project, service)}/commit`, { body, schema: actionEntry }),
  push: (project: string, service: string, body: PushBoxRepositoryRequest) =>
    api.post(`${path(project, service)}/push`, { body, schema: actionEntry }),
};
