import {
  boxBuildEntry,
  boxHooks,
  boxManifest,
  boxModulesConfig,
  boxPresetId,
  boxProcess,
} from "@opsifier/contract";
import { z } from "zod";

/** What a token is worth: only its hash is kept, so it can't be read back, only proved. */
const storedIdeToken = z.object({
  hash: z.string(),
  /** The account that issued it, so a change to that account can end it. */
  createdBy: z.string().nullable().default(null),
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type StoredIdeToken = z.infer<typeof storedIdeToken>;

/**
 * The repository the box works on, and what the panel holds to read it and send to it. Both credentials
 * stay sealed here and are only ever used by the panel: nothing in the box gets to see them.
 */
const storedRepository = z.object({
  url: z.string(),
  /** Where in the workspace, where `.` is the workspace itself. */
  folder: z.string().default("."),
  sshKey: z
    .object({ sealedPrivateKey: z.string(), publicKey: z.string(), createdAt: z.string() })
    .nullable()
    .default(null),
  token: z
    .object({ username: z.string(), sealedToken: z.string(), savedAt: z.string() })
    .nullable()
    .default(null),
});
export type StoredRepository = z.infer<typeof storedRepository>;

export const REPOSITORY_TOKEN_CONTEXT = "box-repository-token";

/** What a box keeps of its repository where its credentials are not to follow: the address alone. */
export const withoutRepositoryAccess = (repository: StoredRepository | null): StoredRepository | null =>
  repository === null ? null : { ...repository, sshKey: null, token: null };

/**
 * The `box` field of a service's spec, set only on a box. The rest of the row is the same as an App's:
 * a generated Dockerfile source, the workspace as a named volume, one stop-first task.
 */
export const storedBox = z.object({
  modules: boxModulesConfig.prefault({}),
  processes: z.array(boxProcess).default([]),
  hooks: boxHooks.prefault({}),
  preset: boxPresetId.nullable().default(null),
  ide: z
    .object({
      enabled: z.boolean().default(false),
      token: storedIdeToken.nullable().default(null),
    })
    .prefault({}),
  repository: storedRepository.nullable().default(null),
  /** What the last successful build contains. Null until one has finished. */
  built: boxManifest.nullable().default(null),
  /** Newest first. */
  history: z.array(boxBuildEntry).default([]),
});
export type StoredBox = z.infer<typeof storedBox>;
