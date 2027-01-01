import {
  type AddStudioGithubKeyRequest,
  type AddStudioProjectRequest,
  actionEntry,
  type CheckStudioModelRequest,
  type CreateStudioGuestLinkRequest,
  createdStudioGuestLink,
  deletedStudioGithubKey,
  deletedStudioGuestLink,
  deletedStudioRemark,
  type LinkStudioAppRequest,
  type LookAtRepositoryRequest,
  type ReplaceStudioGithubKeyRequest,
  type SaveStudioModelRequest,
  type SaveStudioSetupRequest,
  type SaveStudioSiteRequest,
  type SetStudioMembersRequest,
  type StudioApp,
  type StudioMessageRequest,
  type StudioSettings,
  studioAppDetail,
  studioAttachment,
  studioCheck,
  studioConversation,
  studioEventPage,
  studioGithubKey,
  studioGithubKeyCheck,
  studioGithubKeyList,
  studioGuestLinkList,
  studioIsolateAll,
  studioIsolated,
  studioLook,
  studioMembers,
  studioModelCheck,
  studioModelDone,
  studioModelSetting,
  studioModelSettingList,
  studioModels,
  studioOverview,
  studioPreviewStart,
  studioRefresh,
  studioRemark,
  studioRemarkList,
  studioSettings,
  studioSync,
  studioVersions,
  studioViewingState,
  type UpdateStudioRemarkRequest,
  unlinkedStudioApp,
} from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";

export const studioKey = ["studio"] as const;

/** A Studio project's name: its folder's, the same wherever its preview lives. */
export const studioAppName = (app: Pick<StudioApp, "workspaceDir" | "service">): string =>
  app.workspaceDir.split("/").filter(Boolean).at(-1) ?? app.service;

const segment = encodeURIComponent;
const appPath = (project: string, service: string) =>
  `/projects/${segment(project)}/services/${segment(service)}/studio`;
const conversationPath = (project: string, service: string, id: string) =>
  `${appPath(project, service)}/conversations/${segment(id)}`;

export const studioGithubKeysQuery = queryOptions({
  queryKey: [...studioKey, "github-keys"] as const,
  queryFn: ({ signal }) => api.get("/settings/studio/github-keys", { schema: studioGithubKeyList, signal }),
});

/** Settings, Studio, Models: the agent server's models, as the panel manages them. */
export const studioModelSettingsQuery = queryOptions({
  queryKey: [...studioKey, "model-settings"] as const,
  queryFn: ({ signal }) => api.get("/settings/studio/models", { schema: studioModelSettingList, signal }),
});

export const studioOverviewQuery = queryOptions({
  queryKey: [...studioKey, "overview"] as const,
  queryFn: ({ signal }) => api.get("/studio", { schema: studioOverview, signal }),
  staleTime: 0,
});

export const studioAppQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...studioKey, "apps", project, service] as const,
    queryFn: ({ signal }) => api.get(appPath(project, service), { schema: studioAppDetail, signal }),
    staleTime: 0,
  });

export const studioModelsQuery = queryOptions({
  queryKey: [...studioKey, "models"] as const,
  queryFn: ({ signal }) => api.get("/studio/models", { schema: studioModels, signal }),
  staleTime: 60_000,
});

export const studioMembersQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...studioKey, "members", project, service] as const,
    queryFn: ({ signal }) =>
      api.get(`${appPath(project, service)}/members`, { schema: studioMembers, signal }),
    staleTime: 0,
  });

/** How often the versions are read again, so that the agent's newest shows under its answer. */
const VERSIONS_REFRESH_MS = 30_000;

/** The project's versions, the newest first, and the earlier one shown, if any. */
export const studioVersionsQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...studioKey, "versions", project, service] as const,
    queryFn: ({ signal }) =>
      api.get(`${appPath(project, service)}/versions`, { schema: studioVersions, signal }),
    staleTime: 0,
    refetchInterval: VERSIONS_REFRESH_MS,
  });

/** How often the remarks are read again, so that a client's new remark shows without a reload. */
const REMARKS_REFRESH_MS = 20_000;

export const studioRemarksQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...studioKey, "remarks", project, service] as const,
    queryFn: ({ signal }) =>
      api.get(`${appPath(project, service)}/remarks`, { schema: studioRemarkList, signal }),
    staleTime: 0,
    refetchInterval: REMARKS_REFRESH_MS,
  });

/** The screenshot a remark came with, as a data URL. A remark's screenshot never changes. */
export const studioRemarkScreenshotQuery = (project: string, service: string, remark: string) =>
  queryOptions({
    queryKey: [...studioKey, "remark-screenshot", project, service, remark] as const,
    queryFn: ({ signal }) =>
      api.image(`${appPath(project, service)}/remarks/${segment(remark)}/screenshot`, { signal }),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 10 * 60 * 1000,
  });

export const studioLinksQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...studioKey, "links", project, service] as const,
    queryFn: ({ signal }) =>
      api.get(`${appPath(project, service)}/links`, { schema: studioGuestLinkList, signal }),
    staleTime: 0,
  });

export const studioSettingsQuery = queryOptions({
  queryKey: [...studioKey, "settings"] as const,
  queryFn: ({ signal }) => api.get("/settings/studio", { schema: studioSettings, signal }),
  staleTime: 0,
});

export const studioApi = {
  saveSettings: (body: StudioSettings) => api.put("/settings/studio", { body, schema: studioSettings }),
  check: () => api.post("/settings/studio/check", { schema: studioCheck }),
  /** What a repository has that a preview can run, before it is added. */
  lookAtRepository: (body: LookAtRepositoryRequest) =>
    api.post("/studio/projects/look", { body, schema: studioLook }),
  addProject: (body: AddStudioProjectRequest) =>
    api.post("/studio/projects", { body, schema: studioAppDetail }),
  /** Changes what the project's preview runs, and deploys it again with it. */
  saveSetup: (project: string, service: string, body: SaveStudioSetupRequest) =>
    api.put(`${appPath(project, service)}/setup`, { body, schema: studioAppDetail }),
  /** Changes what the site a project shows reads of it. */
  saveSite: (project: string, service: string, body: SaveStudioSiteRequest) =>
    api.put(`${appPath(project, service)}/site`, { body, schema: studioAppDetail }),
  /** Has that site show the project's files as they are now. */
  refreshSite: (project: string, service: string) =>
    api.post(`${appPath(project, service)}/refresh`, { schema: studioRefresh }),
  setMembers: (project: string, service: string, body: SetStudioMembersRequest) =>
    api.put(`${appPath(project, service)}/members`, { body, schema: studioMembers }),
  isolate: (project: string, service: string) =>
    api.post(`${appPath(project, service)}/isolate`, { schema: studioIsolated }),
  isolateAll: () => api.post("/studio/isolate", { schema: studioIsolateAll }),
  startPreview: (project: string, service: string) =>
    api.post(`${appPath(project, service)}/preview/start`, { schema: studioPreviewStart }),
  /** Puts the project on pause: its preview and its own agent server stop until someone resumes it. */
  pause: (project: string, service: string) =>
    api.post(`${appPath(project, service)}/pause`, { schema: studioAppDetail }),
  /** Resumes a project on pause: its preview starts again, and its own agent server with it. */
  resume: (project: string, service: string) =>
    api.post(`${appPath(project, service)}/resume`, { schema: studioPreviewStart }),
  /** Brings the project's folder up to date with its repository, when that loses nothing made here. */
  sync: (project: string, service: string, force = false) =>
    api.post(`${appPath(project, service)}/sync`, {
      ...(force ? { query: { force: "true" } } : {}),
      schema: studioSync,
    }),
  link: (project: string, service: string, body: LinkStudioAppRequest) =>
    api.put(appPath(project, service), { body, schema: studioAppDetail }),
  unlink: (project: string, service: string) =>
    api.delete(appPath(project, service), { schema: unlinkedStudioApp }),
  addGithubKey: (body: AddStudioGithubKeyRequest) =>
    api.post("/settings/studio/github-keys", { body, schema: studioGithubKey }),
  replaceGithubKey: (id: string, body: ReplaceStudioGithubKeyRequest) =>
    api.put(`/settings/studio/github-keys/${id}`, { body, schema: studioGithubKey }),
  removeGithubKey: (id: string) =>
    api.delete(`/settings/studio/github-keys/${id}`, { schema: deletedStudioGithubKey }),
  checkGithubKey: (id: string, repository?: string) =>
    api.post(`/settings/studio/github-keys/${id}/check`, {
      ...(repository === undefined ? {} : { query: { repository } }),
      schema: studioGithubKeyCheck,
    }),
  saveModel: (name: string, body: SaveStudioModelRequest) =>
    api.put(`/settings/studio/models/${segment(name)}`, { body, schema: studioModelSetting }),
  checkModel: (name: string, body: CheckStudioModelRequest = {}) =>
    api.post(`/settings/studio/models/${segment(name)}/check`, { body, schema: studioModelCheck }),
  removeModel: (name: string) =>
    api.delete(`/settings/studio/models/${segment(name)}`, { schema: studioModelDone }),
  makeDefaultModel: (name: string) =>
    api.post(`/settings/studio/models/${segment(name)}/default`, { schema: studioModelDone }),
  /** Takes the project out, with what the Studio made for it. Its folder stays. */
  remove: (project: string, service: string, confirm: string) =>
    api.post(`${appPath(project, service)}/remove`, { body: { confirm }, schema: actionEntry }),
  /** Shows an earlier version of the project in its preview. */
  viewVersion: (project: string, service: string, sha: string) =>
    api.post(`${appPath(project, service)}/versions/${sha}/view`, { schema: studioViewingState }),
  /** Brings the project's current version back in its preview. */
  currentVersion: (project: string, service: string) =>
    api.post(`${appPath(project, service)}/versions/current`, { schema: studioViewingState }),
  /** Keeps a file for the next message in the project's folder: where it is, for the message to say. */
  attach: (project: string, service: string, file: File, conversation: string | null) =>
    api.post(`${appPath(project, service)}/attachments`, {
      rawBody: file,
      query: conversation === null ? { name: file.name } : { name: file.name, conversation },
      schema: studioAttachment,
    }),
  start: (project: string, service: string, body: StudioMessageRequest) =>
    api.post(`${appPath(project, service)}/conversations`, { body, schema: studioConversation }),
  send: (project: string, service: string, id: string, body: StudioMessageRequest) =>
    api.post(`${conversationPath(project, service, id)}/messages`, { body, schema: studioConversation }),
  stop: (project: string, service: string, id: string) =>
    api.post(`${conversationPath(project, service, id)}/stop`, { schema: studioConversation }),
  createLink: (project: string, service: string, body: CreateStudioGuestLinkRequest) =>
    api.post(`${appPath(project, service)}/links`, { body, schema: createdStudioGuestLink }),
  /** Takes a link back; with `withRemarks`, what was written through it goes too. */
  removeLink: (project: string, service: string, id: string, withRemarks = false) =>
    api.delete(`${appPath(project, service)}/links/${id}`, {
      query: withRemarks ? { remarks: "delete" } : {},
      schema: deletedStudioGuestLink,
    }),
  updateRemark: (project: string, service: string, id: string, body: UpdateStudioRemarkRequest) =>
    api.patch(`${appPath(project, service)}/remarks/${id}`, { body, schema: studioRemark }),
  deleteRemark: (project: string, service: string, id: string) =>
    api.delete(`${appPath(project, service)}/remarks/${id}`, { schema: deletedStudioRemark }),
  events: (project: string, service: string, id: string, after: string | null, signal?: AbortSignal) =>
    api.get(`${conversationPath(project, service, id)}/events`, {
      query: after === null ? {} : { after },
      schema: studioEventPage,
      signal,
    }),
};
