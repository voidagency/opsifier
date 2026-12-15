import { actionEntry, imageScanWithFindings, serviceVulnerabilities } from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../../../lib/api";
import { serviceKey } from "../../api";

/** The Action type of a scan, as the server records it. */
export const SCAN_ACTION_TYPE = "service.scan";

const path = (project: string, service: string) => `/projects/${project}/services/${service}/vulnerabilities`;

export const vulnerabilitiesKey = (project: string, service: string) =>
  [...serviceKey(project, service), "vulnerabilities"] as const;

/** The latest scan with its findings, the kept scans without theirs, and what can be scanned. */
export const vulnerabilitiesQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: vulnerabilitiesKey(project, service),
    queryFn: ({ signal }) => api.get(path(project, service), { schema: serviceVulnerabilities, signal }),
    staleTime: 0,
  });

/** One kept scan with its findings. A stored scan never changes, so it is not fetched again. */
export const imageScanQuery = (project: string, service: string, scan: string) =>
  queryOptions({
    queryKey: [...vulnerabilitiesKey(project, service), "scan", scan] as const,
    queryFn: ({ signal }) =>
      api.get(`${path(project, service)}/${encodeURIComponent(scan)}`, {
        schema: imageScanWithFindings,
        signal,
      }),
    staleTime: Number.POSITIVE_INFINITY,
  });

export const vulnerabilitiesApi = {
  scan: (project: string, service: string) => api.post(path(project, service), { schema: actionEntry }),
};
