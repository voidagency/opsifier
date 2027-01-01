import type {
  ActionEntry,
  AddStudioProjectRequest,
  CreatedStudioGuestLink,
  CreateStudioGuestLinkRequest,
  DestroyRequest,
  LookAtRepositoryRequest,
  SetStudioMembersRequest,
  StudioAppDetail,
  StudioAttachment,
  StudioConversation,
  StudioEventPage,
  StudioGuestLink,
  StudioGuestLinkList,
  StudioLook,
  StudioMembers,
  StudioMessageRequest,
  StudioModels,
  StudioOverview,
  StudioPreviewOpening,
  StudioRefresh,
  StudioRemark,
  StudioRemarkList,
  StudioSync,
  StudioVersions,
  StudioViewingState,
  UpdateStudioRemarkRequest,
} from "@opsifier/contract";
import type { RouteRef, ServiceRef } from "./api";
import type { RequestOptions } from "./http";

const APP = "/api/v1/projects/{project}/services/{service}/studio";
const CONVERSATION = `${APP}/conversations/{conversation}` as const;

/** The routes of the Studio, listed with the others in `ROUTES`. */
export const STUDIO_ROUTES = {
  studio: { method: "GET", path: "/api/v1/studio" },
  studioModels: { method: "GET", path: "/api/v1/studio/models" },
  lookAtStudioRepository: { method: "POST", path: "/api/v1/studio/projects/look" },
  addStudioProject: { method: "POST", path: "/api/v1/studio/projects" },
  studioApp: { method: "GET", path: APP },
  removeStudioProject: { method: "POST", path: `${APP}/remove` },
  studioMembers: { method: "GET", path: `${APP}/members` },
  setStudioMembers: { method: "PUT", path: `${APP}/members` },
  startStudioPreview: { method: "POST", path: `${APP}/preview/start` },
  openStudioPreview: { method: "POST", path: `${APP}/preview/open` },
  syncStudioProject: { method: "POST", path: `${APP}/sync` },
  refreshStudioSite: { method: "POST", path: `${APP}/refresh` },
  pauseStudioProject: { method: "POST", path: `${APP}/pause` },
  resumeStudioProject: { method: "POST", path: `${APP}/resume` },
  attachStudioFile: { method: "POST", path: `${APP}/attachments` },
  studioVersions: { method: "GET", path: `${APP}/versions` },
  viewStudioVersion: { method: "POST", path: `${APP}/versions/{sha}/view` },
  currentStudioVersion: { method: "POST", path: `${APP}/versions/current` },
  startStudioConversation: { method: "POST", path: `${APP}/conversations` },
  studioEvents: { method: "GET", path: `${CONVERSATION}/events` },
  sendStudioMessage: { method: "POST", path: `${CONVERSATION}/messages` },
  stopStudioConversation: { method: "POST", path: `${CONVERSATION}/stop` },
  studioLinks: { method: "GET", path: `${APP}/links` },
  createStudioLink: { method: "POST", path: `${APP}/links` },
  deleteStudioLink: { method: "DELETE", path: `${APP}/links/{link}` },
  studioRemarks: { method: "GET", path: `${APP}/remarks` },
  updateStudioRemark: { method: "PATCH", path: `${APP}/remarks/{remark}` },
  deleteStudioRemark: { method: "DELETE", path: `${APP}/remarks/{remark}` },
  studioRemarkScreenshot: { method: "GET", path: `${APP}/remarks/{remark}/screenshot` },
} as const satisfies Record<string, RouteRef>;

type Call = <T>(route: RouteRef, params?: Record<string, string>, options?: RequestOptions) => Promise<T>;
type Download = (
  route: RouteRef,
  params: Record<string, string>,
  signal?: AbortSignal,
) => Promise<Uint8Array>;

/** What a preview answered when it was asked to start. */
export interface StudioPreviewStart {
  started: boolean;
  agentStarted: boolean;
}

/** An agent server that sleeps takes this long to wake, and the panel answers once it has the message. */
const MESSAGE_TIMEOUT_MS = 120_000;
/** A file of ten megabytes on a phone's line. */
const ATTACHMENT_TIMEOUT_MS = 5 * 60_000;
/** A site may have to start again first, and its command has its own time. */
const REFRESH_TIMEOUT_MS = 6 * 60_000;

/**
 * The calls of the Studio: its projects, their conversations with the agent, their preview, their
 * versions, their links for clients and their remarks. Open to the server's administrators and to the
 * accounts a project is shared with.
 */
export function studioApi(ask: Call, download: Download) {
  return {
    overview: () => ask<StudioOverview>(STUDIO_ROUTES.studio),
    models: () => ask<StudioModels>(STUDIO_ROUTES.studioModels),
    /** What a repository has that a preview can run, before it is added. */
    look: (request: LookAtRepositoryRequest) =>
      ask<StudioLook>(STUDIO_ROUTES.lookAtStudioRepository, {}, { body: request, timeoutMs: 2 * 60_000 }),
    /** Copies a repository for the agent, which can take a minute, and makes its preview. */
    addProject: (request: AddStudioProjectRequest) =>
      ask<StudioAppDetail>(STUDIO_ROUTES.addStudioProject, {}, { body: request, timeoutMs: 5 * 60_000 }),
    app: (target: ServiceRef) => ask<StudioAppDetail>(STUDIO_ROUTES.studioApp, target),
    /** Takes the project out, with what the Studio made for it. Its folder stays. */
    remove: (target: ServiceRef, confirm: string) =>
      ask<ActionEntry>(STUDIO_ROUTES.removeStudioProject, target, {
        body: { confirm } satisfies DestroyRequest,
      }),
    members: (target: ServiceRef) => ask<StudioMembers>(STUDIO_ROUTES.studioMembers, target),
    /** Shares the project with exactly these accounts. */
    setMembers: (target: ServiceRef, userIds: string[]) =>
      ask<StudioMembers>(STUDIO_ROUTES.setStudioMembers, target, {
        body: { userIds } satisfies SetStudioMembersRequest,
      }),
    startPreview: (target: ServiceRef) => ask<StudioPreviewStart>(STUDIO_ROUTES.startStudioPreview, target),
    /** Where to open the preview from a window without the panel's cookie: good once, for a minute. */
    openPreview: (target: ServiceRef, path = "/") =>
      ask<StudioPreviewOpening>(STUDIO_ROUTES.openStudioPreview, target, { body: { path } }),
    /** Brings the project's folder up to date with its repository, when that loses nothing made here. */
    sync: (target: ServiceRef, force = false) =>
      ask<StudioSync>(STUDIO_ROUTES.syncStudioProject, target, {
        query: force ? { force: "true" } : {},
        timeoutMs: MESSAGE_TIMEOUT_MS,
      }),
    /** Has the site the project shows look at the project's files again: its command empties its caches. */
    refreshSite: (target: ServiceRef) =>
      ask<StudioRefresh>(STUDIO_ROUTES.refreshStudioSite, target, { timeoutMs: REFRESH_TIMEOUT_MS }),
    pause: (target: ServiceRef) =>
      ask<StudioAppDetail>(STUDIO_ROUTES.pauseStudioProject, target, { timeoutMs: MESSAGE_TIMEOUT_MS }),
    resume: (target: ServiceRef) =>
      ask<StudioPreviewStart>(STUDIO_ROUTES.resumeStudioProject, target, { timeoutMs: MESSAGE_TIMEOUT_MS }),
    /** Keeps a file for the next message in the project's folder: the message then says where it is. */
    attach: (target: ServiceRef, file: { name: string; bytes: Uint8Array | Blob }, conversation?: string) =>
      ask<StudioAttachment>(STUDIO_ROUTES.attachStudioFile, target, {
        query: { name: file.name, conversation },
        raw: { body: file.bytes, contentType: "application/octet-stream" },
        timeoutMs: ATTACHMENT_TIMEOUT_MS,
      }),
    versions: (target: ServiceRef) => ask<StudioVersions>(STUDIO_ROUTES.studioVersions, target),
    viewVersion: (target: ServiceRef, sha: string) =>
      ask<StudioViewingState>(STUDIO_ROUTES.viewStudioVersion, { ...target, sha }),
    currentVersion: (target: ServiceRef) =>
      ask<StudioViewingState>(STUDIO_ROUTES.currentStudioVersion, target),
    start: (target: ServiceRef, message: StudioMessageRequest) =>
      ask<StudioConversation>(STUDIO_ROUTES.startStudioConversation, target, {
        body: message,
        timeoutMs: MESSAGE_TIMEOUT_MS,
      }),
    send: (target: ServiceRef, conversation: string, message: StudioMessageRequest) =>
      ask<StudioConversation>(
        STUDIO_ROUTES.sendStudioMessage,
        { ...target, conversation },
        { body: message, timeoutMs: MESSAGE_TIMEOUT_MS },
      ),
    stop: (target: ServiceRef, conversation: string) =>
      ask<StudioConversation>(STUDIO_ROUTES.stopStudioConversation, { ...target, conversation }),
    /** What happened in a conversation after `after`, oldest first. */
    events: (target: ServiceRef, conversation: string, after: string | null, signal?: AbortSignal) =>
      ask<StudioEventPage>(
        STUDIO_ROUTES.studioEvents,
        { ...target, conversation },
        { query: { after: after ?? undefined }, signal },
      ),
    links: (target: ServiceRef) => ask<StudioGuestLinkList>(STUDIO_ROUTES.studioLinks, target),
    /** The address is in this answer alone: the panel never shows it again. */
    createLink: (target: ServiceRef, link: CreateStudioGuestLinkRequest) =>
      ask<CreatedStudioGuestLink>(STUDIO_ROUTES.createStudioLink, target, { body: link }),
    /** Takes a link back; with `withRemarks`, what was written through it goes too. */
    deleteLink: (target: ServiceRef, link: StudioGuestLink["id"], withRemarks = false) =>
      ask<{ id: string }>(
        STUDIO_ROUTES.deleteStudioLink,
        { ...target, link },
        { query: withRemarks ? { remarks: "delete" } : {} },
      ),
    remarks: (target: ServiceRef) => ask<StudioRemarkList>(STUDIO_ROUTES.studioRemarks, target),
    updateRemark: (target: ServiceRef, remark: string, change: UpdateStudioRemarkRequest) =>
      ask<StudioRemark>(STUDIO_ROUTES.updateStudioRemark, { ...target, remark }, { body: change }),
    deleteRemark: (target: ServiceRef, remark: string) =>
      ask<{ id: string }>(STUDIO_ROUTES.deleteStudioRemark, { ...target, remark }),
    /** The screenshot a remark came with, as its bytes. */
    remarkScreenshot: (target: ServiceRef, remark: string, signal?: AbortSignal) =>
      download(STUDIO_ROUTES.studioRemarkScreenshot, { ...target, remark }, signal),
  };
}

/** A Studio project's name: its folder's, the same wherever its preview lives. */
export const studioProjectName = (app: { workspaceDir: string; service: string }): string =>
  app.workspaceDir.split("/").filter(Boolean).at(-1) ?? app.service;
