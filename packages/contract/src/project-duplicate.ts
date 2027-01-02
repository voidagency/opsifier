import { z } from "zod";
import { projectName } from "./common";
import { setProjectExpiryRequest } from "./project-expiry";
import { isReservedProjectName, RESERVED_PROJECT_NAME_MESSAGE } from "./projects";

/**
 * What a copy takes from the project it copies:
 * - `copy`: the configuration, then the data as it is at that moment. Each database is exported from
 *   its running server and loaded into the copy's, and each volume of an app or a box is copied.
 * - `none`: the configuration alone. The copy's databases and volumes start empty.
 */
export const duplicateDataModes = ["copy", "none"] as const;
export const duplicateDataMode = z.enum(duplicateDataModes);
export type DuplicateDataMode = z.infer<typeof duplicateDataMode>;

/** POST /api/v1/projects/{project}/duplicate */
export const duplicateProjectRequest = z.object({
  /** The copy's name. The checks of a new project apply. */
  name: projectName.refine((name) => !isReservedProjectName(name), RESERVED_PROJECT_NAME_MESSAGE),
  data: duplicateDataMode.default("copy"),
  /** Deploys the copy's services once its data is in. Off leaves everything ready and stopped. */
  deploy: z.boolean().default(true),
  /** Makes the copy ephemeral, as for a new project. */
  expiry: setProjectExpiryRequest.optional(),
  /**
   * Closes the copy's networks, as for a new project: it writes to nobody in the place of its original. Left out,
   * the copy is closed when the original is.
   */
  closedNetwork: z.boolean().optional(),
  /**
   * Gives the copy a mailbox on each of its servers, before anything else in it starts: what its services send to
   * the mail servers that their variables name is kept there, and reaches nobody. It runs even when nothing else is
   * deployed, for whoever starts the rest. A project that has a mailbox has it copied either way, without its
   * messages.
   */
  holdMail: z.boolean().optional(),
  /**
   * Makes no copy on a server that is over its limits for ephemeral projects, even where they hold nobody back: for
   * whatever makes copies by itself. Left out, those limits count as each server has them.
   */
  onlyWithRoom: z.boolean().optional(),
});
export type DuplicateProjectRequest = z.input<typeof duplicateProjectRequest>;
export type DuplicateProjectFields = z.output<typeof duplicateProjectRequest>;

export const duplicateActionType = "project.duplicate";

/** The steps of a duplication, as its Action reports them. */
export const duplicatePhases = ["copy-volumes", "copy-databases", "deploy-copy"] as const;
