import {
  type ActionEntry,
  actionEntry,
  actionsTopic,
  type CreateImageDestinationRequest,
  type CreateImageRequest,
  type GiveImageTagRequest,
  type ImageBuild,
  imageArguments,
  imageBuild,
  imageBuilderList,
  imageBuildPage,
  imageDestination,
  imageDestinationList,
  imageEntry,
  imageList,
  imageLook,
  imagePreview,
  imageRefs,
  imageSettings,
  imageTagList,
  issuedImageSignal,
  type PreviewImageRequest,
  type SaveImageBuilderRequest,
  type SaveImageSecretRequest,
  type StartImageBuildRequest,
  type UpdateImageDestinationRequest,
  type UpdateImageRequest,
} from "@opsifier/contract";
import {
  infiniteQueryOptions,
  keepPreviousData,
  queryOptions,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { api } from "../../lib/api";
import { useTopic } from "../../lib/realtime";
import { useCurrentUser } from "../auth/session";

/** What waits has no Action to tell of it, so its place in the line is asked for. */
const BUSY_MS = 3_000;
const QUIET_MS = 30_000;
const BUILDS_PAGE = 20;
export const NAMES_SHOWN = 100;

const DESTINATIONS = "/image-destinations";
const BUILDERS = "/image-builders";
const pathOf = (project: string, image: string) => `/projects/${project}/images/${image}`;

export const imagesKey = ["images"] as const;
const imageKey = (project: string, image: string) => [...imagesKey, "image", project, image] as const;

export const isOpen = ({ status }: Pick<ImageBuild, "status">): boolean =>
  status === "waiting" || status === "running";

/** Every image the signed-in person may see, with the queue and what several of them wait for. */
export const imagesQuery = queryOptions({
  queryKey: [...imagesKey, "list"] as const,
  queryFn: ({ signal }) => api.get("/images", { schema: imageList, signal }),
  refetchInterval: ({ state }) => ((state.data?.queue.length ?? 0) > 0 ? BUSY_MS : QUIET_MS),
});

export const imageQuery = (project: string, image: string) =>
  queryOptions({
    queryKey: imageKey(project, image),
    queryFn: ({ signal }) => api.get(pathOf(project, image), { schema: imageEntry, signal }),
    refetchInterval: ({ state }) =>
      state.data !== undefined && (state.data.waiting > 0 || state.data.lastBuild?.status === "running")
        ? BUSY_MS
        : QUIET_MS,
  });

export const imageSettingsQuery = (project: string, image: string) =>
  queryOptions({
    queryKey: [...imageKey(project, image), "settings"] as const,
    queryFn: ({ signal }) => api.get(`${pathOf(project, image)}/settings`, { schema: imageSettings, signal }),
    staleTime: 0,
  });

/** Newest first, a page at a time. */
export const imageBuildsQuery = (project: string, image: string) =>
  infiniteQueryOptions({
    queryKey: [...imageKey(project, image), "builds"] as const,
    queryFn: ({ pageParam, signal }) =>
      api.get(`${pathOf(project, image)}/builds`, {
        query: { limit: BUILDS_PAGE, before: pageParam },
        schema: imageBuildPage,
        signal,
      }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: ({ next }) => next ?? undefined,
    refetchInterval: ({ state }) =>
      state.data?.pages.some(({ items }) => items.some(isOpen)) ? BUSY_MS : false,
  });

export const imageBuildQuery = (project: string, image: string, number: number) =>
  queryOptions({
    queryKey: [...imageKey(project, image), "build", number] as const,
    queryFn: ({ signal }) =>
      api.get(`${pathOf(project, image)}/builds/${number}`, { schema: imageBuild, signal }),
    refetchInterval: ({ state }) => (state.data !== undefined && isOpen(state.data) ? BUSY_MS : false),
  });

export const imageTagsQuery = (project: string, image: string, search: string) =>
  queryOptions({
    queryKey: [...imageKey(project, image), "tags", search] as const,
    queryFn: ({ signal }) =>
      api.get(`${pathOf(project, image)}/tags`, {
        query: { q: search, limit: NAMES_SHOWN },
        schema: imageTagList,
        signal,
      }),
    placeholderData: keepPreviousData,
  });

/** Asks the host of the code, there and then: kept apart from what is read again at each build. */
export const imageRefsQuery = (project: string, image: string) =>
  queryOptions({
    queryKey: ["image-refs", project, image] as const,
    queryFn: ({ signal }) => api.get(`${pathOf(project, image)}/refs`, { schema: imageRefs, signal }),
    staleTime: 0,
    retry: false,
  });

export const imageDestinationsQuery = queryOptions({
  queryKey: [...imagesKey, "destinations"] as const,
  queryFn: ({ signal }) => api.get(DESTINATIONS, { schema: imageDestinationList, signal }),
  staleTime: 0,
});

export const imageBuildersQuery = queryOptions({
  queryKey: [...imagesKey, "builders"] as const,
  queryFn: ({ signal }) => api.get(BUILDERS, { schema: imageBuilderList, signal }),
  staleTime: 0,
  refetchInterval: ({ state }) =>
    state.data?.items.some(({ status, running }) => status === "preparing" || running > 0)
      ? BUSY_MS
      : QUIET_MS,
});

export const imagesApi = {
  create: (project: string, body: CreateImageRequest) =>
    api.post(`/projects/${project}/images`, { body, schema: imageSettings }),
  save: (project: string, image: string, body: UpdateImageRequest) =>
    api.put(pathOf(project, image), { body, schema: imageSettings }),
  destroy: (project: string, image: string, confirm: string) =>
    api.delete(pathOf(project, image), { body: { confirm } }),
  preview: (project: string, body: PreviewImageRequest) =>
    api.post(`/projects/${project}/images/preview`, { body, schema: imagePreview }),
  revealArguments: (project: string, image: string) =>
    api.post(`${pathOf(project, image)}/arguments/reveal`, { schema: imageArguments }),
  saveSecret: (project: string, image: string, name: string, body: SaveImageSecretRequest) =>
    api.put(`${pathOf(project, image)}/secrets/${name}`, { body, schema: imageSettings }),
  deleteSecret: (project: string, image: string, name: string) =>
    api.delete(`${pathOf(project, image)}/secrets/${name}`, { schema: imageSettings }),
  makeDeployKey: (project: string, image: string) =>
    api.post(`${pathOf(project, image)}/ssh-key`, { schema: imageSettings }),
  deleteDeployKey: (project: string, image: string) =>
    api.delete(`${pathOf(project, image)}/ssh-key`, { schema: imageSettings }),
  makeSignal: (project: string, image: string) =>
    api.post(`${pathOf(project, image)}/signal`, { schema: issuedImageSignal }),
  deleteSignal: (project: string, image: string) =>
    api.delete(`${pathOf(project, image)}/signal`, { schema: imageSettings }),
  look: (project: string, image: string) => api.post(`${pathOf(project, image)}/look`, { schema: imageLook }),
  build: (project: string, image: string, body: StartImageBuildRequest) =>
    api.post(`${pathOf(project, image)}/builds`, { body, schema: imageBuild }),
  cancel: (project: string, image: string, number: number) =>
    api.post(`${pathOf(project, image)}/builds/${number}/cancel`, { schema: imageBuild }),
  again: (project: string, image: string, number: number) =>
    api.post(`${pathOf(project, image)}/builds/${number}/retry`, { schema: imageBuild }),
  giveName: (project: string, image: string, body: GiveImageTagRequest) =>
    api.post(`${pathOf(project, image)}/tags`, { body, schema: actionEntry }),
};

export const imageBuildingApi = {
  addDestination: (body: CreateImageDestinationRequest) =>
    api.post(DESTINATIONS, { body, schema: imageDestination }),
  saveDestination: (id: string, body: UpdateImageDestinationRequest) =>
    api.put(`${DESTINATIONS}/${id}`, { body, schema: imageDestination }),
  checkDestination: (id: string) => api.post(`${DESTINATIONS}/${id}/check`, { schema: imageDestination }),
  removeDestination: (id: string) => api.delete(`${DESTINATIONS}/${id}`),
  saveBuilder: (server: string, body: SaveImageBuilderRequest) =>
    api.put(`${BUILDERS}/${server}`, { body, schema: actionEntry }),
  removeBuilder: (server: string) => api.delete(`${BUILDERS}/${server}`, { schema: actionEntry }),
};

/** Reads the pages again when a build, a name or a server that builds has moved on, whoever asked for it. */
export function useLiveImages(): void {
  const queryClient = useQueryClient();
  useTopic<ActionEntry>(actionsTopic, ({ type }) => {
    if (type.startsWith("image.")) {
      void queryClient.invalidateQueries({ queryKey: imagesKey });
    }
  });
}

/** Whether a member of some projects has an image to see. An administrator has the page either way. */
export function useSeesImages(): boolean {
  const role = useCurrentUser()?.role;
  const { data } = useQuery({ ...imagesQuery, enabled: role === "member", refetchInterval: false });
  return role === "admin" || (data?.items.length ?? 0) > 0;
}
