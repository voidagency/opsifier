import { z } from "zod";

/**
 * What the Studio adds to a site of a copied project: the folders of a repository that the site reads in place of
 * its own image's. Kept apart from the service's mounts, which are for whoever runs it to change.
 */
export const storedStudioFolders = z.object({
  /** The Studio project they come from, by its preview's identifier. */
  app: z.string(),
  /** That project's folder on this server. */
  hostDir: z.string(),
  folders: z.array(z.object({ from: z.string(), to: z.string() })),
  /** Has PHP look at its files again at each request. */
  php: z.boolean().default(false),
});
export type StoredStudioFolders = z.infer<typeof storedStudioFolders>;
