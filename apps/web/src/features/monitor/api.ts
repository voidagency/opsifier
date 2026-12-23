import {
  actionEntry,
  type MetricsRange,
  type MetricsStep,
  metricsHistory,
  monitoringOverview,
  retainedVolumeList,
  servicesTrends,
  storageReport,
  systemMetrics,
} from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { keyOn, pathOn } from "../nodes/chosen";

export const monitorKey = ["monitor"] as const;

/** Each server is measured on its own: a node, or the panel's own with null. */
type Server = string | null;

export const systemMetricsQuery = (node: Server, refreshMs: number | false) =>
  queryOptions({
    queryKey: keyOn(node, ["monitor", "system"]),
    queryFn: ({ signal }) => api.get(pathOn(node, "/monitor/system"), { schema: systemMetrics, signal }),
    refetchInterval: refreshMs,
    refetchIntervalInBackground: false,
    retry: false,
  });

export const systemHistoryQuery = (node: Server, range: MetricsRange, step: MetricsStep) =>
  queryOptions({
    queryKey: keyOn(node, ["monitor", "history", range, step]),
    queryFn: ({ signal }) =>
      api.get(pathOn(node, "/monitor/system/history"), {
        schema: metricsHistory,
        query: { range, step },
        signal,
      }),
    refetchInterval: 40_000,
    retry: false,
  });

export const serviceHistoryQuery = (
  project: string,
  service: string,
  range: MetricsRange,
  step: MetricsStep,
) =>
  queryOptions({
    queryKey: ["monitor", "service-history", project, service, range, step] as const,
    queryFn: ({ signal }) =>
      api.get(`/projects/${project}/services/${service}/metrics/history`, {
        schema: metricsHistory,
        query: { range, step },
        signal,
      }),
    retry: false,
  });

export const trendsQuery = (node: Server) =>
  queryOptions({
    queryKey: keyOn(node, ["monitor", "trends"]),
    queryFn: ({ signal }) =>
      api.get(pathOn(node, "/monitor/services/trends"), { schema: servicesTrends, signal }),
    refetchInterval: 60_000,
    retry: false,
  });

export const retainedVolumesQuery = (node: Server) =>
  queryOptions({
    queryKey: keyOn(node, ["monitor", "retained-volumes"]),
    queryFn: ({ signal }) =>
      api.get(pathOn(node, "/retained-volumes"), { schema: retainedVolumeList, signal }),
    refetchInterval: 5_000,
    retry: false,
  });

export const deleteRetainedVolume = (node: Server, name: string) =>
  api.delete(pathOn(node, `/retained-volumes/${encodeURIComponent(name)}`), {
    body: { confirm: name },
    schema: actionEntry,
  });

export const storageQuery = (node: Server) =>
  queryOptions({
    queryKey: keyOn(node, ["monitor", "storage"]),
    queryFn: ({ signal }) => api.get(pathOn(node, "/monitor/storage"), { schema: storageReport, signal }),
    refetchInterval: 5_000,
    retry: false,
  });

export const monitoringSettingsQuery = (node: Server) =>
  queryOptions({
    queryKey: keyOn(node, ["monitor", "settings"]),
    queryFn: ({ signal }) =>
      api.get(pathOn(node, "/settings/monitoring"), { schema: monitoringOverview, signal }),
    retry: false,
  });
