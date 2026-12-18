import {
  actionEntry,
  type ServiceTests,
  type SiteTestSettings,
  type StartTestRunRequest,
  serviceTests,
  siteTestSettings,
  TEST_REPORT_FILE,
  testRunDetail,
  workspaceSuites,
} from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api, apiUrl } from "../../../../lib/api";
import { withBinding } from "../../../../lib/session-binding";
import { serviceKey } from "../../api";

/** The Action types of a run, as the server records them. */
export const PAGES_ACTION_TYPE = "service.pages-check";
export const SUITE_ACTION_TYPE = "service.tests-run";

const path = (project: string, service: string) => `/projects/${project}/services/${service}/tests`;
const filePath = (project: string, service: string, run: string, file: string) =>
  `${path(project, service)}/runs/${encodeURIComponent(run)}/files/${encodeURIComponent(file)}`;

export const testsKey = (project: string, service: string) =>
  [...serviceKey(project, service), "tests"] as const;

/** What can be tested, the settings, the newest run in full and the kept runs. */
export const testsQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: testsKey(project, service),
    queryFn: ({ signal }) => api.get<ServiceTests>(path(project, service), { schema: serviceTests, signal }),
    staleTime: 0,
  });

/** One kept run with its tests. It never changes, so it is not fetched again. */
export const testRunQuery = (project: string, service: string, run: string) =>
  queryOptions({
    queryKey: [...testsKey(project, service), "run", run] as const,
    queryFn: ({ signal }) =>
      api.get(`${path(project, service)}/runs/${encodeURIComponent(run)}`, { schema: testRunDetail, signal }),
    staleTime: Number.POSITIVE_INFINITY,
  });

/** A picture of a run, as a data URL. Never read again: so it is kept apart from what a change refreshes. */
export const testPictureQuery = (project: string, service: string, run: string, file: string) =>
  queryOptions({
    queryKey: ["test-picture", project, service, run, file] as const,
    queryFn: ({ signal }) => api.image(filePath(project, service, run, file), { signal }),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 10 * 60 * 1000,
  });

/** The suites of a box's workspace. Read on demand: the answer comes from the box itself. */
export const suitesQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...testsKey(project, service), "suites"] as const,
    queryFn: ({ signal }) => api.get(`${path(project, service)}/suites`, { schema: workspaceSuites, signal }),
    staleTime: 0,
  });

/** Where the browser downloads a run's report from. */
export const reportUrl = (project: string, service: string, run: string): string =>
  withBinding(apiUrl(filePath(project, service, run, TEST_REPORT_FILE)));

export const testsApi = {
  run: (project: string, service: string, request: StartTestRunRequest) =>
    api.post(`${path(project, service)}/runs`, { body: request, schema: actionEntry }),
  save: (project: string, service: string, settings: SiteTestSettings) =>
    api.put(`${path(project, service)}/settings`, { body: settings, schema: siteTestSettings }),
};
