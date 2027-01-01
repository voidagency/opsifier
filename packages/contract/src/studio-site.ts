import { z } from "zod";
import { resourceName } from "./common";
import { containerPath } from "./service-tabs/storage";
import { commandLine, repositoryFolder, siteName, studioPlace } from "./studio-setup";

const isWithin = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);

/** A folder of the repository, and the one of the site's container that it takes the place of. The site only reads it. */
export const studioFolder = z.strictObject({ from: repositoryFolder, to: containerPath });
export type StudioFolder = z.infer<typeof studioFolder>;

/**
 * A site that goes on running its own image, in a copied project, and reads some of its folders from the
 * repository: what an interpreted site needs for a change to show without building its image again.
 */
export const studioSite = studioPlace.extend({
  folders: z
    .array(studioFolder)
    .min(1, "Give at least one folder")
    .max(20, "At most 20 folders")
    .refine(
      (folders) =>
        folders.every(({ to }, index) =>
          folders.every((other, at) => at === index || !isWithin(to, other.to)),
        ),
      "Two folders can't go to the same place, nor one inside another",
    ),
  /** What the preview shows, when people see the site through another service of the copy. */
  shows: z
    .strictObject({ service: resourceName, port: z.number().int().min(1).max(65535) })
    .nullable()
    .default(null),
  /** The name the site is asked by, when it does not answer to the preview's own address. */
  host: siteName.nullable().default(null),
  /** A line of shell its container runs so that a change shows: what empties its caches, usually. */
  refresh: commandLine.nullable().default(null),
  /** Has PHP look at its files again at each request: production images often keep them as they first were. */
  php: z.boolean().default(false),
});
export type StudioSite = z.infer<typeof studioSite>;
export type StudioSiteRequest = z.input<typeof studioSite>;

/** PUT .../studio/site: which folders the site reads from the repository, and how its changes show. */
export const saveStudioSiteRequest = z.strictObject({
  site: studioSite.omit({ project: true, service: true }),
});
export type SaveStudioSiteRequest = z.input<typeof saveStudioSiteRequest>;

/** POST .../studio/refresh: how the site's own command ended, and what it printed. */
export const studioRefresh = z.object({
  ok: z.boolean(),
  /** Null when it did not end in time. */
  code: z.number().int().nullable(),
  output: z.string(),
});
export type StudioRefresh = z.infer<typeof studioRefresh>;
