import {
  deploySettings,
  maintenanceSettings,
  mountSpec,
  portSpec,
  redirectsSpec,
  resourcesSpec,
  storedBasicAuthEntry,
  storedBasicAuthException,
} from "@opsifier/contract";
import { z } from "zod";
import { storedBox } from "../box/spec";
import { storedCompose } from "../compose/spec";
import { type StoredDatabase, storedDatabase } from "../databases/spec";
import { storedMailbox } from "../mailbox/spec";
import { storedRegistry } from "../registry/spec";
import { storedScript } from "../service-tabs/scripts/stored";
import { type StoredImageSource, storedBuildState, storedSource } from "../service-tabs/source/stored";
import { storedStudioFolders } from "../studio/stored";
import { storedReferences, storedTemplateRef } from "../templates/spec";

export type { StoredDatabase };

/** The password is sealed with this context, whichever service it belongs to. */
export const REGISTRY_PASSWORD_CONTEXT = "registry-password";

/** A basic auth user's password, kept so that it can be shown again. */
export const BASIC_AUTH_PASSWORD_CONTEXT = "basic-auth-password";

export type { StoredImageSource };

/**
 * The `spec` column of an App service. Each tab owns one field, whose schema lives in that tab's
 * contract file, so a tab can grow without touching the others.
 */
export const appServiceSpec = z.object({
  source: storedSource.nullable().default(null),
  build: storedBuildState.prefault({}),
  /** The container's variables, as sealed dotenv text. Empty when there are none. */
  sealedEnv: z.string().default(""),
  /** Values this service's configuration used to hold, sealed, so that output can go on hiding them. */
  sealedRetired: z.string().nullable().default(null),
  /** Set from the Environment tab. Without it, a value that looks like `$(PROJECT_NAME)` stays as typed. */
  envInterpolation: z.boolean().default(false),
  notes: z.string().default(""),
  notesHidden: z.boolean().default(false),
  stopped: z.boolean().default(false),
  deploy: deploySettings.prefault({}),
  resources: resourcesSpec.prefault({}),
  mounts: z.array(mountSpec).default([]),
  ports: z.array(portSpec).default([]),
  scripts: z.array(storedScript).default([]),
  /** Set on database services, which reuse every other field here. */
  database: storedDatabase.nullable().default(null),
  /** Set on Compose stacks, which reuse every other field here. */
  compose: storedCompose.nullable().default(null),
  /** Set on a box, which reuses every other field here. */
  box: storedBox.nullable().default(null),
  /** Set on an image registry, which reuses every other field here. */
  registry: storedRegistry.nullable().default(null),
  /** Set on a mailbox, which reuses every other field here. */
  mailbox: storedMailbox.nullable().default(null),
  /** Sealed values and databases this service's environment refers to. Usually from a template. */
  references: storedReferences.prefault({}),
  /** The services this one is a copy of, the latest last: it goes on answering to their names as well. */
  copyOf: z.array(z.object({ project: z.string(), service: z.string() })).default([]),
  /** The folders this service reads from a repository the Studio works on, in place of its image's. */
  studio: storedStudioFolders.nullable().default(null),
  /** Set when a template created this service. */
  template: storedTemplateRef.nullable().default(null),
  redirects: redirectsSpec,
  basicAuth: z.array(storedBasicAuthEntry).default([]),
  /**
   * Requests that reach the service without its basic auth. Nothing while it has no users. Each is
   * read on its own: one this panel can't read, such as one of a kind a later version added, is left
   * out and asks for the password again, and the service stays readable.
   */
  basicAuthExceptions: z
    .array(z.unknown())
    .transform((items) =>
      items.flatMap((item) => {
        const parsed = storedBasicAuthException.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      }),
    )
    .default([]),
  maintenance: maintenanceSettings.prefault({}),
});
export type AppServiceSpec = z.infer<typeof appServiceSpec>;
