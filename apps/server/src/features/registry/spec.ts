import {
  DEFAULT_REGISTRY_DOWNLOADED_DAYS,
  registryAccessLevel,
  registryCleanupRule,
  registryCleanupRun,
} from "@opsifier/contract";
import { z } from "zod";

/** The password of the account the panel itself uses is sealed with this context. */
export const REGISTRY_PANEL_PASSWORD_CONTEXT = "registry-panel-password";
/** And with this one, the password a copy reads the registry it copies with. */
export const REGISTRY_COPY_PASSWORD_CONTEXT = "registry-copy-password";
/** And with this one, the password the services of this panel take their images with. */
export const REGISTRY_SERVICES_PASSWORD_CONTEXT = "registry-services-password";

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

const count = z.number().int().min(0);

/** Which versions leave by themselves, whether somebody agreed to that, and what came of it lately. */
export const storedCleanup = z.object({
  rules: z.array(registryCleanupRule).default([]),
  production: z.array(z.string()).default([]),
  downloadedDays: count.default(DEFAULT_REGISTRY_DOWNLOADED_DAYS),
  untaggedDays: count.nullable().default(null),
  /** Whoever agreed to what these rules take away. Other rules take somebody to agree again. */
  accepted: z.object({ at: z.iso.datetime(), by: z.string().nullable() }).nullable().default(null),
  /** One night had far more to take away than the others: nothing leaves until somebody agrees to it. */
  stopped: z.boolean().default(false),
  /** The last day they were gone by or meant to be, `YYYY-MM-DD` in UTC. */
  day: z.string().nullable().default(null),
  last: registryCleanupRun
    .extend({ untagged: count.default(0) })
    .nullable()
    .default(null),
  /** How many days in a row nothing could be done. */
  skippedDays: count.default(0),
  /** How many versions left on each of the last nights, the latest first. */
  nights: z.array(count).default([]),
  /** The same for what had no tag, without what there was when somebody agreed. */
  untaggedNights: z.array(count).default([]),
  /** How much had no tag when somebody agreed, less what has left since: as much is expected to go. */
  untaggedAgreed: count.default(0),
});
export type StoredCleanup = z.infer<typeof storedCleanup>;

/** An address a registry answers on, as the one that takes its place has to answer on it. */
export const storedAddress = z.object({
  host: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,252}$/),
  https: z.boolean(),
  certificateResolver: z.string().nullable().default(null),
  isPrimary: z.boolean(),
});
export type StoredAddress = z.infer<typeof storedAddress>;

/** The images one project of this panel can take with no password to type. Null stands for every project. */
export const storedShare = z.object({
  project: z.string().nullable(),
  images: z.array(z.string()),
  /** A project made later under the same name is not the one this was given to. */
  since: z.iso.datetime(),
});
export type StoredShare = z.infer<typeof storedShare>;

/** What a copy takes over with the place of its original. Of the passwords, only what checks them. */
export const storedStandby = z.object({
  accesses: z.array(storedRegistryAccess),
  cleanup: storedCleanup,
  addresses: z.array(storedAddress),
  shares: z.array(storedShare).default([]),
});
export type StoredStandby = z.infer<typeof storedStandby>;

/** The registry another one copies, and what it has to know to do so and to replace it. */
export const storedCopyOf = z.object({
  /** The service's own, which outlives a rename and a move. */
  id: z.string(),
  /** What it was last called. */
  projectName: z.string(),
  serviceName: z.string(),
  /** Of the account the copy reads with. It was drawn here, and never leaves this server. */
  sealedPassword: z.string(),
  passwordHash: z.string(),
  /** Where the copy finds it. Null while there is no way to it. */
  url: z.string().nullable().default(null),
  standby: storedStandby.nullable().default(null),
  /** The last time it had everything. Saved now and then, for one that starts again to know. */
  currentAt: z.iso.datetime().nullable().default(null),
  /**
   * It was not compared with that one yet. What it has may be from the time it had the place itself, or
   * copied another, and be nowhere else.
   */
  isNew: z.boolean().default(true),
  /** It had the place itself since it last copied one, and may have been sent then what no other has. */
  hadPlace: z.boolean().default(false),
  /**
   * It is taking the place of the other: it lets in whoever that one did, and copies nothing. The panel looks
   * through the address with a password it draws for that, of which this is what checks it.
   */
  serving: z.object({ tryHash: z.string() }).nullable().default(null),
});
export type StoredCopyOf = z.infer<typeof storedCopyOf>;

export const storedRegistry = z.object({
  /** The panel's own account, which reads and deletes. Nobody is ever shown it. */
  sealedPanelPassword: z.string(),
  panelPasswordHash: z.string(),
  accesses: z.array(storedRegistryAccess).default([]),
  cleanup: storedCleanup.prefault({}),
  /** The registries that copy this one, by the id of their service. Each has an account that only reads. */
  copies: z.array(z.object({ id: z.string(), passwordHash: z.string() })).default([]),
  copyOf: storedCopyOf.nullable().default(null),
  /** Until then nobody pushes: a copy is taking its place. It opens again by itself. */
  heldUntil: z.iso.datetime().nullable().default(null),
  /** Since when it stands in for others, which knew when its older versions were sent. */
  inheritedAt: z.iso.datetime().nullable().default(null),
  /** The projects of this panel whose services take their images here. */
  shares: z.array(storedShare).default([]),
  /**
   * The account those services sign in with, which reads what the shares open together. Null while there is no
   * share. Its password is drawn here, given to the servers whose services need it and to the copy that takes
   * the place, and shown to nobody.
   */
  services: z.object({ sealedPassword: z.string(), passwordHash: z.string() }).nullable().default(null),
});
export type StoredRegistry = z.infer<typeof storedRegistry>;

/** What it opens to the projects of its panel: what its original did, for a copy that is taking its place. */
export const sharesNow = ({ shares, copyOf }: Pick<StoredRegistry, "shares" | "copyOf">): StoredShare[] =>
  copyOf === null || copyOf.serving === null ? shares : (copyOf.standby?.shares ?? []);

/** Whether nobody pushes to it at this moment, for a copy is taking its place. */
export const isHeldAt = ({ heldUntil }: Pick<StoredRegistry, "heldUntil">, now: number): boolean =>
  heldUntil !== null && now < Date.parse(heldUntil);

/** An access whose end has passed opens nothing, and stays listed until somebody removes it. */
export const hasEnded = ({ expiresAt }: Pick<StoredRegistryAccess, "expiresAt">, now: number): boolean =>
  expiresAt !== null && Date.parse(expiresAt) <= now;
