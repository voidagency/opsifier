import {
  type CreateWatchExceptionRequest,
  foundNothingToRead,
  projectWatch,
  securityOverview,
  startedWatchSurvey,
  type WatchSettings,
  type WatchSurvey,
  watchDiff,
  watchException,
  watchExceptionList,
} from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { serviceKey } from "../services/api";

/** The Action type of a survey, as the server records it. */
export const SURVEY_ACTION_TYPE = "security.survey";

const vulnerabilitiesPath = (project: string, service: string) =>
  `/projects/${project}/services/${service}/vulnerabilities`;

/** Everything the Security page reads: invalidated whole after a change made there. */
export const securityKey = ["security"] as const;

/** Every project, for an administrator. A survey runs at night, so a minute is fresh enough. */
export const securityOverviewQuery = queryOptions({
  queryKey: [...securityKey, "overview"] as const,
  queryFn: ({ signal }) => api.get("/security", { schema: securityOverview, signal }),
  refetchInterval: 60_000,
});

export const allExceptionsQuery = (state: "active" | "all") =>
  queryOptions({
    queryKey: [...securityKey, "exceptions", state] as const,
    queryFn: ({ signal }) =>
      api.get("/security/exceptions", { query: { state }, schema: watchExceptionList, signal }),
  });

export const projectWatchKey = (project: string) => [...securityKey, "project", project] as const;

/** A project's watch. Read again every few seconds while one of its surveys runs. */
export const projectWatchQuery = (project: string) =>
  queryOptions({
    queryKey: projectWatchKey(project),
    queryFn: ({ signal }) => api.get(`/projects/${project}/security`, { schema: projectWatch, signal }),
    refetchInterval: (query) => (query.state.data?.lastSurvey?.status === "running" ? 3_000 : false),
  });

export const serviceWatchKey = (project: string, service: string) =>
  [...serviceKey(project, service), "watch"] as const;

/** What the newest scan of the image found that the one before did not, and what it no longer found. */
export const imageDiffQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...serviceWatchKey(project, service), "diff"] as const,
    queryFn: ({ signal }) =>
      api.get(`${vulnerabilitiesPath(project, service)}/diff`, {
        query: { source: "image" },
        schema: watchDiff,
        signal,
      }),
  });

export const serviceExceptionsQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...serviceWatchKey(project, service), "exceptions"] as const,
    queryFn: ({ signal }) =>
      api.get(`${vulnerabilitiesPath(project, service)}/exceptions`, { schema: watchExceptionList, signal }),
  });

export const securityApi = {
  accept: (project: string, service: string, body: CreateWatchExceptionRequest) =>
    api.post(`${vulnerabilitiesPath(project, service)}/exceptions`, { body, schema: watchExceptionList }),
  end: (project: string, service: string, exception: string) =>
    api.delete(`${vulnerabilitiesPath(project, service)}/exceptions/${encodeURIComponent(exception)}`, {
      schema: watchException,
    }),
  survey: (project: string) =>
    api.post(`/projects/${project}/security/surveys`, { schema: startedWatchSurvey }),
  saveSettings: (settings: WatchSettings) =>
    api.put("/security/settings", { body: settings, schema: securityOverview }),
  setNodeWatched: (node: string, watched: boolean) =>
    api.put(`/security/nodes/${encodeURIComponent(node)}`, { body: { watched }, schema: securityOverview }),
  setWatched: (project: string, watched: boolean) =>
    api.put(`/security/projects/${project}`, { body: { watched }, schema: projectWatch }),
};

/** How a survey went, apart from one that ended well for having nothing to look at. */
export const surveyState = (survey: WatchSurvey) =>
  foundNothingToRead(survey) ? ("nothing" as const) : survey.status;

/** A day as the watch counts it: exceptions end at the end of a day, in UTC. */
export function formatDay(iso: string, language: string): string {
  return new Intl.DateTimeFormat(language, {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(iso));
}

/** `YYYY-MM-DD`, in UTC, some days from now: what a date field holds. */
export function dayFromNow(days: number, now: number = Date.now()): string {
  return new Date(now + days * 86_400_000).toISOString().slice(0, 10);
}
