import {
  type CreateRegistryAccessRequest,
  type CreateRegistryRequest,
  deletedRegistryTag,
  imageUsers,
  type RegistryImageSort,
  registryAccessList,
  registryAccessWithPassword,
  registryImageDetail,
  registryImagePage,
  registryOverview,
  removedRegistryAccess,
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

export const registryApi = {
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
