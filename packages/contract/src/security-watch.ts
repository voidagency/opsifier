import { z } from "zod";
import { actionEntry } from "./actions";
import { projectName } from "./common";
import { projectPath } from "./projects";
import { vulnerabilityCounts, vulnerabilitySeverity } from "./service-tabs/vulnerabilities";
import { servicePath } from "./services";

/** How long the watch keeps what each survey found, unless an administrator says otherwise. */
export const DEFAULT_WATCH_RETENTION_DAYS = 400;
/** The furthest ahead an exception may end: past that, it is no longer an exception. */
export const MAX_EXCEPTION_DAYS = 365;
/** Results a page of a service's history holds at most. */
export const MAX_WATCH_HISTORY = 400;

/**
 * How the watch runs, for the whole server. A survey of a project starts in the window, one at a time,
 * and a project left out of it by the server's load or by a stop is a missed survey.
 */
export const watchSettings = z
  .strictObject({
    /** Surveys start by themselves. Off, they only run when somebody asks for one. */
    enabled: z.boolean(),
    /** The window, in UTC hours: from `windowStart` until `windowEnd`, on the same day. */
    windowStart: z.number().int().min(0, "From 0").max(23, "Up to 23"),
    windowEnd: z.number().int().min(1, "From 1").max(24, "Up to 24"),
    /** The least severe a new vulnerability may be and still be sent as `vulnerabilityNew`. */
    alertSeverity: vulnerabilitySeverity,
    /** Days a survey's results are kept. */
    retentionDays: z.number().int().min(30, "At least 30").max(3650, "At most 3650"),
  })
  .refine((settings) => settings.windowStart < settings.windowEnd, {
    message: "The window ends after it starts",
    path: ["windowEnd"],
  });
export type WatchSettings = z.infer<typeof watchSettings>;

export const defaultWatchSettings: WatchSettings = {
  enabled: true,
  windowStart: 1,
  windowEnd: 5,
  alertSeverity: "high",
  retentionDays: DEFAULT_WATCH_RETENTION_DAYS,
};

/** What a survey looks at: the image a service runs, or the packages of a box's projects. */
export const watchSources = ["image", "dependencies"] as const;
export const watchSource = z.enum(watchSources);
export type WatchSource = z.infer<typeof watchSource>;

export const watchExceptionKinds = ["false_positive", "accepted_risk"] as const;
export const watchExceptionKind = z.enum(watchExceptionKinds);
export type WatchExceptionKind = z.infer<typeof watchExceptionKind>;

/** The four things that make a vulnerability the same from one survey to the next. */
export const watchKeyParts = z.object({
  /** The advisory: a CVE, a GHSA or a distribution's own. */
  advisory: z.string(),
  packageName: z.string(),
  installedVersion: z.string(),
  /** Where it was found: the system (`os:debian`), a file of the image, or a folder of the box. */
  location: z.string(),
});

/** A false positive or an accepted risk, on one vulnerability of one service, until its end date. */
export const watchException = watchKeyParts.extend({
  id: z.string(),
  projectName: z.string(),
  serviceName: z.string(),
  source: watchSource,
  key: z.string(),
  kind: watchExceptionKind,
  reason: z.string(),
  /** Who made it. Null for an API key whose owner is gone. */
  author: z.string().nullable(),
  createdAt: z.iso.datetime(),
  /** After this, the vulnerability counts again, and is announced as new if it is still there. */
  endsAt: z.iso.datetime(),
  /** When somebody ended it early. */
  endedAt: z.iso.datetime().nullable(),
  /** In force now. */
  active: z.boolean(),
});
export type WatchException = z.infer<typeof watchException>;

/** One vulnerability as the watch follows it, from the survey that found it to the one that no longer did. */
export const watchFinding = watchKeyParts.extend({
  key: z.string(),
  source: watchSource,
  severity: vulnerabilitySeverity,
  fixedVersion: z.string().nullable(),
  title: z.string().nullable(),
  /** The advisory's page. Always http or https. */
  url: z.string().nullable(),
  firstSeenAt: z.iso.datetime(),
  /** When a survey no longer found it. Null while it is there. */
  goneAt: z.iso.datetime().nullable(),
  /** The exception it is under now. */
  exception: watchException.nullable(),
});
export type WatchFinding = z.infer<typeof watchFinding>;

/** What one scan or one check of packages found, compared with the one before on the same service. */
export const watchResult = z.object({
  id: z.string(),
  projectName: z.string(),
  serviceName: z.string(),
  source: watchSource,
  /** The survey it was part of. Null for a scan somebody started by hand. */
  surveyId: z.string().nullable(),
  /** The Action that scanned or checked, for its log. */
  actionId: z.string().nullable(),
  /** The image that was scanned. Null for packages. */
  imageId: z.string().nullable(),
  /** When the advisories it was judged against were published. Null when nobody said. */
  databaseUpdatedAt: z.iso.datetime().nullable(),
  /** Everything it found, exceptions included. */
  counts: vulnerabilityCounts,
  total: z.number().int().nonnegative(),
  new: z.number().int().nonnegative(),
  fixed: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  /** Part of what it found was not kept, so nothing missing from it was taken as fixed. */
  partial: z.boolean(),
  /** The SHA-256 of the keys it found, sorted: two results with the same one found the same. */
  fingerprint: z.string(),
  at: z.iso.datetime(),
});
export type WatchResult = z.infer<typeof watchResult>;

export const watchSurveyTriggers = ["schedule", "catch_up", "manual"] as const;
export const watchSurveyStatuses = ["running", "done", "failed", "cancelled", "missed"] as const;
export const watchTargetStatuses = ["done", "failed", "skipped"] as const;

/** One service of a survey: what was asked of it and how it went. */
export const watchSurveyTarget = z.object({
  serviceName: z.string(),
  source: watchSource,
  status: z.enum(watchTargetStatuses),
  /** Why it failed or was left out. */
  reason: z.string().nullable(),
  actionId: z.string().nullable(),
  resultId: z.string().nullable(),
});
export type WatchSurveyTarget = z.infer<typeof watchSurveyTarget>;

/** One survey of a project: each image scanned, each linked box's packages checked, one after the other. */
export const watchSurvey = z.object({
  id: z.string(),
  projectName: z.string(),
  trigger: z.enum(watchSurveyTriggers),
  status: z.enum(watchSurveyStatuses),
  /** The Action that ran it. Null for a survey that never started. */
  actionId: z.string().nullable(),
  /** Why it failed, or was missed; while it runs, why it waits. */
  reason: z.string().nullable(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
  counts: vulnerabilityCounts,
  new: z.number().int().nonnegative(),
  fixed: z.number().int().nonnegative(),
  targets: z.array(watchSurveyTarget),
});
export type WatchSurvey = z.infer<typeof watchSurvey>;

/** What still waits for somebody: vulnerabilities there now, apart from those under an exception. */
export const watchOpen = z.object({
  counts: vulnerabilityCounts,
  total: z.number().int().nonnegative(),
  /** Found for the first time in the last seven days. */
  newThisWeek: z.number().int().nonnegative(),
  /** When the oldest of them was first found. */
  oldestSince: z.iso.datetime().nullable(),
  /** Left out for now by an exception. */
  excepted: z.number().int().nonnegative(),
});
export type WatchOpen = z.infer<typeof watchOpen>;

/** GET /api/v1/projects/{project}/security, and each project of the overview. */
export const projectWatch = z.object({
  projectName: z.string(),
  /** Surveyed by itself in the window. An administrator can leave a project out. */
  watched: z.boolean(),
  /** An ephemeral project is only surveyed when somebody asks. */
  ephemeral: z.boolean(),
  open: watchOpen,
  /** The newest survey, missed ones included. */
  lastSurvey: watchSurvey.nullable(),
  /** When the newest survey that went through started, whatever its end. Null: never surveyed. */
  surveyedAt: z.iso.datetime().nullable(),
  /** When the next survey starts by itself, at the earliest. Null when none will. */
  nextAt: z.iso.datetime().nullable(),
});
export type ProjectWatch = z.infer<typeof projectWatch>;

/** GET /api/v1/security: every project, for an administrator. */
export const securityOverview = z.object({
  settings: watchSettings,
  open: watchOpen,
  /** The survey under way. There is one at a time on a server. */
  running: watchSurvey.nullable(),
  /** Why surveys wait now, such as the server's memory. Null when nothing holds them back. */
  heldBack: z.string().nullable(),
  projects: z.array(projectWatch),
});
export type SecurityOverview = z.infer<typeof securityOverview>;

/** PUT /api/v1/security/projects/{project} */
export const setProjectWatchRequest = z.strictObject({ watched: z.boolean() });
export const securityProjectPath = z.object({ project: projectName });

/** GET /api/v1/projects/{project}/security/surveys */
export const watchSurveysQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  before: z.string().max(64).optional(),
});
export const watchSurveyList = z.object({
  items: z.array(watchSurvey),
  nextCursor: z.string().nullable(),
});
export type WatchSurveyList = z.infer<typeof watchSurveyList>;
export const watchSurveyPath = projectPath.extend({ survey: z.string().min(1).max(64) });

/** POST /api/v1/projects/{project}/security/surveys: the survey, and the Action that runs it. */
export const startedWatchSurvey = z.object({ survey: watchSurvey, action: actionEntry });
export type StartedWatchSurvey = z.infer<typeof startedWatchSurvey>;

/** GET /api/v1/projects/{project}/services/{service}/vulnerabilities/history */
export const watchHistoryQuery = z.object({
  source: watchSource.optional(),
  limit: z.coerce.number().int().min(1).max(MAX_WATCH_HISTORY).default(30),
  before: z.string().max(64).optional(),
});
export const watchHistory = z.object({
  items: z.array(watchResult),
  nextCursor: z.string().nullable(),
});
export type WatchHistory = z.infer<typeof watchHistory>;

/** GET /api/v1/projects/{project}/services/{service}/vulnerabilities/diff */
export const watchDiffQuery = z.object({
  source: watchSource.optional(),
  /** A result of the service. By default, the one before `to`. */
  from: z.string().max(64).optional(),
  /** A result of the service. By default, its newest. */
  to: z.string().max(64).optional(),
});
export const watchDiff = z.object({
  from: watchResult.nullable(),
  to: watchResult.nullable(),
  new: z.array(watchFinding),
  fixed: z.array(watchFinding),
  /** How many were there both times. Their list is the newer result's own: the scan, or the check. */
  unchanged: z.number().int().nonnegative(),
});
export type WatchDiff = z.infer<typeof watchDiff>;

/** POST /api/v1/projects/{project}/services/{service}/vulnerabilities/exceptions */
export const createWatchExceptionRequest = z.strictObject({
  advisory: z.string().trim().min(1, "Required").max(200),
  /** Narrows it to one package. Otherwise every package with this advisory, as found now. */
  packageName: z.string().trim().min(1).max(300).optional(),
  installedVersion: z.string().trim().min(1).max(200).optional(),
  location: z.string().trim().min(1).max(1000).optional(),
  kind: watchExceptionKind,
  reason: z.string().trim().min(1, "Required").max(2000, "At most 2000 characters"),
  /** A day or a moment, in the future and at most a year ahead. */
  endsAt: z.union([z.iso.date(), z.iso.datetime({ offset: true })]),
});
export type CreateWatchExceptionRequest = z.infer<typeof createWatchExceptionRequest>;

export const watchExceptionList = z.object({ items: z.array(watchException) });
export type WatchExceptionList = z.infer<typeof watchExceptionList>;
export const watchExceptionPath = servicePath.extend({ exception: z.string().min(1).max(64) });

/** GET /api/v1/security/exceptions */
export const watchExceptionsQuery = z.object({
  state: z.enum(["active", "all"]).default("active"),
});
