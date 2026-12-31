import { z } from "zod";
import { projectName, resourceName } from "./common";
import { timeZoneName } from "./service-tabs/scripts";

/**
 * A delivery pipeline: a program that takes a change from its commit to a staging site, checks it there and
 * hands it over. It holds a key of its own, which only does that, and only where an administrator said so:
 * the whole panel, the project and the service each have to allow it, and all of them start by not doing so.
 * Whatever is in production is out of its reach, and stays for people.
 */

/**
 * What a service is for. One that nobody has said it of is left alone by pipelines, and by every other program as
 * well in a project that has something in production.
 */
export const deliveryEnvironments = ["staging", "production"] as const;
export const deliveryEnvironment = z.enum(deliveryEnvironments);
export type DeliveryEnvironment = z.infer<typeof deliveryEnvironment>;

/** Every refusal of a pipeline that was told no is an Action of this type. */
export const pipelineRefusalActionType = "pipeline.refused";

const HOUR = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const hourOfDay = z.string().regex(HOUR, "Use a time such as 08:00");

/**
 * The hours at which a pipeline puts nothing in place and takes nothing back, because people are at work on
 * these sites: going back loses what they typed since. It still reads, and still asks for images.
 */
export const quietHours = z
  .strictObject({
    /** The days they start on, from 1 for Monday to 7 for Sunday. */
    days: z
      .array(z.number().int().min(1).max(7))
      .min(1, "Pick at least one day")
      .max(7)
      .refine((days) => new Set(days).size === days.length, "A day is there twice"),
    from: hourOfDay,
    /** Not after `from`: they end on the next day. */
    to: hourOfDay,
    timeZone: timeZoneName,
  })
  .refine(({ from, to }) => from !== to, { path: ["to"], message: "Must be another time than the first" });
export type QuietHours = z.infer<typeof quietHours>;

const minutesOf = (hour: string): number => Number(hour.slice(0, 2)) * 60 + Number(hour.slice(3));

/** The day, from 1 for Monday, and the minute of the day at an instant, on the clocks of a time zone. */
export function clockIn(timeZone: string, instant: number): { day: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(instant);
  const read = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  const day = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(read("weekday")) + 1;
  return { day, minute: Number(read("hour")) * 60 + Number(read("minute")) };
}

export function isQuiet({ days, from, to, timeZone }: QuietHours, instant: number): boolean {
  const { day, minute } = clockIn(timeZone, instant);
  const [start, end] = [minutesOf(from), minutesOf(to)];
  if (start < end) {
    return days.includes(day) && minute >= start && minute < end;
  }
  const yesterday = day === 1 ? 7 : day - 1;
  return (days.includes(day) && minute >= start) || (days.includes(yesterday) && minute < end);
}

/**
 * What keeps a pipeline from acting on a service, each with its code, the most serious first: what lasts until
 * somebody decides otherwise, then what is only for now. `production`: it is in production.
 * `environment_not_set`: nobody has said what the service is for. `server_in_production`: the server it runs on is
 * in production. `production_address`: it answers where the project does in production, or a service it is deployed
 * with does. `tied_to_production`: a service it is deployed with is in production, such as a database that would be
 * put back with it, another that works in that database, or a site that says whether it holds; or nobody has said
 * what that one is for, in a project that has something in production. `automation_off`: the panel or the project
 * doesn't let it. `quiet_hours`: people are at work. `deployment_under_way`: another version is being put in place
 * in the project. `server_unreachable`: the server it runs on doesn't answer, or is of another version.
 */
export const pipelineRefusals = [
  "production",
  "environment_not_set",
  "server_in_production",
  "production_address",
  "tied_to_production",
  "automation_off",
  "quiet_hours",
  "deployment_under_way",
  "server_unreachable",
] as const;
export const pipelineRefusal = z.enum(pipelineRefusals);
export type PipelineRefusal = z.infer<typeof pipelineRefusal>;

/**
 * Why the panel stopped the pipeline of a project by itself. `reverted`: a deployment of its own did not hold
 * and was undone. `stuck`: it could not be undone to the end. `interrupted`: nobody knows what it is worth.
 * `asked`: a version was taken back, whoever asked for it.
 */
export const pipelineStopReason = z.enum(["reverted", "stuck", "interrupted", "asked"]);
export type PipelineStopReason = z.infer<typeof pipelineStopReason>;

export const pipelineStop = z.object({
  reason: pipelineStopReason,
  serviceName: z.string(),
  /** The Action that tells what happened. */
  actionId: z.string().nullable(),
  at: z.iso.datetime(),
});
export type PipelineStop = z.infer<typeof pipelineStop>;

const lastChange = {
  /** Who changed it last, and when. Null for as long as nobody has. */
  changedBy: z.string().nullable(),
  changedAt: z.iso.datetime().nullable(),
};

export const pipelineProjectEntry = z.object({
  projectName: z.string(),
  on: z.boolean(),
  stop: pipelineStop.nullable(),
  /** The services said to be in each, by name. Nobody has said anything of the others. */
  staging: z.array(z.string()),
  production: z.array(z.string()),
});
export type PipelineProjectEntry = z.infer<typeof pipelineProjectEntry>;

/** GET /api/v1/pipeline */
export const pipelineSettings = z.object({
  /** Off, no pipeline does anything on this panel, whatever its projects say. */
  on: z.boolean(),
  /** Null when it may act at any time. */
  quietHours: quietHours.nullable(),
  /** Whether it is one of those hours now, on the clocks of their time zone. */
  quietNow: z.boolean(),
  ...lastChange,
  /** The projects in reach where something was declared, by name. */
  projects: z.array(pipelineProjectEntry),
});
export type PipelineSettings = z.infer<typeof pipelineSettings>;

/**
 * PUT /api/v1/pipeline: what changes, and the rest stays. A page left open since yesterday then turns nothing on
 * again by changing an hour.
 */
export const savePipelineRequest = z
  .strictObject({ on: z.boolean().optional(), quietHours: quietHours.nullable().optional() })
  .refine(({ on, quietHours: hours }) => on !== undefined || hours !== undefined, "Say what changes");
export type SavePipelineRequest = z.input<typeof savePipelineRequest>;

/** GET /api/v1/pipeline/projects: what a program may know a project by. Both: the projects that answer to the two. */
export const pipelineProjectsQuery = z.object({
  /**
   * What one of its images is built from: `acme/shop` on GitHub, or the address of any repository, over HTTPS or
   * SSH. The host has to be the one its address was saved with, and so does the port when that has one.
   */
  repository: z.string().trim().min(1, "Required").max(500).optional(),
  /** What an issue tracker calls it, among those the project's profile lists. */
  tracker: z.string().trim().min(1, "Required").max(200).optional(),
});
export type PipelineProjectsQuery = z.infer<typeof pipelineProjectsQuery>;

/** Whoever can only look at a project is told neither what trackers call it, nor what its images are built from. */
export const foundPipelineProject = pipelineProjectEntry.extend({
  /** What issue trackers call it, as the project's profile says. */
  trackers: z.array(z.string()),
  /** The images built in this project, by name. Those of the repository that was asked for only, when one was. */
  images: z.array(z.object({ name: z.string(), repository: z.string().nullable() })),
});
export type FoundPipelineProject = z.infer<typeof foundPipelineProject>;

export const pipelineProjectList = z.object({
  /** Whether pipelines may act on this panel at all. */
  panelOn: z.boolean(),
  items: z.array(foundPipelineProject),
});
export type PipelineProjectList = z.infer<typeof pipelineProjectList>;

export const defaultQuietHours = (timeZone: string): QuietHours => ({
  days: [1, 2, 3, 4, 5],
  from: "08:00",
  to: "19:00",
  timeZone,
});

export const pipelineService = z.object({
  serviceName: z.string(),
  /** The server it runs on. Null for the panel's own. */
  node: z.string().nullable(),
  /** Null for as long as nobody has said what it is for. */
  environment: deliveryEnvironment.nullable(),
  ...lastChange,
  /**
   * The image of this project that it is set to, whichever version of it runs. Null when the panel builds none for
   * it in this project, so that a pipeline has none of its own to put there, and for as long as its server doesn't
   * answer.
   */
  image: z.string().nullable(),
  /** What would keep a pipeline from deploying it now. None: it may. */
  refusals: z.array(pipelineRefusal),
});
export type PipelineService = z.infer<typeof pipelineService>;

/** GET /api/v1/projects/{project}/pipeline */
export const projectPipeline = z.object({
  projectName: z.string(),
  /** Whether pipelines may act on this panel at all. */
  panelOn: z.boolean(),
  /** Whether they may in this project. */
  on: z.boolean(),
  /** Why the panel stopped them here. Somebody has to look, and turn them on again. */
  stop: pipelineStop.nullable(),
  quietNow: z.boolean(),
  ...lastChange,
  services: z.array(pipelineService),
});
export type ProjectPipeline = z.infer<typeof projectPipeline>;

/** PUT /api/v1/projects/{project}/pipeline. Turning it on says that somebody looked at what had stopped it. */
export const saveProjectPipelineRequest = z.strictObject({ on: z.boolean() });
export type SaveProjectPipelineRequest = z.infer<typeof saveProjectPipelineRequest>;

export const pipelineServicePath = z.object({ project: projectName, service: resourceName });

/** PUT /api/v1/projects/{project}/pipeline/services/{service} */
export const saveServiceEnvironmentRequest = z.strictObject({ environment: deliveryEnvironment.nullable() });
export type SaveServiceEnvironmentRequest = z.infer<typeof saveServiceEnvironmentRequest>;
