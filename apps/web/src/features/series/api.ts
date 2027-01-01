import {
  type ActionEntry,
  actionsTopic,
  type Series,
  type SeriesDetail,
  type SeriesRecipe,
  seriesDetail,
  seriesList,
} from "@opsifier/contract";
import { type QueryClient, queryOptions, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { useTopic } from "../../lib/realtime";

const SERIES = "/series";
const seriesPath = (id: string) => `${SERIES}/${encodeURIComponent(id)}`;

/** All that is known of them is under it, and read again with it. */
const seriesKey = ["series"] as const;

export const isAtWork = ({ state }: Pick<Series, "state">): boolean =>
  state === "waiting" || state === "running";

/** What one is at has no event of its own, so it is asked for while it runs. */
const pace = (isBusy: boolean): number => (isBusy ? 2_000 : 30_000);

export const allSeriesQuery = queryOptions({
  queryKey: [...seriesKey, "list"] as const,
  queryFn: ({ signal }) => api.get(SERIES, { schema: seriesList, signal }),
  refetchInterval: ({ state }) => pace(state.data?.series.some(isAtWork) ?? false),
});

export const seriesQuery = (id: string) =>
  queryOptions({
    queryKey: [...seriesKey, "one", id] as const,
    queryFn: ({ signal }) => api.get(seriesPath(id), { schema: seriesDetail, signal }),
    refetchInterval: ({ state }) => pace(state.data !== undefined && isAtWork(state.data)),
  });

/** What reads and writes recipes is only needed where one is shown, and has a whole language to know. */
export const seriesFile = () => import("@opsifier/contract/series-file");

/** The recipe of one as it is written, read once: nothing moves under whoever changes it. */
export const recipeQuery = (id: string) =>
  queryOptions({
    queryKey: ["series-recipe", id] as const,
    queryFn: async ({ signal }) => {
      const [{ recipe }, { writeSeriesFile }] = await Promise.all([
        api.get(seriesPath(id), { schema: seriesDetail, signal }),
        seriesFile(),
      ]);
      return writeSeriesFile(recipe);
    },
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  });

export const seriesApi = {
  start: (recipe: SeriesRecipe) => api.post(SERIES, { body: recipe, schema: seriesDetail }),
  stop: (id: string) => api.post(`${seriesPath(id)}/stop`, { body: {}, schema: seriesDetail }),
  resume: (id: string) => api.post(`${seriesPath(id)}/resume`, { body: {}, schema: seriesDetail }),
  forget: (id: string) => api.delete(seriesPath(id)),
};

const refreshSeries = (queryClient: QueryClient): Promise<void> =>
  queryClient.invalidateQueries({ queryKey: seriesKey });

/** Has a series shown as the panel just said it is. */
export async function takeSeries(queryClient: QueryClient, detail: SeriesDetail): Promise<void> {
  queryClient.setQueryData(seriesQuery(detail.id).queryKey, detail);
  await refreshSeries(queryClient);
}

export async function dropSeries(queryClient: QueryClient, id: string): Promise<void> {
  queryClient.removeQueries({ queryKey: seriesQuery(id).queryKey });
  await refreshSeries(queryClient);
}

/** Reads them again when one begins or ends, whoever asked for it. */
export function useLiveSeries(): void {
  const queryClient = useQueryClient();
  useTopic<ActionEntry>(actionsTopic, ({ type }) => {
    if (type === "series.run") {
      void refreshSeries(queryClient);
    }
  });
}
