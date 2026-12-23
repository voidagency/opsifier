import { systemInfo } from "@opsifier/contract";
import { keyOn, pathOn } from "../../features/nodes/chosen";
import { api } from "../../lib/api";

export const systemInfoQuery = {
  queryKey: ["system", "info"] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => api.get("/system/info", { schema: systemInfo, signal }),
  staleTime: 5 * 60_000,
};

/** The same facts about a node, or about the panel's own server with null. */
export const systemInfoOn = (node: string | null) => ({
  ...systemInfoQuery,
  queryKey: keyOn(node, systemInfoQuery.queryKey),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.get(pathOn(node, "/system/info"), { schema: systemInfo, signal }),
});
