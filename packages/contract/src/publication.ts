import { z } from "zod";
import { mergePolicy } from "./project-profile";

const id = z.string().regex(/^[A-Za-z0-9]{1,64}$/);
export const publicationGrant = z.strictObject({
  sourceId: id,
  account: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-zA-Z0-9._ -]+$/)
    .refine((v) => !/(token|secret|gh[pousr]_|github_pat|[a-zA-Z0-9]{32})/i.test(v)),
  kind: z.enum(["github-installation", "bitbucket-repository", "bitbucket-account"]),
  prefixes: z
    .array(z.string().regex(/^[a-z][a-z0-9_-]{1,30}\/\*$/))
    .min(1)
    .max(10)
    .default(["security/*", "opsifier/*"]),
  expiresAt: z.iso.datetime(),
});
export const grantRequest = publicationGrant.extend({
  credential: z
    .string()
    .min(1)
    .max(4096)
    .regex(/^[!-~]+$/),
  username: z
    .string()
    .max(254)
    .regex(/^[a-zA-Z0-9@._+-]+$/)
    .optional(),
});
export type PublicationGrant = z.infer<typeof publicationGrant>;
export type GrantRequest = z.infer<typeof grantRequest>;
export const publicationProvider = z.enum(["github", "bitbucket"]);
export const pullRecord = z.object({
  id: z.number().int().positive(),
  provider: publicationProvider,
  repository: z.string(),
  branch: z.string(),
  base: z.string(),
  baseSha: z.string(),
  head: z.string(),
  advisory: z.string(),
  runId: z.string(),
  state: z.enum(["open", "merged", "closed"]),
  updatedAt: z.iso.datetime(),
});
export type PullRecord = z.infer<typeof pullRecord>;
export const publicationState = z.object({
  grants: z.array(publicationGrant),
  pulls: z.array(pullRecord),
  merge: mergePolicy.nullable(),
});
export type PublicationState = z.infer<typeof publicationState>;
