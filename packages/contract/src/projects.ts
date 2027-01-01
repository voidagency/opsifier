import { z } from "zod";
import { projectName } from "./common";
import { projectExpiry, setProjectExpiryRequest } from "./project-expiry";
import { serviceSource } from "./service-tabs/source";
import { serviceSummary } from "./services";

export const projectPath = z.object({ project: projectName });

/**
 * Names no new project can take. The server keeps every version it deploys as an image under
 * `opsifier/releases/`, where a project's own builds would go too. A project that took one before it
 * was reserved keeps it, so only creating a project checks this, never `projectName`.
 */
export const reservedProjectNames: readonly string[] = ["releases"];

export const isReservedProjectName = (name: string): boolean => reservedProjectNames.includes(name);

export const RESERVED_PROJECT_NAME_MESSAGE = "This name is reserved";

/** POST /api/v1/projects */
export const createProjectRequest = z.object({
  name: projectName.refine((name) => !isReservedProjectName(name), RESERVED_PROJECT_NAME_MESSAGE),
  /** Makes it ephemeral from the start. */
  expiry: setProjectExpiryRequest.optional(),
  /**
   * Closes its networks: nothing that runs in it reaches the Internet, another network or a mail server, and it
   * publishes no port. Its sites still answer through the proxy. Decided here, once and for all.
   */
  closedNetwork: z.boolean().optional(),
});
export type CreateProjectRequest = z.infer<typeof createProjectRequest>;

/** A project on its way from one server to another, by the names of their nodes, or `main`. */
export const projectMoving = z.object({
  from: z.string(),
  to: z.string(),
  /** The one service that is on its way. Null when it is everything the project had there. */
  service: z.string().nullable().default(null),
  /** The Action that moves it, whose log says where it is at. */
  actionId: z.string().nullable(),
});
export type ProjectMoving = z.infer<typeof projectMoving>;

/** One project and its services. Environment variables are fetched separately. */
export const projectSummary = z.object({
  name: z.string(),
  createdAt: z.iso.datetime(),
  /** Null on a project that stays, and from a panel older than ephemeral projects. */
  expiry: projectExpiry.nullable().default(null),
  /** Set while its data goes to another server: nothing can be changed in it until it is there. */
  moving: projectMoving.nullish(),
  /** Whether nothing that runs in it leaves the server. Left out for a project that isn't closed. */
  closedNetwork: z.boolean().optional(),
  /** What it was copied from, when it is a sandbox. Left out for any other project. */
  sandboxOf: z.string().optional(),
  services: z.array(serviceSummary),
});
export type ProjectSummary = z.infer<typeof projectSummary>;

/** GET /api/v1/projects */
export const projectList = z.object({ projects: z.array(projectSummary) });
export type ProjectList = z.infer<typeof projectList>;

/** The body of a destructive request: the name, typed again and checked on the server. */
export const destroyRequest = z.object({ confirm: z.string().min(1, "Required") });
export type DestroyRequest = z.infer<typeof destroyRequest>;

/** GET /api/v1/projects/{project}/schema: a portable description, with every secret left out. */
export const projectSchemaDocument = z.object({
  services: z.array(
    z.object({
      type: z.string(),
      data: z.object({
        projectName: z.string(),
        serviceName: z.string(),
        source: z
          .union([
            z.object({ type: z.literal("image"), image: z.string(), username: z.string().nullable() }),
            serviceSource,
          ])
          .nullable(),
        deploy: z.object({
          command: z.string().nullable(),
          replicas: z.number().int(),
          zeroDowntime: z.boolean(),
        }),
        domains: z.array(
          z.object({
            host: z.string(),
            https: z.boolean(),
            path: z.string(),
            port: z.number().int(),
            internalProtocol: z.string(),
            middlewares: z.array(z.string()),
            certificateResolver: z.string(),
            wildcard: z.boolean(),
          }),
        ),
      }),
    }),
  ),
});
export type ProjectSchemaDocument = z.infer<typeof projectSchemaDocument>;
