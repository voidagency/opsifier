import { createRoute, z } from "@hono/zod-openapi";
import {
  actionEntry,
  addStudioGithubKeyRequest,
  addStudioProjectRequest,
  checkStudioGithubKeyQuery,
  checkStudioModelRequest,
  createdStudioGuestLink,
  createStudioGuestLinkRequest,
  deletedStudioGithubKey,
  deletedStudioGuestLink,
  deletedStudioRemark,
  deleteStudioGuestLinkQuery,
  destroyRequest,
  linkStudioAppRequest,
  lookAtRepositoryRequest,
  openStudioPreviewRequest,
  replaceStudioGithubKeyRequest,
  saveStudioModelRequest,
  saveStudioSetupRequest,
  saveStudioSiteRequest,
  servicePath,
  setStudioMembersRequest,
  studioAppDetail,
  studioAttachment,
  studioAttachmentQuery,
  studioCheck,
  studioConversation,
  studioConversationPath,
  studioEventPage,
  studioEventsQuery,
  studioGithubKey,
  studioGithubKeyCheck,
  studioGithubKeyList,
  studioGithubKeyPath,
  studioGuestLinkList,
  studioGuestLinkPath,
  studioIsolateAll,
  studioIsolated,
  studioLook,
  studioMembers,
  studioMessageRequest,
  studioModelCheck,
  studioModelDone,
  studioModelPath,
  studioModelSetting,
  studioModelSettingList,
  studioModels,
  studioOverview,
  studioPreviewOpening,
  studioPreviewStart,
  studioRefresh,
  studioRemark,
  studioRemarkList,
  studioRemarkPath,
  studioSettings,
  studioSync,
  studioSyncQuery,
  studioVersionPath,
  studioVersions,
  studioViewingState,
  unlinkedStudioApp,
  updateStudioRemarkRequest,
} from "@opsifier/contract";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { toActionEntry } from "../../core/actions";
import { requirePrincipal, requireSessionPrincipal } from "../../core/auth";
import type { AppDeps, Feature } from "../../core/context";
import { conflict } from "../../core/errors";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { requestAccess } from "../access/guard";
import { getPanelDomainSettings } from "../server/settings";
import { primaryUrl } from "../service-tabs/domains/service";
import { needsTwoFactorSetup } from "../two-factor-policy/service";
import { GIT_RELAY_PREFIX, startIdleAgentSweeper } from "./agents";
import {
  addGithubKey,
  checkGithubKey,
  listGithubKeys,
  removeGithubKey,
  replaceGithubKey,
} from "./github-keys";
import { linkGonePage, registerGuestPages } from "./guest-pages";
import { isolateAllStudioApps, isolateStudioApp } from "./isolate";
import {
  checkStudioModel,
  listStudioModelSettings,
  removeStudioModel,
  saveStudioModel,
  setDefaultStudioModel,
} from "./model-settings";
import { pauseStudioProject, resumeStudioProject } from "./pause";
import { refreshPreviewDockerfiles } from "./preview";
import { addStudioProject, lookAtRepository } from "./projects";
import { isRelayPath, relayGit } from "./relay";
import {
  createGuestLink,
  deleteRemark,
  GUEST_COOKIE,
  listGuestLinks,
  listRemarks,
  liveGuestLink,
  remarkScreenshot,
  removeGuestLink,
  updateRemark,
} from "./remarks";
import { removeStudioProject } from "./remove";
import {
  attachStudioFile,
  checkStudioAgent,
  getStudioApp,
  getStudioEvents,
  getStudioMembers,
  getStudioModels,
  getStudioOverview,
  getStudioSettings,
  linkStudioApp,
  requireLinked,
  saveStudioSettings,
  sendStudioMessage,
  setStudioMembers,
  startStudioConversation,
  startStudioPreview,
  stopStudioConversation,
  unlinkStudioApp,
} from "./service";
import { saveStudioSetup } from "./setup";
import {
  mayOpenPreview,
  PREVIEW_COOKIE,
  PreviewSignIn,
  previewAppOfHost,
  previewOpening,
  previewPage,
  SIGNIN_CHECK_PATH,
  SIGNIN_RETURN_PATH,
  safeReturnPath,
} from "./signin";
import {
  finishReleasingLater,
  refreshOnceDeployed,
  refreshStudioSite,
  releaseSites,
  saveStudioSite,
  startReleasingSites,
} from "./site";
import { syncBeforeStart, syncStudioProject } from "./sync";
import { startFollowingTurns } from "./turns";
import { listStudioVersions, showCurrentVersion, viewStudioVersion } from "./versions";

const tags = ["Studio"];
const SETTINGS = "/api/v1/settings/studio";
const APP = "/api/v1/projects/{project}/services/{service}/studio";
const CONVERSATION = `${APP}/conversations/{conversation}`;

const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const refused = errorResponse("Not allowed: this is for the server's administrators.");
const missing = errorResponse("No such service, Studio link or conversation.");
const blocked = errorResponse(
  "The Studio is turned off, has no agent server, or the agent server's service is not running.",
);
const unreachable = errorResponse("The agent server could not be reached, or refused the panel's key.");

const getSettingsRoute = createRoute({
  method: "get",
  path: SETTINGS,
  tags,
  responses: {
    200: jsonResponse(studioSettings, "Whether the Studio is on, and its agent server."),
    401: denied,
    403: refused,
  },
});

const saveSettingsRoute = createRoute({
  method: "put",
  path: SETTINGS,
  tags,
  description:
    "Turns the Studio on or off and names the service that runs its OpenHands agent server. The panel reaches that server from inside the service's container, where it also reads its key.",
  request: { body: jsonBody(studioSettings) },
  responses: { 200: jsonResponse(studioSettings, "The settings."), 400: invalid, 401: denied, 403: refused },
});

const checkRoute = createRoute({
  method: "post",
  path: `${SETTINGS}/check`,
  tags,
  description: "Reaches the agent server as every Studio request does, and says what stood in the way.",
  responses: { 200: jsonResponse(studioCheck, "What the check found."), 401: denied, 403: refused },
});

const GITHUB_KEYS = `${SETTINGS}/github-keys`;
const keyPath = studioGithubKeyPath;

const githubKeysRoute = createRoute({
  method: "get",
  path: GITHUB_KEYS,
  tags,
  description:
    "The Studio's keys to the Git hosts, GitHub's and any other's: each opens an account, a group or one repository. Their tokens are never sent back.",
  responses: { 200: jsonResponse(studioGithubKeyList, "The keys."), 401: denied, 403: refused },
});

const addGithubKeyRoute = createRoute({
  method: "post",
  path: GITHUB_KEYS,
  tags,
  description:
    "Adds a token for the repositories of one account or group, or for one repository, at GitHub or any other Git host. The panel uses it to copy a project whose repository it opens, the one that opens the least when several do, and to pass its agent's git on to the host. It is sealed and never sent back.",
  request: { body: jsonBody(addStudioGithubKeyRequest) },
  responses: {
    201: jsonResponse(studioGithubKey, "The key."),
    400: invalid,
    401: denied,
    403: refused,
    409: blocked,
  },
});

const replaceGithubKeyRoute = createRoute({
  method: "put",
  path: `${GITHUB_KEYS}/{key}`,
  tags,
  description: "Gives a key a new token, that opens the same repositories.",
  request: { params: keyPath, body: jsonBody(replaceStudioGithubKeyRequest) },
  responses: {
    200: jsonResponse(studioGithubKey, "The key."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
  },
});

const removeGithubKeyRoute = createRoute({
  method: "delete",
  path: `${GITHUB_KEYS}/{key}`,
  tags,
  description:
    "Removes a key. Repositories on GitHub fall back on the agent server's GITHUB_TOKEN secret, when it reaches them.",
  request: { params: keyPath },
  responses: {
    200: jsonResponse(deletedStudioGithubKey, "Removed."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
  },
});

const checkGithubKeyRoute = createRoute({
  method: "post",
  path: `${GITHUB_KEYS}/{key}/check`,
  tags,
  description:
    "Asks the key's host about its token. GitHub says whose it is, when it expires, and how many private repositories of the owner it reads. Any other host only answers for a repository, the one named or one the panel knows the key opens: whether the token reads it, and whether it may send it changes. Nothing is written.",
  request: { params: keyPath, query: checkStudioGithubKeyQuery },
  responses: {
    200: jsonResponse(studioGithubKeyCheck, "What the host said."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: errorResponse("This host says nothing of a token alone, and no repository is named or known."),
  },
});

const MODELS = `${SETTINGS}/models`;
const noModel = errorResponse("The agent server has no such model.");
const modelRefused = errorResponse(
  "The Studio is off or the agent server's service is not running, or the agent server refused the change: an agent profile works with the model, or the model's key or address comes from a provider connection.",
);

const modelSettingsRoute = createRoute({
  method: "get",
  path: MODELS,
  tags,
  description:
    "The agent server's models as the Studio works with them, managed here instead of in the agent server's own interface: name, model, address, limits, which one conversations start with, and whether each has a key, never the key itself.",
  responses: {
    200: jsonResponse(studioModelSettingList, "The models."),
    401: denied,
    403: refused,
    409: blocked,
    503: unreachable,
  },
});

const saveModelRoute = createRoute({
  method: "put",
  path: `${MODELS}/{model}`,
  tags,
  description:
    "Adds a model to the agent server, or changes one. The key travels once, to the agent server, which keeps it encrypted: left out, a model keeps its key. The settings the panel does not show stay as they were. A project with an agent server of its own gets the change at its next conversation.",
  request: { params: studioModelPath, body: jsonBody(saveStudioModelRequest) },
  responses: {
    200: jsonResponse(studioModelSetting, "The model, as the agent server saved it."),
    400: invalid,
    401: denied,
    403: refused,
    404: noModel,
    409: modelRefused,
    503: unreachable,
  },
});

const checkModelRoute = createRoute({
  method: "post",
  path: `${MODELS}/{model}/check`,
  tags,
  description:
    "Asks the model for one word, through the agent server, with the settings the body changes: before they are saved, or, with an empty body, as the model is. Slow answers and rate limits pass, since they say nothing of the settings.",
  request: { params: studioModelPath, body: jsonBody(checkStudioModelRequest) },
  responses: {
    200: jsonResponse(studioModelCheck, "What the model answered."),
    400: invalid,
    401: denied,
    403: refused,
    404: noModel,
    409: modelRefused,
    503: unreachable,
  },
});

const removeModelRoute = createRoute({
  method: "delete",
  path: `${MODELS}/{model}`,
  tags,
  description:
    "Removes a model from the agent server. The agent server refuses while one of its agent profiles works with it.",
  request: { params: studioModelPath },
  responses: {
    200: jsonResponse(studioModelDone, "Removed."),
    400: invalid,
    401: denied,
    403: refused,
    409: modelRefused,
    503: unreachable,
  },
});

const defaultModelRoute = createRoute({
  method: "post",
  path: `${MODELS}/{model}/default`,
  tags,
  description:
    "Makes the model the one Studio conversations start with when nobody chooses another: the agent server's active model.",
  request: { params: studioModelPath },
  responses: {
    200: jsonResponse(studioModelDone, "The model conversations start with."),
    400: invalid,
    401: denied,
    403: refused,
    404: noModel,
    409: modelRefused,
    503: unreachable,
  },
});

const modelsRoute = createRoute({
  method: "get",
  path: "/api/v1/studio/models",
  tags,
  description:
    "The agent server's model profiles, each with whether what it is sent stays on private addresses, and the one a conversation starts with when none is chosen.",
  responses: {
    200: jsonResponse(studioModels, "The model profiles."),
    401: denied,
    403: refused,
    409: blocked,
    503: unreachable,
  },
});

const overviewRoute = createRoute({
  method: "get",
  path: "/api/v1/studio",
  tags,
  responses: {
    200: jsonResponse(studioOverview, "The linked services, with their previews."),
    401: denied,
    403: refused,
  },
});

const lookRoute = createRoute({
  method: "post",
  path: "/api/v1/studio/projects/look",
  tags,
  description:
    "What a Git repository holds that a Studio preview can run, before it is added: the development servers found in " +
    "its `package.json` files, each with its folder, what it is made with and the settings to add the project with, " +
    "the most likely first. It is read with the same key as when it is added, from a copy that is thrown away at once.",
  request: { body: jsonBody(lookAtRepositoryRequest) },
  responses: {
    200: jsonResponse(studioLook, "The repository, and the servers found in it."),
    400: invalid,
    401: denied,
    403: refused,
    409: blocked,
    422: errorResponse(
      "The repository's host did not let the Studio read it or send it changes, or it has no such branch.",
    ),
    502: errorResponse("It could not be read."),
    503: errorResponse("The agent server could not be reached."),
  },
});

const addProjectRoute = createRoute({
  method: "post",
  path: "/api/v1/studio/projects",
  tags,
  description:
    "Adds a project to the Studio from its Git repository: copies it into the projects folder from inside the agent " +
    "server's container, with the Studio's key for the repository when each project has an agent server of its own, or " +
    "else, for GitHub, the agent server's GITHUB_TOKEN secret, makes its preview, links the two, and starts the " +
    "preview's first deployment. With `pushTo`, the project works on a branch of its own, and the panel passes on no " +
    "push to any other: a repository that goes online at each push is safe from it. Its preview runs Vite at the " +
    "repository's root, or the development server that `setup` says. No token is written, printed or sent back.",
  request: { body: jsonBody(addStudioProjectRequest) },
  responses: {
    201: jsonResponse(studioAppDetail, "The project, linked to the Studio."),
    400: invalid,
    401: denied,
    403: errorResponse("A folder of the server takes an administrator."),
    409: blocked,
    422: errorResponse(
      "The repository's host did not let the Studio read it or send it changes, it has no such branch or folder, or `setup` is needed to say what its preview runs.",
    ),
    502: errorResponse("The copy failed."),
    503: errorResponse("The agent server could not be reached."),
  },
});

const membersRoute = createRoute({
  method: "get",
  path: `${APP}/members`,
  tags,
  description: "The accounts the Studio project is shared with. Only the server's administrators see it.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(studioMembers, "The accounts, by e-mail."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
  },
});

const setMembersRoute = createRoute({
  method: "put",
  path: `${APP}/members`,
  tags,
  description:
    "Shares the Studio project with exactly these accounts. Each reaches the project's conversations and its preview, and nothing else of the server.",
  request: { params: servicePath, body: jsonBody(setStudioMembersRequest) },
  responses: {
    200: jsonResponse(studioMembers, "The accounts it is now shared with."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
  },
});

const setupRoute = createRoute({
  method: "put",
  path: `${APP}/setup`,
  tags,
  description:
    "Changes what the project's preview runs: the folder, the version of Node, what installs the packages, the command, its port and the name the site is asked by. " +
    "Only for a preview the Studio made, of a project with an agent server of its own. The project's own variables stay, and the preview is deployed again at once.",
  request: { params: servicePath, body: jsonBody(saveStudioSetupRequest) },
  responses: {
    200: jsonResponse(studioAppDetail, "The project, whose preview is being deployed."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: errorResponse(
      "The project is on pause or on the shared agent server, its preview was not made by the Studio or was changed by hand, or that port is taken.",
    ),
    422: errorResponse("The project's folder has no such folder."),
    503: errorResponse("The agent server could not be reached."),
  },
});

const siteRoute = createRoute({
  method: "put",
  path: `${APP}/site`,
  tags,
  description:
    "Changes what a project's site reads from it, for a project that shows a site of a copied project: the folders and where they go there, " +
    "the service of the copy it is seen through, the name it is asked by, and the line that makes a change show. " +
    "The site is deployed again at once when it runs, and takes it at its next deployment when it does not.",
  request: { params: servicePath, body: jsonBody(saveStudioSiteRequest) },
  responses: {
    200: jsonResponse(studioAppDetail, "The project, whose site is being deployed."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: errorResponse(
      "The project shows no site or is on pause, its site is gone, or it keeps files of its own where a folder would go.",
    ),
    422: errorResponse("The project's folder has no such folder."),
    503: errorResponse("The agent server could not be reached."),
  },
});

const refreshRoute = createRoute({
  method: "post",
  path: `${APP}/refresh`,
  tags,
  description:
    "Has the project's changes show on its site, for a project that shows a site of a copied project: runs the line it was given for that " +
    "in the site's container, such as the one that clears its caches, and says what it printed. The site first starts again when one of the " +
    "project's folders was taken away and made again since it started.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(studioRefresh, "How the line ended, and the end of what it printed."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: errorResponse("The project shows no site, or its site does not run or is gone."),
  },
});

const isolateRoute = createRoute({
  method: "post",
  path: `${APP}/isolate`,
  tags,
  description:
    "Gives the project an agent server of its own: an Opsifier project of its own, `studio-<folder>`, with a preview on the same folder and an agent server copied from the Studio's, which sees that folder only and reaches GitHub through the panel. " +
    "The project's link, conversations and accounts move to the new preview; the old preview stays where it is. Nothing is deployed until the project is opened.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(studioIsolated, "Where the project's preview is now."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: errorResponse(
      "Each project does not get its own agent server, the project has one already, or its folder is not a GitHub copy inside the projects folder.",
    ),
    503: unreachable,
  },
});

const isolateAllRoute = createRoute({
  method: "post",
  path: "/api/v1/studio/isolate",
  tags,
  description:
    "Gives every project still on the shared agent server an agent server of its own, one after the other.",
  responses: {
    200: jsonResponse(studioIsolateAll, "The projects moved, and those that could not be."),
    401: denied,
    403: refused,
    409: blocked,
  },
});

const startPreviewRoute = createRoute({
  method: "post",
  path: `${APP}/preview/start`,
  tags,
  description:
    "Starts the project's preview, for anyone the project is shared with. One whose template the panel has changed " +
    "since its image was built is deployed instead. A preview that runs already is left as it is.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(studioPreviewStart, "Whether a start was asked for."),
    400: invalid,
    401: denied,
    404: missing,
    409: blocked,
  },
});

const openPreviewRoute = createRoute({
  method: "post",
  path: `${APP}/preview/open`,
  tags,
  description:
    "An address that opens the project's preview for the person who asks, from a window that holds none of " +
    "the panel's cookies, as the phone app's. With the previews behind the panel's sign-in, it carries a code " +
    "for that account and this preview alone, good once and for a minute. For a person, never an API key.",
  request: { params: servicePath, body: jsonBody(openStudioPreviewRequest) },
  responses: {
    200: jsonResponse(studioPreviewOpening, "Where to open it."),
    400: invalid,
    401: denied,
    403: errorResponse("An API key asked: only a person signed in opens a preview."),
    404: missing,
    409: errorResponse("The preview has no address yet."),
  },
});

const syncRoute = createRoute({
  method: "post",
  path: `${APP}/sync`,
  tags,
  description:
    "Brings the project's folder up to date with its branch on GitHub, for anyone the project is shared with: " +
    "only a fast-forward, which never overwrites a file made here. The Studio asks for it when a project opens, " +
    "and before its preview starts; an answer of the last seconds is given again unless `force` is true.",
  request: { params: servicePath, query: studioSyncQuery },
  responses: {
    200: jsonResponse(studioSync, "What GitHub had, and what the folder took from it."),
    400: invalid,
    401: denied,
    404: missing,
    409: blocked,
  },
});

const appRoute = createRoute({
  method: "get",
  path: APP,
  tags,
  request: { params: servicePath },
  responses: {
    200: jsonResponse(studioAppDetail, "The linked service and its conversations, most recent first."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
  },
});

const linkRoute = createRoute({
  method: "put",
  path: APP,
  tags,
  description:
    "Links a service whose container shows the project's live preview to the Studio, with the project's folder as the agent server sees it.",
  request: { params: servicePath, body: jsonBody(linkStudioAppRequest) },
  responses: {
    200: jsonResponse(studioAppDetail, "The link."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: blocked,
  },
});

const removeRoute = createRoute({
  method: "post",
  path: `${APP}/remove`,
  tags,
  description:
    "Takes the project out of the Studio, with its conversations and shares, and deletes what the Studio made for it: " +
    "its own agent server, its preview, and the Opsifier project that held them. A preview the Studio did not make stays, " +
    "and so does the project's folder: adding the same repository again reuses it. Confirmed by the project's name.",
  request: { params: servicePath, body: jsonBody(destroyRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action that is doing the work."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: blocked,
  },
});

const unlinkRoute = createRoute({
  method: "delete",
  path: APP,
  tags,
  description:
    "Takes the service out of the Studio. Its preview, its folder and the agent server's conversations stay.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(unlinkedStudioApp, "Unlinked."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
  },
});

const startRoute = createRoute({
  method: "post",
  path: `${APP}/conversations`,
  tags,
  description: "Starts a conversation on the project's folder with its first message.",
  request: { params: servicePath, body: jsonBody(studioMessageRequest) },
  responses: {
    201: jsonResponse(studioConversation, "The conversation. The agent is already at work."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: blocked,
    503: unreachable,
  },
});

const eventsRoute = createRoute({
  method: "get",
  path: `${CONVERSATION}/events`,
  tags,
  request: { params: studioConversationPath, query: studioEventsQuery },
  responses: {
    200: jsonResponse(studioEventPage, "What happened after `after`, oldest first."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: blocked,
    503: unreachable,
  },
});

const VERSIONS = `${APP}/versions`;

const versionsRoute = createRoute({
  method: "get",
  path: VERSIONS,
  tags,
  description:
    "The project's versions, the commits of its folder's branch, the newest first, and the earlier one shown in " +
    "the preview, if any. A project's own agent server that sleeps is not started for it: `asleep` says so.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(studioVersions, "The versions."),
    401: denied,
    403: refused,
    404: missing,
    409: blocked,
    503: unreachable,
  },
});

const viewVersionRoute = createRoute({
  method: "post",
  path: `${VERSIONS}/{sha}/view`,
  tags,
  description:
    "Shows an earlier version in the project's preview, by checking its commit out in the project's folder. " +
    "Refused while the agent is at work or while changes are not saved yet; no message reaches the agent " +
    "until the current version is back.",
  request: { params: studioVersionPath },
  responses: {
    200: jsonResponse(studioViewingState, "The version shown."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: blocked,
    503: unreachable,
  },
});

const currentVersionRoute = createRoute({
  method: "post",
  path: `${VERSIONS}/current`,
  tags,
  description: "Brings the project's current version back in its preview.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(studioViewingState, "The current version is shown."),
    401: denied,
    403: refused,
    404: missing,
    409: blocked,
    503: unreachable,
  },
});

const pauseRoute = createRoute({
  method: "post",
  path: `${APP}/pause`,
  tags,
  description:
    "Puts the project on pause, for an administrator: its preview and its own agent server stop, and nothing " +
    "wakes them, opening the project included, until someone resumes it. Refused while its agent is at work.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(studioAppDetail, "The project, on pause."),
    401: denied,
    403: refused,
    404: missing,
    409: blocked,
  },
});

const resumeRoute = createRoute({
  method: "post",
  path: `${APP}/resume`,
  tags,
  description:
    "Resumes a project on pause, for anyone the project is shared with: its preview starts again, from what is " +
    "on GitHub, and its own agent server with it.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(studioPreviewStart, "Whether a start was asked for."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: blocked,
  },
});

const attachmentRoute = createRoute({
  method: "post",
  path: `${APP}/attachments`,
  tags,
  description:
    "Keeps a file a person attaches to a message in the project's folder, under `.git/opsifier-attachments/`, " +
    "where git does not track it, in a folder of its own with a random name: a PDF, Word, Excel, PowerPoint, CSV or text " +
    "file of at most 10 MB, sent as the request's body. The message then says where it is. A project's own agent " +
    "server that sleeps is started, and the answer is then 409 `studio_agent_starting`: send the file again in a moment. " +
    "With `conversation`, the file goes to the agent server that conversation runs on.",
  request: {
    params: servicePath,
    query: studioAttachmentQuery,
    body: {
      required: true,
      content: {
        "application/octet-stream": { schema: z.string().openapi({ type: "string", format: "binary" }) },
      },
    },
  },
  responses: {
    201: jsonResponse(studioAttachment, "Kept in the project's folder."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    408: errorResponse("The file stopped arriving."),
    409: blocked,
    413: errorResponse("The file is larger than 10 MB."),
    429: errorResponse("Other files are being saved: send this one again in a moment."),
    503: unreachable,
  },
});

const messageRoute = createRoute({
  method: "post",
  path: `${CONVERSATION}/messages`,
  tags,
  description: "Sends the agent a message, and sets it to work if it was not.",
  request: { params: studioConversationPath, body: jsonBody(studioMessageRequest) },
  responses: {
    200: jsonResponse(studioConversation, "The conversation."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: blocked,
    503: unreachable,
  },
});

const stopRoute = createRoute({
  method: "post",
  path: `${CONVERSATION}/stop`,
  tags,
  description:
    "Stops the agent at once, cancelling the model's answer under way. A new message sets it to work again.",
  request: { params: studioConversationPath },
  responses: {
    200: jsonResponse(studioConversation, "The conversation."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: blocked,
    503: unreachable,
  },
});

const LINKS = `${APP}/links`;
const REMARKS = `${APP}/remarks`;

const linksRoute = createRoute({
  method: "get",
  path: LINKS,
  tags,
  description:
    "The project's links for clients, live or expired, the most recent first. Their addresses are never sent again.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(studioGuestLinkList, "The links."),
    400: invalid,
    401: denied,
    404: missing,
  },
});

const createLinkRoute = createRoute({
  method: "post",
  path: LINKS,
  tags,
  description:
    "Makes a link that opens the project's preview to someone without an account, a client most often, who can leave remarks on its pages. " +
    "Anyone the project is shared with may make one. The link's address is in this answer only: the panel keeps the hash of its secret.",
  request: { params: servicePath, body: jsonBody(createStudioGuestLinkRequest) },
  responses: {
    201: jsonResponse(createdStudioGuestLink, "The link, with its address."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: errorResponse("The preview has no address yet."),
  },
});

const removeLinkRoute = createRoute({
  method: "delete",
  path: `${LINKS}/{link}`,
  tags,
  description:
    "Takes a link back: whoever opened it is let in no more, within half a minute. What they wrote stays, unless `remarks=delete`.",
  request: { params: studioGuestLinkPath, query: deleteStudioGuestLinkQuery },
  responses: {
    200: jsonResponse(deletedStudioGuestLink, "Taken back."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
  },
});

const remarksRoute = createRoute({
  method: "get",
  path: REMARKS,
  tags,
  description: "The remarks left on the project's preview, the most recent first.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(studioRemarkList, "The remarks."),
    400: invalid,
    401: denied,
    404: missing,
  },
});

const updateRemarkRoute = createRoute({
  method: "patch",
  path: `${REMARKS}/{remark}`,
  tags,
  description:
    "Hands a remark to the agent, marks it dealt with, or back to be dealt with. Its writer sees which on the preview.",
  request: { params: studioRemarkPath, body: jsonBody(updateStudioRemarkRequest) },
  responses: {
    200: jsonResponse(studioRemark, "The remark."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
  },
});

const remarkScreenshotRoute = createRoute({
  method: "get",
  path: `${REMARKS}/{remark}/screenshot`,
  tags,
  description:
    "The screenshot a remark came with: the window its writer saw, with the element outlined and the pin drawn. A JPEG, PNG or WebP image, as its first bytes say.",
  request: { params: studioRemarkPath },
  responses: {
    200: {
      description: "The image.",
      content: Object.fromEntries(
        ["image/jpeg", "image/png", "image/webp"].map((type) => [
          type,
          { schema: z.string().openapi({ type: "string", format: "binary" }) },
        ]),
      ),
    },
    400: invalid,
    401: denied,
    404: missing,
  },
});

const deleteRemarkRoute = createRoute({
  method: "delete",
  path: `${REMARKS}/{remark}`,
  tags,
  description: "Deletes a remark, for the preview's pins and the Studio alike.",
  request: { params: studioRemarkPath },
  responses: {
    200: jsonResponse(deletedStudioRemark, "Deleted."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
  },
});

const target = (params: { project: string; service: string }) => ({
  projectName: params.project,
  serviceName: params.service,
});

/** The person behind the request, including whoever owns an API key. */
const actorOf = (principal: ReturnType<typeof requirePrincipal>) => principal.user.email;

/** On the panel: where a browser comes to be given a code for a preview. */
const PREVIEW_SIGNIN_HOP = "/api/v1/studio/preview-signin";

const NOT_A_PREVIEW = previewPage(
  "Aperçu introuvable · Preview not found",
  "Cette adresse n'est pas celle d'un aperçu du Studio. This address is not a Studio preview's.",
);
const NOT_SHARED = previewPage(
  "Aperçu non partagé · Preview not shared",
  "Ce projet n'est pas partagé avec votre compte : demandez-le à un administrateur. This project is not shared with your account: ask an administrator.",
);
const EXPIRED = previewPage(
  "Lien expiré · Link expired",
  "Rechargez la page de l'aperçu pour vous connecter de nouveau. Reload the preview to sign in again.",
);

/** Each panel's own, by its dependencies: a second panel in the same process, as in tests, stops only its own. */
const sweepers = new WeakMap<AppDeps, () => void>();

/** A file attached to a message comes as the body of its own request. */
const isAttachmentPath = (path: string): boolean =>
  /^\/api\/v1\/projects\/[^/]+\/services\/[^/]+\/studio\/attachments$/.test(path);

export const feature: Feature = {
  // The hop of a preview's sign-in sends someone signed out to the panel's page that signs them in.
  publicPaths: [PREVIEW_SIGNIN_HOP],
  // Each project's agent server signs in to its git relay with its own token, and pushes stream.
  isPublicPath: isRelayPath,
  readsOwnBearer: isRelayPath,
  readsOwnBody: (path) => isRelayPath(path) || isAttachmentPath(path),
  ready(deps) {
    // Never in the way of the panel starting: a preview left as it was still builds what it says.
    try {
      refreshPreviewDockerfiles(deps);
    } catch (error) {
      deps.logger.warn(
        { err: error },
        "Could not bring Studio previews' Dockerfiles to the current template",
      );
    }
    sweepers.get(deps)?.();
    const stops = [
      startIdleAgentSweeper(deps),
      startFollowingTurns(deps),
      startReleasingSites(deps),
      deps.actions.onFinished((action) => refreshOnceDeployed(deps, action)),
    ];
    sweepers.set(deps, () => {
      for (const stop of stops) {
        stop();
      }
    });
  },
  shutdown(deps) {
    sweepers.get(deps)?.();
    sweepers.delete(deps);
  },
  register(app, deps) {
    const signIn = new PreviewSignIn(deps.secrets, deps.now);

    // From a project's own agent server: its git, passed to its repository with the panel's token.
    app.on(["GET", "POST"], `${GIT_RELAY_PREFIX}/*`, (c) => relayGit(deps, c.req.raw, c.req.path));

    // On the panel, from a browser: a code for a preview the person signed in may open, and back to it.
    app.get(PREVIEW_SIGNIN_HOP, (c) => {
      c.header("Cache-Control", "no-store");
      const host = (c.req.query("host") ?? "").toLowerCase();
      const to = safeReturnPath(c.req.query("to"));
      const preview = previewAppOfHost(deps.db, host);
      if (preview === null) {
        return c.html(NOT_A_PREVIEW, 404);
      }
      const principal = c.get("principal");
      if (
        principal === null ||
        principal.kind !== "session" ||
        needsTwoFactorSetup(deps.db, principal.user)
      ) {
        // The panel's own page signs the person in, or has them turn on two-factor sign-in first,
        // then comes back here.
        return c.redirect(`/studio/open-preview?${new URLSearchParams({ host, to })}`, 302);
      }
      if (!mayOpenPreview(deps.db, principal.user.id, preview.serviceId)) {
        return c.html(NOT_SHARED, 403);
      }
      const code = signIn.issueCode(principal.user.id, host);
      const scheme = preview.https ? "https" : "http";
      return c.redirect(`${scheme}://${host}${SIGNIN_RETURN_PATH}?${new URLSearchParams({ code, to })}`, 302);
    });

    // From Traefik, for every request to a preview behind the sign-in: through, or to the panel.
    app.get(SIGNIN_CHECK_PATH, (c) => {
      c.header("Cache-Control", "no-store");
      const host = (c.req.header("x-forwarded-host") ?? "").toLowerCase().replace(/:\d+$/, "");
      const uri = c.req.header("x-forwarded-uri") ?? "/";
      const method = (c.req.header("x-forwarded-method") ?? "GET").toUpperCase();
      const preview = previewAppOfHost(deps.db, host);
      if (preview === null) {
        return c.html(NOT_A_PREVIEW, 403);
      }
      const url = new URL(uri.startsWith("/") ? uri : `/${uri}`, `https://${host}`);
      if (url.pathname === SIGNIN_RETURN_PATH) {
        const userId = signIn.redeemCode(url.searchParams.get("code") ?? "", host);
        if (userId === null || !mayOpenPreview(deps.db, userId, preview.serviceId)) {
          return c.html(EXPIRED, 403);
        }
        const cookie = signIn.cookieFor(userId, host);
        setCookie(c, PREVIEW_COOKIE, cookie.value, {
          path: "/",
          maxAge: cookie.maxAgeSeconds,
          httpOnly: true,
          secure: preview.https,
          sameSite: "Lax",
        });
        // Absolute: Traefik makes a relative address absolute against the panel's own, inside the server.
        const scheme = preview.https ? "https" : "http";
        return c.redirect(
          `${scheme}://${host}${safeReturnPath(url.searchParams.get("to") ?? undefined)}`,
          302,
        );
      }
      const value = getCookie(c, PREVIEW_COOKIE);
      if (value !== undefined) {
        const allowed = signIn.allowed(`${host}|${value}`, () => {
          const userId = signIn.readCookie(value, host);
          return userId !== null && mayOpenPreview(deps.db, userId, preview.serviceId);
        });
        if (allowed) {
          return c.body(null, 200);
        }
      }
      const panel = getPanelDomainSettings(deps).url;
      const page =
        (method === "GET" || method === "HEAD") && (c.req.header("accept") ?? "").includes("text/html");
      // A client's link let them in: theirs until the link expires or is taken back.
      const guest = getCookie(c, GUEST_COOKIE);
      if (guest !== undefined) {
        const allowed = signIn.allowed(
          `${host}|guest|${guest}`,
          () => liveGuestLink(deps, guest, host, preview) !== null,
        );
        if (allowed) {
          return c.body(null, 200);
        }
        // The link is gone, and so goes its cookie: the next page goes through the panel's sign-in.
        deleteCookie(c, GUEST_COOKIE, { path: "/", secure: preview.https });
        if (value === undefined && page) {
          // Said in words for a client, with the way in for someone of the team.
          return c.html(
            linkGonePage(
              panel === null
                ? null
                : `${panel}/api/v1/studio/preview-signin?${new URLSearchParams({ host, to: uri })}`,
            ),
            403,
          );
        }
      }
      // A page someone opens goes through the panel to sign in; anything else is refused.
      if (page && panel !== null) {
        return c.redirect(
          `${panel}/api/v1/studio/preview-signin?${new URLSearchParams({ host, to: uri })}`,
          302,
        );
      }
      return c.text("Sign in to the panel to open this preview.", 401);
    });

    // On a preview's own address: a client's link, and the remarks the inspector shows and writes.
    registerGuestPages(app, deps, signIn);

    app.openapi(getSettingsRoute, (c) => {
      requireSessionPrincipal(c);
      return c.json(getStudioSettings(deps), 200);
    });

    app.openapi(saveSettingsRoute, async (c) => {
      const principal = requireSessionPrincipal(c);
      const saved = await saveStudioSettings(deps, c.req.valid("json"));
      deps.actions.record({
        type: "studio.settings",
        title: saved.enabled ? "Turn the Studio on" : "Turn the Studio off",
        actorEmail: principal.user.email,
      });
      return c.json(saved, 200);
    });

    app.openapi(githubKeysRoute, (c) => c.json({ keys: listGithubKeys(deps) }, 200));
    app.openapi(addGithubKeyRoute, (c) =>
      c.json(addGithubKey(deps, c.req.valid("json"), actorOf(requirePrincipal(c))), 201),
    );
    app.openapi(replaceGithubKeyRoute, (c) =>
      c.json(
        replaceGithubKey(deps, c.req.valid("param").key, c.req.valid("json"), actorOf(requirePrincipal(c))),
        200,
      ),
    );
    app.openapi(removeGithubKeyRoute, (c) =>
      c.json(removeGithubKey(deps, c.req.valid("param").key, actorOf(requirePrincipal(c))), 200),
    );
    app.openapi(checkGithubKeyRoute, async (c) =>
      c.json(await checkGithubKey(deps, c.req.valid("param").key, c.req.valid("query").repository), 200),
    );

    app.openapi(modelSettingsRoute, async (c) => c.json(await listStudioModelSettings(deps), 200));
    app.openapi(saveModelRoute, async (c) =>
      c.json(
        await saveStudioModel(
          deps,
          c.req.valid("param").model,
          c.req.valid("json"),
          actorOf(requirePrincipal(c)),
        ),
        200,
      ),
    );
    app.openapi(checkModelRoute, async (c) =>
      c.json(await checkStudioModel(deps, c.req.valid("param").model, c.req.valid("json")), 200),
    );
    app.openapi(removeModelRoute, async (c) =>
      c.json(await removeStudioModel(deps, c.req.valid("param").model, actorOf(requirePrincipal(c))), 200),
    );
    app.openapi(defaultModelRoute, async (c) =>
      c.json(
        await setDefaultStudioModel(deps, c.req.valid("param").model, actorOf(requirePrincipal(c))),
        200,
      ),
    );

    app.openapi(checkRoute, async (c) => {
      requireSessionPrincipal(c);
      return c.json(await checkStudioAgent(deps), 200);
    });

    app.openapi(overviewRoute, async (c) => {
      const principal = requirePrincipal(c);
      const access = requestAccess(deps, c);
      const everything = access.admin && !access.scoped;
      return c.json(await getStudioOverview(deps, everything ? null : principal.user.id), 200);
    });

    app.openapi(modelsRoute, async (c) => {
      requirePrincipal(c);
      return c.json(await getStudioModels(deps), 200);
    });

    app.openapi(membersRoute, (c) => c.json(getStudioMembers(deps, target(c.req.valid("param"))), 200));

    app.openapi(setMembersRoute, (c) =>
      c.json(
        setStudioMembers(
          deps,
          target(c.req.valid("param")),
          c.req.valid("json").userIds,
          actorOf(requirePrincipal(c)),
        ),
        200,
      ),
    );

    app.openapi(setupRoute, async (c) =>
      c.json(
        await saveStudioSetup(
          deps,
          target(c.req.valid("param")),
          c.req.valid("json").setup,
          requestAccess(deps, c),
          actorOf(requirePrincipal(c)),
        ),
        200,
      ),
    );

    app.openapi(siteRoute, async (c) =>
      c.json(
        await saveStudioSite(
          deps,
          target(c.req.valid("param")),
          c.req.valid("json").site,
          requestAccess(deps, c),
          actorOf(requirePrincipal(c)),
        ),
        200,
      ),
    );

    app.openapi(refreshRoute, async (c) =>
      c.json(await refreshStudioSite(deps, target(c.req.valid("param")), actorOf(requirePrincipal(c))), 200),
    );

    app.openapi(isolateRoute, async (c) => {
      const principal = requirePrincipal(c);
      return c.json(
        await isolateStudioApp(
          deps,
          target(c.req.valid("param")),
          requestAccess(deps, c),
          actorOf(principal),
          principal.user.role === "admin",
        ),
        200,
      );
    });

    app.openapi(isolateAllRoute, async (c) => {
      const principal = requireSessionPrincipal(c);
      return c.json(
        await isolateAllStudioApps(
          deps,
          requestAccess(deps, c),
          actorOf(principal),
          principal.user.role === "admin",
        ),
        200,
      );
    });

    app.openapi(startPreviewRoute, async (c) => {
      const preview = target(c.req.valid("param"));
      const actor = actorOf(requirePrincipal(c));
      // The preview installs its packages from the folder as it starts: from what is on GitHub.
      await syncBeforeStart(deps, preview, actor);
      return c.json(await startStudioPreview(deps, preview, actor), 200);
    });

    app.openapi(openPreviewRoute, (c) => {
      const principal = requireSessionPrincipal(c);
      const preview = target(c.req.valid("param"));
      requireLinked(deps, preview);
      const url = primaryUrl(deps.db, preview);
      if (url === null) {
        throw conflict(
          "studio_preview_no_address",
          "The preview has no address: give its service a domain, then open it.",
        );
      }
      c.header("Cache-Control", "no-store");
      return c.json(
        previewOpening(deps.db, signIn, { ...preview, url }, principal.user.id, c.req.valid("json").path),
        200,
      );
    });

    app.openapi(syncRoute, async (c) =>
      c.json(
        await syncStudioProject(
          deps,
          target(c.req.valid("param")),
          actorOf(requirePrincipal(c)),
          c.req.valid("query").force === "true",
        ),
        200,
      ),
    );

    app.openapi(appRoute, async (c) => c.json(await getStudioApp(deps, target(c.req.valid("param"))), 200));

    app.openapi(lookRoute, async (c) => c.json(await lookAtRepository(deps, c.req.valid("json")), 200));

    app.openapi(addProjectRoute, async (c) => {
      const principal = requirePrincipal(c);
      const added = await addStudioProject(
        deps,
        c.req.valid("json"),
        requestAccess(deps, c),
        actorOf(principal),
        principal.user.role === "admin",
      );
      return c.json(added, 201);
    });

    app.openapi(linkRoute, async (c) => {
      const params = c.req.valid("param");
      const linked = await linkStudioApp(deps, target(params), c.req.valid("json"));
      deps.actions.record({
        type: "studio.link",
        title: `Link ${params.project}/${params.service} to the Studio`,
        ...target(params),
        actorEmail: actorOf(requirePrincipal(c)),
      });
      return c.json(linked, 200);
    });

    app.openapi(removeRoute, async (c) =>
      c.json(
        toActionEntry(
          await removeStudioProject(
            deps,
            target(c.req.valid("param")),
            c.req.valid("json").confirm,
            actorOf(requirePrincipal(c)),
          ),
        ),
        202,
      ),
    );

    app.openapi(unlinkRoute, async (c) => {
      const params = c.req.valid("param");
      const actorEmail = actorOf(requirePrincipal(c));
      const last = requireLinked(deps, target(params)).app.site;
      await unlinkStudioApp(deps, target(params));
      deps.actions.record({
        type: "studio.unlink",
        title: `Take ${params.project}/${params.service} out of the Studio`,
        ...target(params),
        actorEmail,
      });
      finishReleasingLater(deps, releaseSites(deps, { last, actorEmail }));
      return c.json({ project: params.project, service: params.service }, 200);
    });

    app.openapi(startRoute, async (c) => {
      const conversation = await startStudioConversation(
        deps,
        target(c.req.valid("param")),
        c.req.valid("json"),
        actorOf(requirePrincipal(c)),
      );
      return c.json(conversation, 201);
    });

    app.openapi(eventsRoute, async (c) => {
      const params = c.req.valid("param");
      return c.json(
        await getStudioEvents(
          deps,
          target(params),
          params.conversation,
          c.req.valid("query").after,
          actorOf(requirePrincipal(c)),
        ),
        200,
      );
    });

    app.openapi(versionsRoute, async (c) =>
      c.json(await listStudioVersions(deps, target(c.req.valid("param"))), 200),
    );

    app.openapi(viewVersionRoute, async (c) => {
      const params = c.req.valid("param");
      return c.json(
        { viewing: await viewStudioVersion(deps, target(params), params.sha, actorOf(requirePrincipal(c))) },
        200,
      );
    });

    app.openapi(currentVersionRoute, async (c) =>
      c.json(await showCurrentVersion(deps, target(c.req.valid("param")), actorOf(requirePrincipal(c))), 200),
    );

    app.openapi(pauseRoute, async (c) =>
      c.json(await pauseStudioProject(deps, target(c.req.valid("param")), actorOf(requirePrincipal(c))), 200),
    );

    app.openapi(resumeRoute, async (c) =>
      c.json(
        await resumeStudioProject(deps, target(c.req.valid("param")), actorOf(requirePrincipal(c))),
        200,
      ),
    );

    // The file is the body, far larger than the API's general limit, and is counted as it comes in.
    app.openapi(attachmentRoute, async (c) => {
      const length = c.req.header("content-length");
      return c.json(
        await attachStudioFile(
          deps,
          target(c.req.valid("param")),
          c.req.valid("query"),
          c.req.raw.body,
          length === undefined ? undefined : Number(length),
          actorOf(requirePrincipal(c)),
        ),
        201,
      );
    });

    app.openapi(messageRoute, async (c) => {
      const params = c.req.valid("param");
      return c.json(
        await sendStudioMessage(
          deps,
          target(params),
          params.conversation,
          c.req.valid("json"),
          actorOf(requirePrincipal(c)),
        ),
        200,
      );
    });

    app.openapi(stopRoute, async (c) => {
      const params = c.req.valid("param");
      return c.json(await stopStudioConversation(deps, target(params), params.conversation), 200);
    });

    app.openapi(linksRoute, (c) => c.json(listGuestLinks(deps, target(c.req.valid("param"))), 200));

    app.openapi(createLinkRoute, (c) =>
      c.json(
        createGuestLink(
          deps,
          target(c.req.valid("param")),
          c.req.valid("json"),
          actorOf(requirePrincipal(c)),
        ),
        201,
      ),
    );

    app.openapi(removeLinkRoute, (c) => {
      const params = c.req.valid("param");
      return c.json(
        removeGuestLink(
          deps,
          target(params),
          params.link,
          c.req.valid("query").remarks === "delete",
          actorOf(requirePrincipal(c)),
        ),
        200,
      );
    });

    app.openapi(remarksRoute, (c) => c.json(listRemarks(deps, target(c.req.valid("param"))), 200));

    app.openapi(updateRemarkRoute, (c) => {
      const params = c.req.valid("param");
      return c.json(updateRemark(deps, target(params), params.remark, c.req.valid("json")), 200);
    });

    app.openapi(remarkScreenshotRoute, (c) => {
      const params = c.req.valid("param");
      const shot = remarkScreenshot(deps, target(params), params.remark);
      return c.body(new Uint8Array(shot.data), 200, {
        "Content-Type": shot.type,
        "Content-Length": String(shot.data.length),
        "Content-Disposition": `inline; filename="remark-${shot.number}.${shot.type.slice("image/".length)}"`,
      });
    });

    app.openapi(deleteRemarkRoute, (c) => {
      const params = c.req.valid("param");
      return c.json(deleteRemark(deps, target(params), params.remark), 200);
    });
  },
};
