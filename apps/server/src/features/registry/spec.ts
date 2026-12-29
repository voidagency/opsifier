import { registryAccessLevel } from "@opsifier/contract";
import { z } from "zod";

/** The password of the account the panel itself uses is sealed with this context. */
export const REGISTRY_PANEL_PASSWORD_CONTEXT = "registry-panel-password";

/** The one volume of a registry: its images, and what it knows of them. */
export const REGISTRY_VOLUME = "data";
export const REGISTRY_DATA_PATH = "/var/lib/registry";

/** Of the password, only what checks it is kept: whoever loses theirs is given another. */
export const storedRegistryAccess = z.object({
  id: z.string(),
  name: z.string(),
  images: z.array(z.string()),
  level: registryAccessLevel,
  passwordHash: z.string(),
  createdAt: z.iso.datetime(),
  createdBy: z.string().nullable().default(null),
  passwordSince: z.iso.datetime(),
  expiresAt: z.iso.datetime().nullable().default(null),
});
export type StoredRegistryAccess = z.infer<typeof storedRegistryAccess>;

export const storedRegistry = z.object({
  /** The panel's own account, which reads and deletes. Nobody is ever shown it. */
  sealedPanelPassword: z.string(),
  panelPasswordHash: z.string(),
  accesses: z.array(storedRegistryAccess).default([]),
});
export type StoredRegistry = z.infer<typeof storedRegistry>;

/** An access whose end has passed opens nothing, and stays listed until somebody removes it. */
export const hasEnded = ({ expiresAt }: Pick<StoredRegistryAccess, "expiresAt">, now: number): boolean =>
  expiresAt !== null && Date.parse(expiresAt) <= now;
