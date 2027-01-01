import {
  actionEntry,
  MAX_OUTSIDE_DELIVERIES,
  type OutsideDeliveryRequest,
  type OutsideProgram,
  outsideDeliveryList,
  outsideProgram,
  outsideProgramKey,
  type SaveOutsideProgramRequest,
} from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api, isApiError } from "../../lib/api";
import { outsidePace, outsideSitePath, outsideSitesKey } from "../outside-sites/api";

const programPath = (site: string) => `${outsideSitePath(site)}/program`;
const deliveriesPath = (site: string) => `${outsideSitePath(site)}/deliveries`;

export const outsideDeliveriesApi = {
  /** All that is kept of them, the newest first, and how the program of the site stands. */
  list: (site: string, signal?: AbortSignal) =>
    api.get(deliveriesPath(site), {
      query: { limit: MAX_OUTSIDE_DELIVERIES },
      schema: outsideDeliveryList,
      signal,
    }),
  deliver: (site: string, body: OutsideDeliveryRequest) =>
    api.post(deliveriesPath(site), { body, schema: actionEntry }),
  goBack: (site: string, delivery: string) =>
    api.post(`${deliveriesPath(site)}/${encodeURIComponent(delivery)}/back`, { schema: actionEntry }),
  askVersion: (site: string) => api.post(`${programPath(site)}/version`, { schema: actionEntry }),
  saveProgram: (site: string, body: SaveOutsideProgramRequest) =>
    api.put(programPath(site), { body, schema: outsideProgram }),
  removeProgram: (site: string) => api.delete(programPath(site)),
  /** Called on its own, never as a mutation: those keep what they were answered, and this is a secret. */
  makeKey: (site: string) => api.post(`${programPath(site)}/key`, { schema: outsideProgramKey }),
};

export const siteDeliveriesQuery = (site: string, isAtWork: boolean) =>
  queryOptions({
    queryKey: [...outsideSitesKey, "deliveries", site] as const,
    queryFn: ({ signal }) => outsideDeliveriesApi.list(site, signal),
    refetchInterval: ({ state }) =>
      outsidePace(isAtWork || (state.data?.deliveries.some(({ status }) => status === "running") ?? false)),
  });

/** Whether somebody may be putting it there right now, and waiting to see it answer. */
const isAwaited = (program: OutsideProgram | null | undefined): boolean =>
  program != null && program.key !== null && program.state.standing !== "ready";

/** Null while nobody has written one. Read afresh on each visit, since its form starts from what is there. */
export const siteProgramQuery = (site: string, isAtWork: boolean) =>
  queryOptions({
    queryKey: [...outsideSitesKey, "program", site] as const,
    queryFn: async ({ signal }): Promise<OutsideProgram | null> => {
      try {
        return await api.get(programPath(site), { schema: outsideProgram, signal });
      } catch (failure) {
        if (isApiError(failure) && failure.status === 404) {
          return null;
        }
        throw failure;
      }
    },
    gcTime: 0,
    refetchInterval: ({ state }) => outsidePace(isAtWork || isAwaited(state.data)),
  });
