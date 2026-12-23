import { moveBlocker, moveWarning, serverPurpose } from "@opsifier/contract";
import { getTableColumns, type InferSelectModel } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import {
  backupConfigs,
  domains,
  securityExceptions,
  siteTestSettings,
  templateInstalls,
} from "../../core/db/schema";

/**
 * What two servers say to each other of a project that goes from one to the other. The panel is always
 * one end of it, and both run the same version: a move is refused otherwise.
 */

const name = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);

/** What a row of a table may hold, read from the table itself. */
function columnSchema(column: SQLiteColumn): z.ZodType {
  const { dataType, enumValues, notNull } = column;
  const kinds: Partial<Record<typeof dataType, z.ZodType>> = {
    string: enumValues !== undefined && enumValues.length > 0 ? z.enum(enumValues) : z.string(),
    number: z.number(),
    boolean: z.boolean(),
    date: z.coerce.date(),
  };
  const kind = kinds[dataType] ?? z.unknown();
  return notNull ? kind : z.preprocess((value) => value ?? null, kind.nullable());
}

const rowOf = <T extends SQLiteTable>(table: T): z.ZodType<InferSelectModel<T>> =>
  z.object(
    Object.fromEntries(
      Object.entries(getTableColumns(table)).map(([key, column]) => [
        key,
        columnSchema(column as SQLiteColumn),
      ]),
    ),
  ) as unknown as z.ZodType<InferSelectModel<T>>;

export const domainRow = rowOf(domains);
const backupRow = rowOf(backupConfigs);
const exceptionRow = rowOf(securityExceptions);
const installRow = rowOf(templateInstalls);
const testSettingsRow = rowOf(siteTestSettings);

const volume = z.object({ name: z.string().min(1), bytes: z.number() });

/** What decides whether a service can go somewhere, with no secret in it. */
export const surveyedService = z.object({
  name,
  type: z.string(),
  running: z.boolean(),
  volumes: z.array(volume),
  /** Whether its data goes through an export, and so has to fit twice for a moment. */
  exported: z.boolean(),
  /** What a database that is exported holds, as its engine counts it. */
  dataBytes: z.number(),
  addresses: z.array(z.object({ host: z.string(), path: z.string(), wildcard: z.boolean() })),
  ports: z.array(z.object({ protocol: z.enum(["tcp", "udp"]), port: z.number().int() })),
  github: z.boolean(),
  /** Backup destinations its schedules use. */
  destinations: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type SurveyedService = z.infer<typeof surveyedService>;

const facts = {
  architecture: z.string(),
  purpose: serverPurpose.nullable(),
  blockers: z.array(moveBlocker),
  warnings: z.array(moveWarning),
};

export const survey = z.object({ ...facts, services: z.array(surveyedService) });
export type Survey = z.infer<typeof survey>;

export const reception = z.object({ ...facts, freeBytes: z.number().nullable() });
export type Reception = z.infer<typeof reception>;

/** Exactly what runs, so that a tag that moved meanwhile changes nothing. */
export const runningVersion = z.object({
  /** The image by the name it was deployed under. Null for what was never deployed. */
  image: z.string().nullable(),
  /** `repository@sha256:…`. Null for what was built here, and for what was deployed before it was noted. */
  digest: z.string().nullable(),
  commit: z.string().nullable(),
});
export type RunningVersion = z.infer<typeof runningVersion>;

export const packedService = z.object({
  id: z.string().min(1),
  name,
  type: z.string(),
  createdAt: z.coerce.date(),
  running: z.boolean(),
  version: runningVersion,
  /** Its settings, their secrets opened. */
  spec: z.unknown(),
  domains: z.array(domainRow),
  backups: z.array(backupRow),
  exceptions: z.array(exceptionRow),
  tests: testSettingsRow.nullable(),
  volumes: z.array(volume),
  database: z.boolean(),
  /** Whether its data goes through an export: its engine has one, and it runs. */
  exported: z.boolean(),
  /** Whether it was made from an archive somebody uploaded, which goes along. */
  uploaded: z.boolean(),
});
export type PackedService = z.infer<typeof packedService>;

export const packedProject = z.object({ services: z.array(packedService), installs: z.array(installRow) });
export type PackedProject = z.infer<typeof packedProject>;

const moveId = z.string().regex(/^[\w-]{1,64}$/);

/** What every step is told: which move it is a part of, and of which project. */
export const about = z.object({ move: moveId, project: name });
export type About = z.infer<typeof about>;

export const movingEntry = z.object({ id: z.string().min(1), name, running: z.boolean() });
export const aboutServices = about.extend({ services: z.array(movingEntry) });
export type AboutServices = z.infer<typeof aboutServices>;

export const aboutVersion = about.extend({ service: name, version: runningVersion });
export type AboutVersion = z.infer<typeof aboutVersion>;

/** Services to start, none of which needs another one of them. */
export const aboutArrivals = about.extend({
  services: z.array(
    z.object({ name, version: runningVersion, running: z.boolean(), domains: z.array(domainRow) }),
  ),
});
export type AboutArrivals = z.infer<typeof aboutArrivals>;

/** One file or folder of a service, as it goes over: a volume, the uploaded archive, a database's export. */
export const movingFile = about.extend({
  service: name,
  kind: z.enum(["volume", "archive", "export"]),
  /** Which volume. Empty for the two others, of which a service has one. */
  name: z.string().max(255).default(""),
});
export type MovingFile = z.infer<typeof movingFile>;

export const written = z.object({ entries: z.number(), bytes: z.number() });
export type Written = z.infer<typeof written>;

/** What a site answered to a request of its own proxy, asked for its main page. */
export const probed = z.object({
  service: z.string(),
  /** Its address, as people type it. */
  url: z.string(),
  /** The HTTP status. Zero when nothing answered, null when it could not be asked. */
  status: z.number().int().nullable(),
});
export type Probed = z.infer<typeof probed>;

/** What an operation says while it is at work, and how it ends. */
export const progressEvent = z.discriminatedUnion("t", [
  z.object({ t: z.literal("log"), line: z.string() }),
  z.object({ t: z.literal("beat") }),
  z.object({ t: z.literal("done"), value: z.unknown() }),
  z.object({
    t: z.literal("failed"),
    message: z.string(),
    code: z.string().optional(),
    params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  }),
]);
export type ProgressEvent = z.infer<typeof progressEvent>;
