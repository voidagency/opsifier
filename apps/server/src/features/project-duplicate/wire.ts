import {
  duplicateProjectRequest,
  MAX_MAILBOX_HOSTS,
  MAX_SERVICES_PER_PROJECT,
  sandboxLimits,
} from "@opsifier/contract";
import { z } from "zod";
import { actionSource } from "../../core/actions/source";

/**
 * What the panel asks each server that has a part of a project it copies, and what that server answers. The
 * panel is always one end of it, both run the same version, and nothing here is secret: a service's
 * settings are read and written on the server they are on.
 */

const name = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);
const text = z.string().max(1000);

const heldMail = z.object({
  /** The mail servers it answers for in the copy. */
  hosts: z.array(z.string().max(253)).max(MAX_MAILBOX_HOSTS),
  /** Whether the copy is given it, for a source that has none there. */
  isGiven: z.boolean(),
});

/** One service of the copy, and what it takes from the source. */
export const plannedService = z.object({
  name,
  /** Volumes whose files are copied. */
  volumes: z.array(z.string().min(1).max(255)),
  /** Whether it is a database, which comes before what connects to it. */
  isDatabase: z.boolean(),
  /** Whether the database server's data is exported and loaded into the copy. */
  database: z.boolean(),
  /** Whether that database, when it is down, may be started for as long as it is read. */
  startable: z.boolean(),
  /** Whether it was built from an uploaded archive, which the copy needs too. */
  upload: z.boolean(),
  /** Whether it ran in the source, so that the copy runs too. */
  deploy: z.boolean(),
  /** Whether it has a way to the server itself, which its copy gets as well. */
  reachesServer: z.boolean(),
  /** Whether it works in a database out of the project, or in a folder of the server: its copy has the same one. */
  outside: z.boolean(),
  /** Whether it is a database that others may call by a port of its server. Its copy publishes none. */
  published: z.boolean(),
  /** What it goes on answering to in the copy, for having been copied. */
  formerNames: z.array(z.string().max(255)),
  /** What it does for the mail of the copy. Null when it is no mailbox. */
  mailbox: heldMail.nullable(),
  /** Notes for the log, about what the copy does not take. */
  notes: z.array(text),
});
export type PlannedService = z.infer<typeof plannedService>;

/** What a node is sent: something to do, and who asked for the copy, for all that it does there to say so. */
export const orderOf = <T extends z.ZodType>(asked: T) => z.object({ by: actionSource, asked });

const about = z.object({ project: name, copy: name });

export const askedAbout = about;

export const askedFit = z.object({ project: name });
export type AskedFit = z.infer<typeof askedFit>;

/** A service of a project, as the server that runs it sees what would become of its copy. */
export const triable = z.object({
  name,
  /** Whether it runs, so that its copy would be started as well. */
  runs: z.boolean(),
  /** What its copy would work in, or have a hold on, that is not the copy's. Null when it stays to itself. */
  touches: text.nullable(),
  /** What its copy would start without. */
  lacks: text.nullable(),
});
export type Triable = z.infer<typeof triable>;
export const triableServices = z.object({ services: z.array(triable).max(MAX_SERVICES_PER_PROJECT) });

export const askedPlan = about.extend({
  data: duplicateProjectRequest.shape.data,
  /** Whether the copy has a date to go: a server over its limits takes no such project. */
  ephemeral: z.boolean(),
  /** Whether those limits hold it back where nobody turned them on too. */
  onlyWithRoom: z.boolean(),
  sandbox: z.boolean(),
  /** What to call the mailbox that the copy is given on this server. Null when it is given none. */
  mailbox: name.nullable(),
  /** Whether a database that is down may be started for as long as its data is read. */
  startsDatabases: z.boolean(),
});
export type AskedPlan = z.infer<typeof askedPlan>;
export const plannedPart = z.object({ services: z.array(plannedService).max(MAX_SERVICES_PER_PROJECT) });
export type PlannedPart = z.infer<typeof plannedPart>;

export const askedServices = about.extend({
  services: z.array(name).max(MAX_SERVICES_PER_PROJECT),
  /** Its mailboxes there, with the mail servers that each answers for in the copy. */
  mailboxes: z.array(heldMail.extend({ name })).max(MAX_SERVICES_PER_PROJECT),
  /** Made by the steps of a scenario, which start what they need and nothing else. */
  unattended: z.boolean(),
  /** What each service of a sandbox is held to. Null for any other copy. */
  sandbox: sandboxLimits.nullable(),
});
export type AskedServices = z.infer<typeof askedServices>;

export const askedData = about.extend({ service: plannedService });
export type AskedData = z.infer<typeof askedData>;

export const askedDeployment = about.extend({ service: name });
export type AskedDeployment = z.infer<typeof askedDeployment>;

/** Services of the copy that run on other servers. */
export const askedReach = about.extend({
  services: z
    .array(z.object({ id: z.string().min(1).max(64), name, port: z.int().min(1).max(65_535) }))
    .max(MAX_SERVICES_PER_PROJECT),
});
export const unreached = z.object({ missing: z.array(name) });
