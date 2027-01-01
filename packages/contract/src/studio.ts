import { z } from "zod";
import { projectName, resourceName } from "./common";
import { envText } from "./env";
import { isBranchName } from "./service-tabs/box-repository";
import { servicePath, serviceStatus } from "./services";
import { studioBranch, studioProjectName } from "./studio-git";
import { studioPlace, studioSetup } from "./studio-setup";
import { studioSite } from "./studio-site";

const absolutePath = z
  .string()
  .max(300)
  .regex(/^\/[^\0\n]*$/, "An absolute path");

/**
 * The service that runs an OpenHands agent server for the Studio, and where the server listens inside
 * that service's container. The panel talks to it from inside the container, so the agent server needs
 * no domain, and its key stays there: it is read from `SESSION_API_KEY`, `OH_SESSION_API_KEYS_0` or
 * `keyFile`, in that order.
 */
export const studioAgent = z.object({
  project: projectName,
  service: resourceName,
  url: z
    .string()
    .max(100)
    .regex(/^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?$/, "An http address on 127.0.0.1 or localhost"),
  keyFile: absolutePath.nullable(),
  /**
   * Where the projects live in the agent server's container, mounted from a folder of the server. A
   * project added to the Studio is copied there, and its preview mounts the same folder. Null leaves
   * adding projects off: a project is then linked by hand.
   */
  projectsDir: absolutePath.nullable().default(null),
});
export type StudioAgent = z.infer<typeof studioAgent>;

/** GET and PUT /api/v1/settings/studio */
export const studioSettings = z.object({
  enabled: z.boolean(),
  agent: studioAgent.nullable(),
  /**
   * The previews ask for the panel's own sign-in, and let in the server's administrators and the
   * accounts each project is shared with, instead of the password the server's gate shares.
   */
  previewSignIn: z.boolean().default(false),
  /**
   * Each project gets an agent server of its own, in an Opsifier project of its own with its preview:
   * it sees its project's folder and nothing else, reaches its preview and no other service, and has
   * no key to its Git host. The service named in `agent` becomes the model each one is copied from: its
   * image, its settings and its models, never its secrets.
   */
  agentPerProject: z.boolean().default(false),
});
export type StudioSettings = z.infer<typeof studioSettings>;

/** POST /api/v1/settings/studio/check: whether the panel reaches the agent server, and with its key. */
export const studioCheck = z.object({
  reachable: z.boolean(),
  version: z.string().nullable(),
  message: z.string().nullable(),
});
export type StudioCheck = z.infer<typeof studioCheck>;

/** What the agent of a conversation is doing. `waiting` is waiting for a confirmation. */
export const studioConversationStatus = z.enum([
  "idle",
  "running",
  "waiting",
  "paused",
  "finished",
  "error",
  "stuck",
  "unknown",
]);
export type StudioConversationStatus = z.infer<typeof studioConversationStatus>;

export const studioConversation = z.object({
  id: z.string(),
  title: z.string().nullable(),
  /** Who started it. */
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /**
   * It ran on the shared agent server, and the project has had its own since: it can be read, and a
   * new conversation goes on with the project's own agent.
   */
  readOnly: z.boolean(),
});
export type StudioConversation = z.infer<typeof studioConversation>;

/**
 * Which agent server works on a project: the one shared by every project, the project's own, or none
 * yet, when each project gets its own and this one is still waiting for it.
 */
export const studioAgentMode = z.enum(["shared", "own", "missing"]);
export type StudioAgentMode = z.infer<typeof studioAgentMode>;

/** A service linked to the Studio: its live preview, and the folder the agent works in. */
/** A version of a Studio project: a commit of its folder's branch. */
export const studioVersion = z.object({
  sha: z.string(),
  /** When it was saved. */
  at: z.iso.datetime(),
  /** Its commit's first line. */
  subject: z.string(),
});
export type StudioVersion = z.infer<typeof studioVersion>;

/** An earlier version shown in the preview in place of the current one, and since when, by whom. */
export const studioViewing = studioVersion.extend({
  since: z.iso.datetime(),
  by: z.string().nullable(),
});
export type StudioViewing = z.infer<typeof studioViewing>;

/** GET .../studio/versions: the folder's versions, the newest first. */
export const studioVersions = z.object({
  versions: z.array(studioVersion),
  /** The project's own agent server sleeps: its folder is read once it wakes, and there is none yet. */
  asleep: z.boolean(),
  viewing: studioViewing.nullable(),
});
export type StudioVersions = z.infer<typeof studioVersions>;

/** When a project was put on pause, and by whom. */
export const studioPause = z.object({ at: z.iso.datetime(), by: z.string().nullable() });
export type StudioPause = z.infer<typeof studioPause>;

/** A project's repository, as the panel passes its agent's changes on to it. */
export const studioProjectRepository = z.object({
  /** Its Git host, such as github.com. */
  host: z.string(),
  /** It in a few words: owner/name on GitHub, its address without https:// elsewhere. */
  label: z.string(),
  url: z.string(),
  /** The only branch the panel lets the agent push to. Null for a project that works on the repository's own. */
  pushesTo: z.string().nullable(),
  /** The branch that one was made from. */
  madeFrom: z.string().nullable(),
  /** Where to ask for that branch to be merged, on the hosts that have a page for it. */
  mergeUrl: z.string().nullable(),
});
export type StudioProjectRepository = z.infer<typeof studioProjectRepository>;

export const studioApp = z.object({
  project: z.string(),
  service: z.string(),
  /** The project's folder, as the agent server sees it. */
  workspaceDir: z.string(),
  previewUrl: z.string().nullable(),
  previewStatus: serviceStatus,
  agentMode: studioAgentMode,
  /** The state of the project's own agent server, when it has one. */
  agentStatus: serviceStatus.nullable(),
  lastConversation: studioConversation.nullable(),
  /** An earlier version shown in the preview: no message goes to the agent until the current one is back. */
  viewing: studioViewing.nullable(),
  /** Put on pause: its preview and its own agent server are stopped until someone resumes it. */
  paused: studioPause.nullable(),
  /** Where its own agent sends its changes. Null on the shared agent server, which knows by itself. */
  repository: studioProjectRepository.nullable(),
  /** What its preview runs. Null for the Studio's own Vite, for a site, and for a service linked by hand. */
  setup: studioSetup.nullable(),
  /** The site its preview shows, when that runs its own image. Null for every other project. */
  site: studioSite.nullable().default(null),
  /** How that site is. Null when there is none, or when its service is gone. */
  siteStatus: serviceStatus.nullable().default(null),
});
export type StudioApp = z.infer<typeof studioApp>;

/** GET /api/v1/studio */
export const studioOverview = z.object({
  enabled: z.boolean(),
  agentConfigured: z.boolean(),
  /** Whether a GitHub project can be added: the Studio knows where projects go. */
  canAddProjects: z.boolean(),
  /** Whether each project works with an agent server of its own. */
  agentPerProject: z.boolean(),
  apps: z.array(studioApp),
});
export type StudioOverview = z.infer<typeof studioOverview>;

/** Where a project and its preview are, once it has an agent server of its own. */
export const studioIsolated = z.object({ project: z.string(), service: z.string() });
export type StudioIsolated = z.infer<typeof studioIsolated>;

/** POST /api/v1/studio/isolate: every project still on the shared agent server gets its own. */
export const studioIsolateAll = z.object({
  isolated: z.array(z.object({ from: studioIsolated, to: studioIsolated })),
  failed: z.array(studioIsolated.extend({ message: z.string() })),
});
export type StudioIsolateAll = z.infer<typeof studioIsolateAll>;

/** GET and PUT /api/v1/projects/{project}/services/{service}/studio */
export const studioAppDetail = studioApp.extend({ conversations: z.array(studioConversation) });
export type StudioAppDetail = z.infer<typeof studioAppDetail>;

export const linkStudioAppRequest = z.object({ workspaceDir: absolutePath });
export type LinkStudioAppRequest = z.infer<typeof linkStudioAppRequest>;

/**
 * POST /api/v1/studio/projects: copies a Git repository into the projects folder, from inside the agent
 * server's container and with the Studio's key for it, makes the project's preview, and links it. A
 * repository elsewhere than on GitHub, and a branch of the project's own, ask for one agent per project.
 */
export const addStudioProjectRequest = z
  .object({
    /**
     * Its address, such as https://bitbucket.org/team/site or git@github.com:owner/name.git, or owner/name
     * for one on GitHub.
     */
    repository: z.string().trim().min(1, "Required").max(300),
    /** The branch to start from. The repository's default branch when left out. */
    branch: studioBranch.optional(),
    /**
     * The project's name, from the repository's when left out: another one lets the Studio have several
     * projects on one repository, each on its branch.
     */
    name: studioProjectName.optional(),
    /**
     * The only branch its agent may push to, made from `branch` when the repository does not have it yet.
     * Null has it work on `branch` itself. Left out: null on GitHub, and `studio/<name>` on any other host.
     */
    pushTo: studioBranch
      .refine((value) => isBranchName(value), "A branch name")
      .nullable()
      .optional(),
    /**
     * What its preview runs, as `look` finds it. Null for the Studio's own Vite, at the repository's root.
     * Left out, the panel looks by itself, and takes what it finds when there is no choice to make.
     */
    setup: studioSetup.nullable().optional(),
    /** The variables its preview starts with, as `NAME=value` lines: what a site needs to find its contents. */
    env: envText.default(""),
    /**
     * The service of a copied project whose place its preview takes: it answers under that service's name and
     * addresses, with its variables, so that the rest of the copy works with it. Its agent server goes next to it.
     * Taking the project out of the Studio deletes that service. Null gives the project an Opsifier project of its
     * own.
     */
    inPlaceOf: studioPlace.nullable().default(null),
    /**
     * A site of a copied project that keeps its own image and reads some of its folders from the repository. Its
     * preview is then a window on that site. It has no `setup`: nothing else runs.
     */
    site: studioSite.nullable().default(null),
  })
  .superRefine(({ inPlaceOf, site, setup, env }, context) => {
    if (site === null) {
      return;
    }
    const refuse = (field: string, message: string) =>
      context.addIssue({ code: "custom", path: [field], message });
    if (inPlaceOf !== null) {
      refuse(
        "inPlaceOf",
        "Its preview takes a service's place, or shows a site that keeps its own: not both",
      );
    }
    if ((setup ?? null) !== null) {
      refuse("setup", "A site runs its own image: there is no development server to set up");
    }
    if (env !== "") {
      refuse("env", "A site has the variables of its own service: change them there");
    }
  });
export type AddStudioProjectRequest = z.input<typeof addStudioProjectRequest>;

/** PUT .../studio/setup: what the project's preview runs from its next start, which follows at once. */
export const saveStudioSetupRequest = z.strictObject({ setup: studioSetup });
export type SaveStudioSetupRequest = z.input<typeof saveStudioSetupRequest>;

/** DELETE .../studio: the service is no longer in the Studio. Its preview and folder stay. */
export const unlinkedStudioApp = z.object({ project: z.string(), service: z.string() });

/** Whether an Opsifier project has the name of those the Studio makes, each for one of its own. */
export const isStudioProjectName = (project: string): boolean => project.startsWith("studio-");

/**
 * What goes with a project that is taken out of the Studio, besides its agent and its conversations: the
 * Opsifier project that was made for it, the service whose place its preview took, or only its window on a
 * site, which stays.
 */
export function goesWithStudioApp({
  site,
  agentMode,
  setup,
  project,
}: Pick<StudioApp, "site" | "agentMode" | "setup" | "project">): "project" | "place" | "window" {
  if (site !== null) {
    return "window";
  }
  return agentMode === "own" && setup !== null && !isStudioProjectName(project) ? "place" : "project";
}

/** Why the site a project shows has nothing to show. Null when it runs or is about to, and without a site. */
export function siteTrouble({
  site,
  siteStatus,
}: Pick<StudioApp, "site" | "siteStatus">): "gone" | "stopped" | "failing" | null {
  if (site === null) {
    return null;
  }
  switch (siteStatus) {
    case null:
      return "gone";
    case "stopped":
    case "undeployed":
      return "stopped";
    case "failing":
      return "failing";
    default:
      return null;
  }
}

/** An account a Studio project is shared with. */
export const studioMember = z.object({ userId: z.string(), email: z.string(), addedAt: z.string() });
export type StudioMember = z.infer<typeof studioMember>;

/** GET and PUT .../studio/members: the accounts the project is shared with, by e-mail. */
export const studioMembers = z.object({ members: z.array(studioMember) });
export type StudioMembers = z.infer<typeof studioMembers>;

/** PUT .../studio/members: shares the project with exactly these accounts. */
export const setStudioMembersRequest = z.object({
  userIds: z.array(z.string().min(1).max(100)).max(200),
});
export type SetStudioMembersRequest = z.infer<typeof setStudioMembersRequest>;

/**
 * POST .../studio/preview/start: whether a start was asked for; false when it runs already. A project
 * with an agent server of its own has it started too.
 */
export const studioPreviewStart = z.object({ started: z.boolean(), agentStarted: z.boolean() });

/** POST .../studio/preview/open: the page of the preview to open, its first one when left out. */
export const openStudioPreviewRequest = z.strictObject({ path: z.string().max(2_000).default("/") });
export type OpenStudioPreviewRequest = z.input<typeof openStudioPreviewRequest>;

/**
 * Where to open a preview from a window that holds none of the panel's cookies, as the phone app's.
 * `signedIn`: the address carries a code for the account that asked, good once and for a minute.
 */
export const studioPreviewOpening = z.object({ url: z.string(), signedIn: z.boolean() });
export type StudioPreviewOpening = z.infer<typeof studioPreviewOpening>;

/**
 * What bringing a project's folder up to date with its branch on GitHub found. `updated` brought
 * changes in. Nothing else changes the folder: `blocked`, when files made here and not saved yet are
 * in the way, ignored ones included; `diverged`, when changes saved here are not on GitHub yet, and
 * GitHub has others, which the agent brings together at its next request; `ahead`, when only the
 * folder has new changes; `deferred`, when the project's agent is at work, and gets GitHub's changes
 * before its next one. `unavailable` could not ask GitHub, and says why.
 */
export const studioSyncState = z.enum([
  "current",
  "updated",
  "blocked",
  "diverged",
  "ahead",
  "deferred",
  "unavailable",
]);
export type StudioSyncState = z.infer<typeof studioSyncState>;

export const studioSyncReason = z.enum([
  // The folder is not a copy of a repository.
  "not_a_copy",
  // The folder is on no branch.
  "detached",
  // Git is at work in the folder, the agent's most likely: it is over in a moment.
  "busy",
  // A merge or a rebase stopped halfway, or git left a lock behind: the agent finishes it.
  "interrupted",
  // The branch is not on GitHub.
  "no_branch",
  // GitHub refused the Studio's access, or does not know the repository.
  "no_access",
  // The project's agent server is starting: the update follows in a moment.
  "agent_starting",
  // The project has no agent server of its own: its folder is left to its agent, which pulls before
  // its changes.
  "no_agent",
  // The agent server does not answer the panel.
  "agent_unavailable",
  "failed",
]);
export type StudioSyncReason = z.infer<typeof studioSyncReason>;

/** POST .../studio/sync?force=true asks GitHub again, rather than reuse an answer of the last seconds. */
export const studioSyncQuery = z.object({ force: z.enum(["true", "false"]).default("false") });

/** POST .../studio/sync. */
export const studioSync = z.object({
  state: studioSyncState,
  branch: z.string().nullable(),
  /** Changes brought in, as commits. */
  pulled: z.number().int().nonnegative(),
  /** Changes on GitHub the folder does not have. */
  behind: z.number().int().nonnegative(),
  /** Changes saved here that GitHub does not have. */
  ahead: z.number().int().nonnegative(),
  /** Files changed here and not saved yet. */
  changed: z.number().int().nonnegative(),
  /** A few of the files in the way of GitHub's changes. */
  blocking: z.array(z.string()),
  /** The changes brought new packages: the preview starts again to install them. */
  previewRestarted: z.boolean(),
  reason: studioSyncReason.nullable(),
});
export type StudioSync = z.infer<typeof studioSync>;

/** An image pasted into a message, sent inline. The panel's request size limit applies to the whole message. */
export const studioImage = z
  .string()
  .max(1_000_000)
  .regex(/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/, "A PNG, JPEG, WebP or GIF image");

/**
 * The files a message can carry besides images, by the ending of their name. The panel keeps each in
 * the project's folder, where git does not track it, and the message says where, for the agent to read.
 */
export const STUDIO_ATTACHMENT_TYPES = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  odt: "application/vnd.oasis.opendocument.text",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
} as const satisfies Record<string, string>;
export type StudioAttachmentExtension = keyof typeof STUDIO_ATTACHMENT_TYPES;

/** The largest file a message can carry. */
export const MAX_STUDIO_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** POST .../studio/attachments: the file's name as the person's computer gives it; the body is the file. */
export const studioAttachmentQuery = z.object({
  name: z.string().min(1).max(255),
  /** The conversation the message goes to; left out for a message that starts one. */
  conversation: z.string().min(1).max(100).optional(),
});

/** A file a person attached to a message, kept in the project's folder. */
export const studioAttachment = z.object({
  /** Where it is, from the project's folder: what the message gives the agent. */
  path: z.string(),
  /** Its name, as kept. */
  name: z.string(),
  size: z.number().int().nonnegative(),
  /** Its media type, from its name, checked against its first bytes. */
  type: z.string(),
});
export type StudioAttachment = z.infer<typeof studioAttachment>;

/** POST .../studio/conversations, which starts one, and .../conversations/{conversation}/messages */
export const studioMessageRequest = z
  .object({
    text: z.string().max(20_000).default(""),
    images: z.array(studioImage).max(4).default([]),
    /**
     * The agent server's model profile the conversation works with, from this message on. Left out, one being
     * started takes the active one, and one under way keeps its own.
     */
    model: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[A-Za-z0-9._-]+$/)
      .optional(),
    /**
     * Who the sender was told reads the message: the outside provider, as `outsideProvider` names it, or null for a
     * private model. The panel sends nothing when another provider would read it. Left out, whichever model the
     * conversation works with does.
     */
    expectedProvider: z.string().min(1).max(300).nullable().optional(),
  })
  .refine((message) => message.text.trim() !== "" || message.images.length > 0, {
    message: "Write a message or add an image",
    path: ["text"],
  });
export type StudioMessageRequest = z.input<typeof studioMessageRequest>;

const eventFields = { id: z.string(), timestamp: z.string() };

/**
 * What a conversation shows: the messages, each action of the agent in a line, and its errors. The
 * agent's own reasoning, the results of its tools and its system prompt are left out.
 */
export const studioEvent = z.discriminatedUnion("kind", [
  z.object({
    ...eventFields,
    kind: z.literal("message"),
    role: z.enum(["user", "agent"]),
    text: z.string(),
    images: z.array(z.string()),
    /** What the agent suggests asking next, taken out of its message's text. */
    suggestions: z.array(z.string()),
  }),
  z.object({
    ...eventFields,
    kind: z.literal("action"),
    tool: z.string(),
    /** What kind of thing the action does, for an interface to say in its own words. */
    verb: z.enum(["command", "read", "edit", "create", "browse", "look", "search", "plan", "other"]),
    /** The agent's own words for it when it gave some, otherwise a plain description. */
    summary: z.string(),
    /** Whether `summary` is the agent's own words. */
    described: z.boolean(),
    /** The command, file or address it acted on. A file inside the project's folder is given from there. */
    detail: z.string().nullable(),
    /** What the agent wrote as it took the step, for the person following along. */
    thought: z.string().nullable(),
    /** The agent's plan, when the step updates it. */
    tasks: z
      .array(z.object({ title: z.string(), status: z.enum(["todo", "in_progress", "done"]) }))
      .nullable(),
  }),
  z.object({ ...eventFields, kind: z.literal("error"), text: z.string() }),
]);
export type StudioEvent = z.infer<typeof studioEvent>;

/**
 * A model the agent works with, and whether what it is sent stays on private addresses, such as a model
 * served on one's own machines, or goes to an outside provider.
 */
export const studioModel = z.object({
  /** The agent server's profile for it, when known. */
  profile: z.string().nullable(),
  name: z.string(),
  host: z.string().nullable(),
  private: z.boolean(),
});
export type StudioModel = z.infer<typeof studioModel>;

/**
 * Who reads what a model is sent, when that leaves private addresses: the provider's host, or the model's name when
 * no address is set for it. Null for a private model.
 */
export const outsideProvider = ({ name, host, private: isPrivate }: StudioModel): string | null =>
  isPrivate ? null : (host ?? name);

/** GET /api/v1/studio/models: the agent server's model profiles, and the one a conversation starts with. */
export const studioModels = z.object({
  active: z.string().nullable(),
  models: z.array(studioModel),
});
export type StudioModels = z.infer<typeof studioModels>;

/** A model's name on the agent server, as its profile there is called: `qwen-35b`. */
export const studioModelName = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
    "Letters, digits, dots, dashes and underscores, starting with a letter or a digit",
  );

export const studioModelPath = z.object({ model: studioModelName });

/**
 * One of the agent server's models, as Settings, Studio manages it: what the agent calls, where, and how
 * long it waits for it. Its key goes in and never comes back: `apiKeySet` says whether it has one.
 */
export const studioModelSetting = z.object({
  name: z.string(),
  /** As LiteLLM names it, provider first: `openai/Qwen/Qwen3.6-35B-A3B` for a server that speaks OpenAI's API. */
  model: z.string().nullable(),
  baseUrl: z.string().nullable(),
  host: z.string().nullable(),
  /** Whether what the model is sent stays on private addresses. */
  private: z.boolean(),
  apiKeySet: z.boolean(),
  /** Seconds the agent waits for each answer. Null waits as long as it takes. */
  timeout: z.number().int().nullable(),
  /** How many times the agent asks again after a call that failed. */
  numRetries: z.number().int().nullable(),
  /** The model's context, in tokens. Null leaves it to what the agent server knows of the model. */
  maxInputTokens: z.number().int().nullable(),
  /** Its key and address come from a provider connection, set in the agent server's own interface. */
  connection: z.boolean(),
  /** The model a conversation starts with when nobody chooses one. */
  default: z.boolean(),
});
export type StudioModelSetting = z.infer<typeof studioModelSetting>;

/** GET /api/v1/settings/studio/models */
export const studioModelSettingList = z.object({ models: z.array(studioModelSetting) });
export type StudioModelSettingList = z.infer<typeof studioModelSettingList>;

const modelBaseUrl = z
  .url("Enter a full URL")
  .max(500, "Must be at most 500 characters")
  .refine((value) => /^https?:\/\//i.test(value), "Must start with http:// or https://");

const modelFields = {
  model: z
    .string()
    .trim()
    .min(1, "Required")
    .max(200, "Must be at most 200 characters")
    .regex(/^\S+$/, "A model name has no spaces"),
  /** Left out, the model keeps its address. Null: the provider's own. */
  baseUrl: modelBaseUrl.nullable().optional(),
  /** Left out, the model keeps its key. Null removes it. */
  apiKey: z
    .string()
    .trim()
    .min(1, "Required")
    .max(2000, "Must be at most 2000 characters")
    .nullable()
    .optional(),
  timeout: z.number().int().min(1).max(86_400).nullable(),
  numRetries: z.number().int().min(0).max(20),
  maxInputTokens: z.number().int().min(1_000).max(10_000_000).nullable(),
};

/**
 * PUT /api/v1/settings/studio/models/{model}: adds the model, or changes it. The key travels once, to
 * the agent server, which keeps it encrypted.
 */
export const saveStudioModelRequest = z.strictObject({
  ...modelFields,
  /** Makes it the model conversations start with. */
  makeDefault: z.boolean().optional(),
});
export type SaveStudioModelRequest = z.infer<typeof saveStudioModelRequest>;

/**
 * POST /api/v1/settings/studio/models/{model}/check: asks the model for one word, with what the body
 * changes of its settings. An empty body checks the model as it is saved.
 */
export const checkStudioModelRequest = z.strictObject(modelFields).partial();
export type CheckStudioModelRequest = z.infer<typeof checkStudioModelRequest>;

/** What the model answered a check: `message` says why it failed, as the model's provider put it. */
export const studioModelCheck = z.object({ ok: z.boolean(), message: z.string().nullable() });
export type StudioModelCheck = z.infer<typeof studioModelCheck>;

/** DELETE /api/v1/settings/studio/models/{model} and POST .../{model}/default */
export const studioModelDone = z.object({ name: z.string() });
export type StudioModelDone = z.infer<typeof studioModelDone>;

/** GET .../conversations/{conversation}/events: the events after `after`, oldest first. */
export const studioEventPage = z.object({
  items: z.array(studioEvent),
  /** Pass it back as `after` to get what comes next. Null when the conversation has no event yet. */
  cursor: z.string().nullable(),
  status: studioConversationStatus,
  title: z.string().nullable(),
  /** The model the conversation works with. Null when nothing says which. */
  model: studioModel.nullable(),
  /** Whether more events are already waiting: ask again at once, as after reopening a long conversation. */
  more: z.boolean(),
  /**
   * The project's own agent server is not running: the events come from the copy the panel keeps of
   * what was read before, and the conversation goes on once a message wakes the agent server. The
   * status is then `idle`, and the model the last one the panel knew it with.
   */
  asleep: z.boolean(),
});
export type StudioEventPage = z.infer<typeof studioEventPage>;

const conversationId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9-]+$/);

/** Whether a value can name a Studio conversation: an id from the address bar or an agent server is checked. */
export const isStudioConversationId = (value: unknown): value is string =>
  conversationId.safeParse(value).success;

export const studioConversationPath = servicePath.extend({ conversation: conversationId });
/** POST .../studio/versions/{sha}/view: a version, by its commit. */
export const studioVersionPath = servicePath.extend({
  sha: z.string().regex(/^[0-9a-f]{40}$/, "A commit's full hash"),
});
/** What the preview shows: an earlier version, or the current one. */
export const studioViewingState = z.object({ viewing: studioViewing.nullable() });
export type StudioViewingState = z.infer<typeof studioViewingState>;
export const studioEventsQuery = z.object({ after: conversationId.optional() });

const recordId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid id");

/**
 * A link that opens a Studio project's preview to someone without an account, a client most often,
 * who can then leave remarks on it. The link itself is given once, when it is made.
 */
export const studioGuestLink = z.object({
  id: z.string(),
  /** Who it is for, as its maker wrote it: it signs what that person writes. */
  label: z.string(),
  /** Whether it opens the preview with the remarks tool shown. */
  remarks: z.boolean(),
  /** How many remarks were written through it, and are still kept. */
  remarkCount: z.number().int().min(0),
  createdBy: z.string().nullable(),
  createdAt: z.iso.datetime(),
  /** Null: it opens the preview until it is taken back. */
  expiresAt: z.iso.datetime().nullable(),
  lastUsedAt: z.iso.datetime().nullable(),
  expired: z.boolean(),
});
export type StudioGuestLink = z.infer<typeof studioGuestLink>;

/** GET .../studio/links */
export const studioGuestLinkList = z.object({ links: z.array(studioGuestLink) });
export type StudioGuestLinkList = z.infer<typeof studioGuestLinkList>;

/** POST .../studio/links: the link, with its address, which is never shown again. */
export const createdStudioGuestLink = studioGuestLink.extend({ url: z.string() });
export type CreatedStudioGuestLink = z.infer<typeof createdStudioGuestLink>;

export const createStudioGuestLinkRequest = z.strictObject({
  label: z.string().trim().min(1, "Required").max(80, "Must be at most 80 characters"),
  remarks: z.boolean().default(true),
  /** How many days the link opens the preview for. Null: until it is taken back. */
  days: z.number().int().min(1).max(365).nullable().default(30),
});
export type CreateStudioGuestLinkRequest = z.input<typeof createStudioGuestLinkRequest>;

export const studioGuestLinkPath = servicePath.extend({ link: recordId });

/** DELETE .../studio/links/{link}: `remarks=delete` deletes what was written through it too. */
export const deleteStudioGuestLinkQuery = z.object({ remarks: z.enum(["keep", "delete"]).default("keep") });

/** DELETE .../studio/links/{link} */
export const deletedStudioGuestLink = z.object({ id: z.string() });

/** A remark waits to be dealt with, is with the agent, or is dealt with: its writer sees which. */
export const studioRemarkStatus = z.enum(["new", "in_progress", "done"]);
export type StudioRemarkStatus = z.infer<typeof studioRemarkStatus>;

/** The element a remark points at, as the Studio's inspector describes it. */
export const studioRemarkElement = z.object({
  tag: z.string(),
  text: z.string(),
  classes: z.array(z.string()),
  attributes: z.record(z.string(), z.string()),
  selector: z.string(),
  /** The React components around it, nearest first. */
  components: z.array(z.string()),
});
export type StudioRemarkElement = z.infer<typeof studioRemarkElement>;

/** Where in its element a remark's pin goes, from the top left corner, as fractions of its size. */
export const studioRemarkPoint = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) });
export type StudioRemarkPoint = z.infer<typeof studioRemarkPoint>;

/** The size of the window a remark was written in, which says on what kind of screen. */
export const studioRemarkViewport = z.object({
  width: z.number().int().min(0).max(100_000),
  height: z.number().int().min(0).max(100_000),
});
export type StudioRemarkViewport = z.infer<typeof studioRemarkViewport>;

/** What someone wrote about a page of a Studio project's preview, pinned to one of its elements. */
export const studioRemark = z.object({
  id: z.string(),
  /** Its number in the project, which its pin shows. */
  number: z.number().int(),
  /** The page: its path, query and fragment. */
  path: z.string(),
  element: studioRemarkElement.nullable(),
  point: studioRemarkPoint.nullable(),
  viewport: studioRemarkViewport.nullable(),
  text: z.string(),
  /** Whether a screenshot of the window came with it: `GET .../remarks/{remark}/screenshot` sends it. */
  screenshot: z.boolean(),
  /** Who wrote it: who the link was made for, or an account's e-mail. */
  author: z.string(),
  authorKind: z.enum(["guest", "account"]),
  status: studioRemarkStatus,
  /** The conversation it was handed to, if it was. */
  conversationId: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type StudioRemark = z.infer<typeof studioRemark>;

/** GET .../studio/remarks: the project's remarks, the most recent first. */
export const studioRemarkList = z.object({ remarks: z.array(studioRemark) });
export type StudioRemarkList = z.infer<typeof studioRemarkList>;

/** PATCH .../studio/remarks/{remark} */
export const updateStudioRemarkRequest = z.strictObject({
  status: studioRemarkStatus,
  /** The conversation it is handed to. Left out, it stays as it was. */
  conversationId: conversationId.nullable().optional(),
});
export type UpdateStudioRemarkRequest = z.infer<typeof updateStudioRemarkRequest>;

export const studioRemarkPath = servicePath.extend({ remark: recordId });

/** DELETE .../studio/remarks/{remark} */
export const deletedStudioRemark = z.object({ id: z.string() });

/**
 * What the preview's own address answers at /__opsifier/studio/remarks, to whoever a link or the
 * panel's sign-in lets in: who they are, and the project's remarks, without who handled them.
 */
export const studioPreviewRemarks = z.object({
  viewer: z.object({ name: z.string(), kind: z.enum(["guest", "account"]) }),
  remarks: z.array(
    studioRemark
      .pick({
        id: true,
        number: true,
        path: true,
        element: true,
        point: true,
        viewport: true,
        text: true,
        screenshot: true,
        author: true,
        status: true,
        createdAt: true,
      })
      .extend({
        /** Written by this viewer: they may take it back while nobody has dealt with it. */
        mine: z.boolean(),
      }),
  ),
});
export type StudioPreviewRemarks = z.infer<typeof studioPreviewRemarks>;
