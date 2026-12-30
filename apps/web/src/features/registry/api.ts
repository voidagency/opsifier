import {
  actionEntry,
  type CreateRegistryAccessRequest,
  type CreateRegistryCopyRequest,
  type CreateRegistryRequest,
  deletedRegistryTag,
  imageUsers,
  type RegistryCleanupSettings,
  type RegistryImageSort,
  registryAccessList,
  registryAccessWithPassword,
  registryCleanup,
  registryCleanupPreview,
  registryCopies,
  registryImageDetail,
  registryImagePage,
  registryOverview,
  registryTagFamilies,
  removedRegistryAccess,
  type SwitchRegistryRequest,
  savedRegistryAccess,
  serviceDetail,
  type UpdateRegistryAccessRequest,
} from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { serviceKey } from "../services/api";

const base = (project: string, service: string) => `/projects/${project}/services/${service}/registry`;

export const registryKey = (project: string, service: string) =>
  [...serviceKey(project, service), "registry"] as const;

/** While something is under way, the page asks again soon enough for nobody to reload it. */
const SOON_MS = 3_000;
const LATER_MS = 30_000;

export const registryQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...registryKey(project, service), "overview"] as const,
    queryFn: ({ signal }) => api.get(base(project, service), { schema: registryOverview, signal }),
    staleTime: 0,
    refetchInterval: ({ state: { data } }) =>
      data?.state === "starting" || data?.settings === "pending" ? SOON_MS : LATER_MS,
  });

export interface AskedImages {
  search: string;
  sort: RegistryImageSort;
  page: number;
}

/** One that did not answer is asked again by itself: it may only be starting. */
const untilItAnswers = ({ state }: { state: { status: string } }) =>
  state.status === "error" ? SOON_MS : false;

export const imagesQuery = (project: string, service: string, asked: AskedImages) =>
  queryOptions({
    queryKey: [...registryKey(project, service), "images", asked] as const,
    queryFn: ({ signal }) =>
      api.get(`${base(project, service)}/images`, { query: { ...asked }, schema: registryImagePage, signal }),
    staleTime: 0,
    refetchInterval: untilItAnswers,
  });

export const imageQuery = (project: string, service: string, name: string) =>
  queryOptions({
    queryKey: [...registryKey(project, service), "image", name] as const,
    queryFn: ({ signal }) =>
      api.get(`${base(project, service)}/image`, { query: { name }, schema: registryImageDetail, signal }),
    staleTime: 0,
  });

/** The services of every server that use an image, under any of the registry's addresses. */
export const imageUsersQuery = (addresses: readonly string[], name: string) =>
  queryOptions({
    queryKey: ["image-users", addresses, name] as const,
    queryFn: ({ signal }) =>
      api.get("/image-users", {
        query: { image: addresses.map((address) => `${address}/${name}`).join(",") },
        schema: imageUsers,
        signal,
      }),
    enabled: addresses.length > 0,
    staleTime: 0,
  });

export const accessesQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...registryKey(project, service), "accesses"] as const,
    queryFn: ({ signal }) =>
      api.get(`${base(project, service)}/accesses`, { schema: registryAccessList, signal }),
    staleTime: 0,
  });

export const cleanupQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...registryKey(project, service), "cleanup"] as const,
    queryFn: ({ signal }) =>
      api.get(`${base(project, service)}/cleanup`, { schema: registryCleanup, signal }),
    staleTime: 0,
    refetchInterval: LATER_MS,
  });

/** A registry and its copies, asked of any of them. */
export const copiesQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...registryKey(project, service), "copies"] as const,
    queryFn: ({ signal }) => api.get(`${base(project, service)}/copies`, { schema: registryCopies, signal }),
    staleTime: 0,
    refetchInterval: ({ state: { data } }) =>
      data !== undefined &&
      (data.switching !== null || data.copies.some(({ state }) => state === "waiting" || state === "copying"))
        ? SOON_MS
        : LATER_MS,
  });

/** Thousands of versions take a registry a while to go through. It is asked again until it has. */
const untilItHasRead = ({ state: { data } }: { state: { data: { status: string } | undefined } }) =>
  data?.status === "reading" ? SOON_MS : false;

export const tagFamiliesQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...registryKey(project, service), "tag-families"] as const,
    queryFn: ({ signal }) =>
      api.get(`${base(project, service)}/cleanup/tags`, { schema: registryTagFamilies, signal }),
    refetchInterval: untilItHasRead,
  });

/** What rules would take away. `look` tells one time somebody asked from the next. */
export const cleanupPreviewQuery = (
  project: string,
  service: string,
  { settings, look }: { settings: RegistryCleanupSettings; look: number },
) =>
  queryOptions({
    queryKey: [...registryKey(project, service), "cleanup-preview", settings, look] as const,
    queryFn: ({ signal }) =>
      api.post(`${base(project, service)}/cleanup/preview`, {
        body: settings,
        schema: registryCleanupPreview,
        signal,
      }),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    refetchInterval: untilItHasRead,
  });

export const registryApi = {
  saveCleanup: (project: string, service: string, body: RegistryCleanupSettings) =>
    api.put(`${base(project, service)}/cleanup`, { body, schema: registryCleanup }),
  acceptCleanup: (project: string, service: string, list: string) =>
    api.post(`${base(project, service)}/cleanup/acceptance`, { body: { list }, schema: actionEntry }),
  stopCleanup: (project: string, service: string) =>
    api.delete(`${base(project, service)}/cleanup/acceptance`, { schema: registryCleanup }),
  /** Asked of the original. */
  makeCopy: (project: string, service: string, body: CreateRegistryCopyRequest) =>
    api.post(`${base(project, service)}/copies`, { body, schema: registryCopies }),
  /** These three are asked of the copy. */
  checkCopy: (project: string, service: string) =>
    api.post(`${base(project, service)}/copy/check`, { schema: registryCopies }),
  agreeToRemovals: (project: string, service: string, versions: number) =>
    api.post(`${base(project, service)}/copy/removals`, { body: { versions }, schema: registryCopies }),
  switchToCopy: (project: string, service: string, body: SwitchRegistryRequest) =>
    api.post(`${base(project, service)}/copy/switch`, { body, schema: actionEntry }),
  create: (project: string, body: CreateRegistryRequest) =>
    api.post(`/projects/${project}/registries`, { body, schema: serviceDetail }),
  deleteTag: (project: string, service: string, image: string, tag: string) =>
    api.delete(`${base(project, service)}/tags`, {
      body: { image, tag, confirm: tag },
      schema: deletedRegistryTag,
    }),
  createAccess: (project: string, service: string, body: CreateRegistryAccessRequest) =>
    api.post(`${base(project, service)}/accesses`, { body, schema: registryAccessWithPassword }),
  updateAccess: (project: string, service: string, id: string, body: UpdateRegistryAccessRequest) =>
    api.put(`${base(project, service)}/accesses/${id}`, { body, schema: savedRegistryAccess }),
  renewPassword: (project: string, service: string, id: string) =>
    api.post(`${base(project, service)}/accesses/${id}/password`, { schema: registryAccessWithPassword }),
  removeAccess: (project: string, service: string, id: string, name: string) =>
    api.delete(`${base(project, service)}/accesses/${id}`, {
      body: { confirm: name },
      schema: removedRegistryAccess,
    }),
};
