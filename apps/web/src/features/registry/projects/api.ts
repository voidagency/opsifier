import {
  imagesToPull,
  registryShares,
  type SaveRegistryShareRequest,
  savedRegistryShares,
  tagsToPull,
} from "@opsifier/contract";
import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import { registryKey } from "../api";

const shares = (project: string, service: string) =>
  `/projects/${project}/services/${service}/registry/projects`;
const toPull = (project: string) => `/projects/${project}/images-to-pull`;

/** The projects a registry is open to, with how many services count on it. */
export const sharesQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...registryKey(project, service), "projects"] as const,
    queryFn: ({ signal }) => api.get(shares(project, service), { schema: registryShares, signal }),
    staleTime: 0,
  });

export const saveShare = (project: string, service: string, body: SaveRegistryShareRequest) =>
  api.put(shares(project, service), { body, schema: savedRegistryShares });

/** The images a project can take from the registries of its panel, the last sent first. */
export const imagesToPullQuery = (project: string, search: string) =>
  queryOptions({
    queryKey: ["images-to-pull", project, search] as const,
    queryFn: ({ signal }) =>
      api.get(toPull(project), { query: { search, page: 1 }, schema: imagesToPull, signal }),
    staleTime: 0,
    // Another service of the project may be set up right after, on the same images.
    gcTime: 60_000,
  });

/** The versions of one of them, a page at a time. */
export const tagsToPullQuery = (project: string, image: string) =>
  infiniteQueryOptions({
    queryKey: ["images-to-pull", project, "tags", image] as const,
    queryFn: ({ signal, pageParam }) =>
      api.get(`${toPull(project)}/tags`, { query: { image, page: pageParam }, schema: tagsToPull, signal }),
    initialPageParam: 1,
    getNextPageParam: ({ found }, pages) =>
      pages.reduce((sum, { tags }) => sum + tags.length, 0) < found ? pages.length + 1 : undefined,
    staleTime: 0,
    // It answers no to a name that is still being typed, and that is not worth asking twice.
    retry: false,
  });
