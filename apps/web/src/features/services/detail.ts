import type { ServiceDetail } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { isApiError } from "../../lib/api";
import { serviceQuery } from "./api";

const REFRESH_MS = 3000;

/**
 * A service as its pages show it, asked for again every few seconds. While the node it is on can't be
 * reached, it is what was last known of it, and says since when.
 */
export function useServiceDetail(
  project: string,
  service: string,
): { detail: ServiceDetail | undefined; error: Error | null; refetch: () => unknown } {
  const { data, dataUpdatedAt, error, refetch } = useQuery({
    ...serviceQuery(project, service),
    refetchInterval: REFRESH_MS,
  });
  const away = isApiError(error) && error.code === "node_unreachable";
  const detail = useMemo(
    () =>
      data !== undefined && away
        ? { ...data, activeAction: null, staleSince: new Date(dataUpdatedAt).toISOString() }
        : data,
    [data, away, dataUpdatedAt],
  );
  return { detail, error, refetch };
}

/** The node a service runs on, or null for the panel's own server. */
export function useServiceNode(project: string, service: string): string | null {
  const { data } = useQuery({
    ...serviceQuery(project, service),
    staleTime: Number.POSITIVE_INFINITY,
    select: ({ node }) => node ?? null,
  });
  return data ?? null;
}
