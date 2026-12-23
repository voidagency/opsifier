import {
  type AllowlistEntry,
  allowlistEntry,
  allowlistState,
  type CreateAllowlistEntryRequest,
  type CreateProtectionUserRequest,
  deletedProtectionItem,
  type ProtectionUserResult,
  protectionUserList,
  protectionUserResult,
  type ServerPurpose,
  type SetServerPurposeResult,
  serverPurposeState,
  setServerPurposeResult,
  type UpdateProtectionUserRequest,
} from "@opsifier/contract";
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { keyOn, pathOn } from "../nodes/chosen";

export const purposeKey = ["server-purpose"] as const;

const REFRESH_MS = 15_000;

/** Each server has its own purpose, and its own sites to protect: a node, or the panel's own with null. */
type Server = string | null;

/** The purpose and the protection: the top bar reads this on every page. */
export const purposeQuery = (node: Server) =>
  queryOptions({
    queryKey: keyOn(node, purposeKey),
    queryFn: ({ signal }) => api.get(pathOn(node, "/server-purpose"), { schema: serverPurposeState, signal }),
    refetchInterval: REFRESH_MS,
    retry: false,
  });

export const protectionUsersQuery = (node: Server) =>
  queryOptions({
    queryKey: keyOn(node, [...purposeKey, "users"]),
    queryFn: ({ signal }) =>
      api.get(pathOn(node, "/server-purpose/users"), { schema: protectionUserList, signal }),
    staleTime: 0,
  });

export const allowlistQuery = (node: Server) =>
  queryOptions({
    queryKey: keyOn(node, [...purposeKey, "allowlist"]),
    queryFn: ({ signal }) =>
      api.get(pathOn(node, "/server-purpose/allowlist"), { schema: allowlistState, signal }),
    staleTime: 0,
  });

export const refreshPurpose = (queryClient: QueryClient, node: Server) =>
  queryClient.invalidateQueries({ queryKey: keyOn(node, purposeKey) });

export const purposeApi = (node: Server) => {
  const base = pathOn(node, "/server-purpose");
  return {
    set: (purpose: ServerPurpose, confirm?: string): Promise<SetServerPurposeResult> =>
      api.put(base, { body: { purpose, confirm }, schema: setServerPurposeResult }),
    addUser: (body: CreateProtectionUserRequest): Promise<ProtectionUserResult> =>
      api.post(`${base}/users`, { body, schema: protectionUserResult }),
    updateUser: (id: string, body: UpdateProtectionUserRequest): Promise<ProtectionUserResult> =>
      api.put(`${base}/users/${id}`, { body, schema: protectionUserResult }),
    removeUser: (id: string) => api.delete(`${base}/users/${id}`, { schema: deletedProtectionItem }),
    addAllowlistEntry: (body: CreateAllowlistEntryRequest): Promise<AllowlistEntry> =>
      api.post(`${base}/allowlist`, { body, schema: allowlistEntry }),
    removeAllowlistEntry: (id: string) =>
      api.delete(`${base}/allowlist/${id}`, { schema: deletedProtectionItem }),
  };
};
