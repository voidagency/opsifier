import { z } from "zod";
import { projectName, resourceName } from "./common";
import { GITHUB_HOST, studioBranch } from "./studio-git";

/** The versions of Node a preview can run its project's development server with. */
export const STUDIO_NODE_VERSIONS = ["22", "24", "26"] as const;

const FOLDER_PART = /^[A-Za-z0-9_@.+-]+$/;

/** Whether a folder is one of the repository's, from its root: never above it, nor in Git's own. */
export const isRepositoryFolder = (folder: string): boolean =>
  folder === "" ||
  folder
    .split("/")
    .every((part) => FOLDER_PART.test(part) && !/^\.{1,2}$/.test(part) && part.toLowerCase() !== ".git");

/** A folder of the repository, such as apps/site. Empty for its root. */
export const repositoryFolder = z
  .string()
  .trim()
  .max(200)
  .refine(isRepositoryFolder, "A folder of the repository, such as apps/site");

/** One line of shell. */
export const commandLine = z
  .string()
  .trim()
  .min(1, "Required")
  .max(500, "At most 500 characters")
  .regex(/^[^\r\n\0]+$/, "One line");

/** The name a site expects to be asked for, when it answers by name. */
export const siteName = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/,
    "A name, such as www.example.com",
  );

/**
 * What a project's preview runs when it is not the Studio's own Vite: the project's development server,
 * whichever it is, behind a window of the panel's that adds the Studio's inspector to its pages.
 */
export const studioSetup = z.strictObject({
  /** The folder it runs in, from the repository's root. */
  directory: repositoryFolder.default(""),
  node: z.enum(STUDIO_NODE_VERSIONS).default("24"),
  /** What installs its packages, from the folder of the lockfile. Null goes by that lockfile. */
  install: commandLine.nullable().default(null),
  /** What starts it. `PORT` says which port to listen on; the packages' own commands are found by name. */
  command: commandLine,
  port: z.number().int().min(1024).max(65535).default(3000),
  /** The name it is asked by, when it does not answer to the preview's own address. */
  host: siteName.nullable().default(null),
});
export type StudioSetup = z.infer<typeof studioSetup>;
export type StudioSetupRequest = z.input<typeof studioSetup>;

/** POST /api/v1/studio/projects/look: what a repository holds that a preview can run, before it is added. */
export const lookAtRepositoryRequest = z.strictObject({
  repository: z.string().trim().min(1, "Required").max(300),
  /** The repository's default branch when left out. */
  branch: studioBranch.optional(),
});
export type LookAtRepositoryRequest = z.input<typeof lookAtRepositoryRequest>;

/** A development server found in a repository, from its `package.json` files. */
export const studioServerFound = z.object({
  /** The folder it runs in, from the repository's root. */
  directory: z.string(),
  /** The name its `package.json` gives. */
  packageName: z.string().nullable(),
  /** What it is made with, such as Next.js. Null when only a script's name says there is a server. */
  framework: z.string().nullable(),
  /** What a preview would run. Null for a Vite project at the repository's root, which the Studio runs its own way. */
  setup: studioSetup.nullable(),
});
export type StudioServerFound = z.infer<typeof studioServerFound>;

/**
 * A service of a project that was made with « Duplicate ». The Studio changes how such a service runs, so that a
 * page shows with the rest of its site, its contents included: only in a copy, never in the project it came from.
 */
export const studioPlace = z.strictObject({ project: projectName, service: resourceName });
export type StudioPlace = z.infer<typeof studioPlace>;

/** A service of a copied project that a project of the Studio can work in. */
export const studioPlaceFound = studioPlace.extend({
  /** Whether it is stopped at the moment. */
  stopped: z.boolean(),
  /** The port it is asked for at: by its main domain, or else by what its project says of it. Null when nothing does. */
  port: z.number().int().nullable(),
  /** The first address it answers on. */
  address: z.string().nullable(),
});
export type StudioPlaceFound = z.infer<typeof studioPlaceFound>;

export const studioLook = z.object({
  repository: z.object({ host: z.string(), label: z.string(), url: z.string() }),
  /** The branch that was looked at. */
  branch: z.string(),
  /** What a project from it would be called. */
  name: z.string(),
  /** What a preview can run, the most likely first. */
  servers: z.array(studioServerFound),
  /** The services of copied projects it can work in, its contents next to it. */
  places: z.array(studioPlaceFound).default([]),
});
export type StudioLook = z.infer<typeof studioLook>;

/**
 * The branch offered to a project's changes when it is added: one of its own, for a person to merge. Null,
 * the branch it starts from, for what the Studio has always taken: a Vite project of GitHub's.
 */
export const offeredBranch = (found: StudioLook, server: StudioServerFound | undefined): string | null =>
  found.repository.host === GITHUB_HOST && server?.setup === null ? null : `studio/${found.name}`;
