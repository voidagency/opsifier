import type { ServiceRef } from "@opsifier/client";
import { useServer } from "../../state/ServerContext";
import { useServerQuery } from "../../state/use-server-query";

/** The keys of what the Studio reads: a change says which of them it makes old. */
export const studioKeys = {
  overview: ["studio", "overview"] as const,
  models: ["studio", "models"] as const,
  panel: ["studio", "panel"] as const,
  app: ({ project, service }: ServiceRef) => ["studio", "app", project, service] as const,
  versions: ({ project, service }: ServiceRef) => ["studio", "versions", project, service] as const,
  remarks: ({ project, service }: ServiceRef) => ["studio", "remarks", project, service] as const,
  links: ({ project, service }: ServiceRef) => ["studio", "links", project, service] as const,
  members: ({ project, service }: ServiceRef) => ["studio", "members", project, service] as const,
};

export function useStudioOverview(refetchInterval: number | false = false) {
  return useServerQuery(studioKeys.overview, (api) => api.studio.overview(), {
    staleTime: 15_000,
    refetchInterval,
  });
}

/** Whether the person signed in is an administrator of the server: they add, share and remove projects. */
export function useIsAdmin(): boolean {
  return useServer().identity?.user?.role === "admin";
}

/** Whether the Studio has something for this account: the tab shows only then. */
export function useHasStudio(): boolean {
  const { data } = useStudioOverview();
  const admin = useIsAdmin();
  return data?.enabled === true && (data.apps.length > 0 || (admin && data.canAddProjects));
}
