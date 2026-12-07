import type { SystemInfo } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useServer } from "./ServerContext";

/** The panel's own information: its version, and whether it runs on the simulated driver. It rarely changes. */
export function useSystemInfo() {
  const { server, client } = useServer();
  return useQuery({
    queryKey: [server.id, "system-info"],
    queryFn: () => client.request<SystemInfo>("GET", "/api/v1/system/info"),
    staleTime: 5 * 60_000,
  });
}
