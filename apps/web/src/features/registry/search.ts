import {
  isRegistryImageName,
  MAX_REGISTRY_IMAGES,
  REGISTRY_PAGE_SIZE,
  type RegistryImageSort,
  registryImageSorts,
} from "@opsifier/contract";
import type { AskedImages } from "./api";

/**
 * What the address of the Images page says: the list as it was searched and sorted, and the image opened from
 * it. An image is here rather than in the path, since its name can hold a `/`.
 */
export interface ImagesSearch {
  search?: string;
  sort?: RegistryImageSort;
  page?: number;
  image?: string;
}

/** The router reads `1234` in an address as a number, and an image can be called that. */
const textOf = (value: unknown): string =>
  typeof value === "string" || typeof value === "number" ? String(value) : "";

const LAST_PAGE = MAX_REGISTRY_IMAGES / REGISTRY_PAGE_SIZE;

export function readImagesSearch(raw: Record<string, unknown>): ImagesSearch {
  const search = textOf(raw.search);
  const image = textOf(raw.image);
  const sort = registryImageSorts.find((known) => known === raw.sort);
  const page = Number(raw.page);
  return {
    ...(search === "" ? {} : { search }),
    ...(sort === undefined || sort === "pushed" ? {} : { sort }),
    ...(Number.isInteger(page) && page > 1 && page <= LAST_PAGE ? { page } : {}),
    ...(isRegistryImageName(image) ? { image } : {}),
  };
}

export const askedImages = ({ search = "", sort = "pushed", page = 1 }: ImagesSearch): AskedImages => ({
  search,
  sort,
  page,
});
