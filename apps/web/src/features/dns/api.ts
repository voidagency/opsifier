import {
  type ActionEntry,
  actionEntry,
  actionsTopic,
  type CreateDnsAccountRequest,
  type DnsName,
  dnsAccount,
  dnsAccountList,
  dnsChangeList,
  dnsNameDetail,
  dnsNameList,
  type PointDnsNameRequest,
  type UpdateDnsAccountRequest,
} from "@opsifier/contract";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { api } from "../../lib/api";
import { useTopic } from "../../lib/realtime";
import { useCurrentUser } from "../auth/session";
import { domainsOverviewKey } from "../domains/api";

const BASE = "/dns";
const pathOf = (name: string) => `${BASE}/names/${encodeURIComponent(name)}`;

export const dnsKey = ["dns"] as const;

export const dnsAccountsQuery = queryOptions({
  queryKey: [...dnsKey, "accounts"] as const,
  queryFn: ({ signal }) => api.get(`${BASE}/accounts`, { schema: dnsAccountList, signal }),
  staleTime: 0,
});

export const dnsNamesQuery = queryOptions({
  queryKey: [...dnsKey, "names"] as const,
  queryFn: ({ signal }) => api.get(`${BASE}/names`, { schema: dnsNameList, signal }),
  staleTime: 15_000,
});

/** Read afresh each time: what it says is what a change replaces. */
export const dnsNameQuery = (name: string) =>
  queryOptions({
    queryKey: [...dnsKey, "name", name] as const,
    queryFn: ({ signal }) => api.get(pathOf(name), { schema: dnsNameDetail, signal }),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

export const dnsChangesQuery = queryOptions({
  queryKey: [...dnsKey, "changes"] as const,
  queryFn: ({ signal }) => api.get(`${BASE}/changes`, { schema: dnsChangeList, signal }),
  staleTime: 0,
});

export const dnsApi = {
  createAccount: (body: CreateDnsAccountRequest) =>
    api.post(`${BASE}/accounts`, { body, schema: dnsAccount }),
  updateAccount: (id: string, body: UpdateDnsAccountRequest) =>
    api.put(`${BASE}/accounts/${id}`, { body, schema: dnsAccount }),
  checkAccount: (id: string) => api.post(`${BASE}/accounts/${id}/check`, { schema: dnsAccount }),
  removeAccount: (id: string) => api.delete(`${BASE}/accounts/${id}`),
  point: (name: string, body: PointDnsNameRequest) =>
    api.post(`${pathOf(name)}/point`, { body, schema: actionEntry }),
  undo: (id: string) => api.post(`${BASE}/changes/${id}/undo`, { schema: actionEntry }),
};

/** The name DNS has for a domain of the panel. */
export const recordNameOf = ({ host, wildcard }: { host: string; wildcard: boolean }): string =>
  `${wildcard ? "*." : ""}${host}`;

/** Reads everything again once a name or a domain has changed, whoever changed it. */
export function useDnsRefresh(): void {
  const queryClient = useQueryClient();
  useTopic<ActionEntry>(actionsTopic, ({ type, finishedAt }) => {
    if (finishedAt === null) {
      return;
    }
    const isDns = type.startsWith("dns.");
    if (isDns || type === "service.domains" || type === "domain.custom") {
      void queryClient.invalidateQueries({ queryKey: dnsKey });
    }
    if (isDns) {
      // A name that has just come has its certificate now.
      void queryClient.invalidateQueries({ queryKey: domainsOverviewKey });
    }
  });
}

/**
 * Where DNS sends the names whose records a connected account holds. Only an administrator is told, so
 * for anybody else there is none.
 */
export function useDnsNames(): (name: string) => DnsName | undefined {
  useDnsRefresh();
  const user = useCurrentUser();
  const { data } = useQuery({ ...dnsNamesQuery, enabled: user?.role === "admin" });
  const byName = useMemo(() => new Map(data?.names.map((one) => [one.name, one])), [data]);
  return useCallback((name) => byName.get(name), [byName]);
}
