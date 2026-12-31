import { z } from "zod";
import { actionEntry } from "../actions";
import { resourceName, wholeNumber } from "../common";
import { databaseEngine } from "../databases";
import { asRepeated, asRequested } from "../requests";
import { servicePath } from "../services";
import { scriptRunStatus } from "./scripts";
import { pageProblem, testDevice, testNote } from "./site-tests";

/**
 * A deployment that proves itself. The pages of the site are opened, its databases are copied, the new
 * version goes in place with the scripts that follow a deployment, and the same pages are opened again.
 * What got worse undoes all of it, databases included. Fixed rules decide, and nothing else.
 */

/** Kept for each service, the newest, with their pictures. An older one stays for as long as it is of use. */
export const KEPT_CHECKED_DEPLOYS = 5;
export const MAX_CHECKED_DATABASES = 10;
export const MAX_CHECKED_FRONTS = 5;

const eachOnce = (names: string[]) => new Set(names).size === names.length;

const serviceNames = (max: number) =>
  z.array(resourceName).max(max, `At most ${max} services`).refine(eachOnce, "A service is there twice");

/** What a checked deployment looks after around the service itself. */
export const checkedDeploySettings = z.strictObject({
  /**
   * The databases copied first, and put back when the deployment is undone. Null for those the service
   * is seen to use, whichever they are when it is deployed.
   */
  databases: serviceNames(MAX_CHECKED_DATABASES).nullable(),
  /**
   * Other services of the project whose pages must hold too, such as the site a back office feeds. A service
   * without a site is judged by them alone, and by the project's other sites while none of these runs.
   */
  fronts: serviceNames(MAX_CHECKED_FRONTS),
});
export type CheckedDeploySettings = z.infer<typeof checkedDeploySettings>;

export const defaultCheckedDeploySettings: CheckedDeploySettings = { databases: null, fronts: [] };

/** A tag of an image, without its repository. */
const askedTag = z
  .string()
  .trim()
  .min(1, "Required")
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/, "Use a tag, such as 2.4.1");

/** All a checked deployment can be asked with, before it is known whether the fields go together. */
export const checkedDeployFields = z.strictObject({
  /**
   * Another tag of the image the service runs, never another image. It becomes the service's saved one
   * once the deployment is kept, and only then.
   */
  tag: askedTag.optional(),
  /**
   * In place of a tag, exactly what one build made: an image of the project, by its name, and the number of a
   * build that succeeded. The service has to run that image already, whichever its tag. It goes on with the name
   * that build gave it, and is refused when that name leads to something else by now.
   */
  image: resourceName.optional(),
  build: wholeNumber(1, 2 ** 31).optional(),
  /** Skips every build cache, for a service built from its code. */
  force: z.boolean().optional(),
  ...asRequested,
});

type Fields = Pick<z.infer<typeof checkedDeployFields>, "tag" | "image" | "build">;
const inPairs = ({ image, build }: Fields): boolean => (image === undefined) === (build === undefined);
const oneWay = ({ tag, image }: Fields): boolean => tag === undefined || image === undefined;

/** An image goes with the number of a build, and neither with a tag. */
export const goTogether = <T extends z.ZodType<Fields>>(schema: T) =>
  schema
    .refine(inPairs, { path: ["build"], message: "Name the image and the number of its build together" })
    .refine(oneWay, { path: ["tag"], message: "Give a tag, or an image and its build, not both" });

/** POST /api/v1/projects/{project}/services/{service}/checked-deploys */
export const startCheckedDeployRequest = goTogether(checkedDeployFields);
export type StartCheckedDeployRequest = z.infer<typeof startCheckedDeployRequest>;

/** What a checked deployment or a way back that was asked for is answered with: the Action that does it. */
export const askedAction = actionEntry.extend(asRepeated);
export type AskedAction = z.infer<typeof askedAction>;

export const checkedDeployStatuses = [
  "running",
  /** The new version runs, and its pages hold. */
  "kept",
  /** The version from before runs again, with its databases as they were. */
  "reverted",
  /** It stopped before anything was replaced: nothing changed. */
  "failed",
  /** It could not be undone to the end. A person has to look at the service. */
  "stuck",
  /** The panel stopped in the middle of it, or the sites it looked at were changed. What runs was not checked. */
  "interrupted",
] as const;
export const checkedDeployStatus = z.enum(checkedDeployStatuses);
export type CheckedDeployStatus = z.infer<typeof checkedDeployStatus>;

/** What ended it, or undid it. The interface says it again in its own language from the code. */
export const checkedDeployReasons = [
  /** No page of the site was there before the deployment: nothing to compare with. */
  "no-page-before",
  "backup-failed",
  "deploy-failed",
  "script-failed",
  /** The pages could not be opened once the version was in place, so nothing says that it is good. */
  "pages-unreadable",
  /** Pages got worse. */
  "worse",
  "cancelled",
  /** Somebody asked to undo it, after it was kept. */
  "asked",
] as const;
export const checkedDeployReason = z.enum(checkedDeployReasons);
export type CheckedDeployReason = z.infer<typeof checkedDeployReason>;

/** What makes a page worse than it was. Everything else that differs is only shown. */
export const pageWorseCodes = [
  /** It opened without an error, and no longer does. */
  "broken",
  /** It already had an error, and has another one. */
  "new-error",
  /** The same address now leads to another page, such as a sign-in or an install page. */
  "moved",
  /** It lost more than half of its words. */
  "emptied",
  /** Something it asks the project's own sites for now fails, and did not. */
  "failing-requests",
] as const;
export const pageWorseCode = z.enum(pageWorseCodes);
export type PageWorseCode = z.infer<typeof pageWorseCode>;

/** A page as it was seen once. */
export const checkedPageView = z.object({
  status: z.enum(["passed", "failed"]),
  httpStatus: z.number().int().nullable(),
  /** Where the browser ended up. */
  url: z.string().nullable(),
  title: z.string().nullable(),
  words: z.number().int().nonnegative().nullable(),
  /** The same for two looks at which it said the same. Null when it was not read, or by a server behind this version. */
  fingerprint: z.string().nullable().default(null),
  durationMs: z.number().int().nonnegative().nullable(),
  /** Its picture, at `…/checked-deploys/{id}/files/{file}`. */
  picture: z.string().nullable(),
  problems: z.array(pageProblem),
});
export type CheckedPageView = z.infer<typeof checkedPageView>;

/** One page on one screen, before and after. */
export const checkedPage = z.object({
  /** The service whose site it is a page of: the one deployed, or one of its fronts. */
  service: z.string(),
  path: z.string(),
  device: testDevice,
  before: checkedPageView,
  /** Null for as long as it was not opened again. */
  after: checkedPageView.nullable(),
  worse: z.array(pageWorseCode),
});
export type CheckedPage = z.infer<typeof checkedPage>;

/** One database, from its copy to its way back. */
export const checkedDatabase = z.object({
  /** The service that runs it. */
  service: z.string(),
  engine: databaseEngine,
  /** Null for an engine that has no copies. */
  databaseName: z.string().nullable(),
  /** Its copy, among that service's backups, until a newer checked deployment takes its place. */
  backupId: z.string().nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  /** Why it has no copy: its engine has none to give, as Redis, or it was not running. */
  skipped: z.enum(["no-copies", "not-running"]).nullable(),
  /** Its copy was put back. */
  restored: z.boolean(),
  /**
   * The safety backups of what it held each time its copy was put back, or taken out again, with what was
   * written since. They stay until a newer checked deployment ends, as the copy would.
   */
  heldBackupIds: z.array(z.string()),
});
export type CheckedDatabase = z.infer<typeof checkedDatabase>;

/** One of the service's scripts that follow a deployment. */
export const checkedScript = z.object({
  name: z.string(),
  /** Its run, among those of the script. Null when it could not start. */
  runId: z.string().nullable(),
  status: scriptRunStatus,
  exitCode: z.number().int().nullable(),
  /** `undo` for one run again once the version from before was back. */
  during: z.enum(["deploy", "undo"]),
});
export type CheckedScript = z.infer<typeof checkedScript>;

export const checkedDeploy = z.object({
  /** Also the id of its Action. */
  id: z.string(),
  status: checkedDeployStatus,
  reason: checkedDeployReason.nullable(),
  /** What Docker, a script or the browser said of it, in English. */
  detail: z.string().nullable(),
  /** The tag that was asked for, when it was another than the saved one. */
  tag: z.string().nullable(),
  /** The image it put in place, by its name. */
  image: z.string().nullable(),
  /**
   * The build of this panel that made it, when it was asked for by its number. A server behind this version does
   * not say.
   */
  made: z.object({ image: z.string(), build: z.number().int(), commit: z.string() }).nullable().default(null),
  /**
   * What the program that asked for it knows it by. Null when it was asked for without a key. A server behind this
   * version does not say.
   */
  requestKey: z.string().nullable().default(null),
  /**
   * The API key that asked for it, by its name. Null when somebody signed in did. A server behind this version does
   * not say.
   */
  originDetail: z.string().nullable().default(null),
  /** The kept version it can go back to, and the one it made. */
  previousRelease: z.number().int().nullable(),
  release: z.number().int().nullable(),
  /** Pages, whichever the screen: how many were compared, and how many got worse. */
  pages: z.object({
    compared: z.number().int().nonnegative(),
    worse: z.number().int().nonnegative(),
  }),
  /**
   * Pages that still did not hold once the version from before was back, or that nobody could see again, as
   * `service path`. A server behind this version does not say it in a list.
   */
  stillWorse: z.array(z.string()).default([]),
  /**
   * Pages that go on showing what the version that left showed, though the one before runs again, as
   * `service path`: something outside the databases may be keeping them, such as a cache in Redis. A server behind this
   * version does not say.
   */
  stillShown: z.array(z.string()).default([]),
  databases: z.array(checkedDatabase),
  scripts: z.array(checkedScript),
  /** It can still be undone, by whoever may deploy the service. */
  canRevert: z.boolean(),
  actorEmail: z.string().nullable(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
  /** Made up by the fake driver, never by a real browser. */
  simulated: z.boolean(),
});
export type CheckedDeploy = z.infer<typeof checkedDeploy>;

/**
 * Whether a script may be all that a version undone for its pages lacked. A site whose database has to be updated
 * first, or its caches cleared, shows errors until something does it, and nothing did.
 */
export const mayLackScript = ({
  reason,
  scripts,
  databases,
}: Pick<CheckedDeploy, "reason" | "scripts" | "databases">): boolean =>
  reason === "worse" && scripts.length === 0 && databases.length > 0;

export const checkedDeployDetail = checkedDeploy.extend({
  stillWorse: z.array(z.string()),
  /** Every page on every screen, those that got worse first. */
  views: z.array(checkedPage),
  notes: z.array(testNote),
});
export type CheckedDeployDetail = z.infer<typeof checkedDeployDetail>;

/** What only the panel makes use of: how far it went, and what going back takes, even once it was cut short. */
export interface CheckedDeployInternals {
  /** Docker was told to put the new version in place, or was about to be. */
  replaced: boolean;
  /**
   * The ports it answered on before, for a service without a site of its own. The sites it is seen through never
   * stop, so only these tell that it is up again. Not known of one that an earlier version of the panel made.
   */
  ports?: number[];
  /**
   * The other services that work with its databases, by the identifier each keeps through a rename, with a
   * mark of what was deployed of it when those were copied.
   */
  sharers: { id: string; mark: string | null }[];
  /** The same of the project's other services, which had nothing to do with those databases by then. */
  others: { id: string; mark: string | null }[];
  /** The way back stopped the service itself, which does not run again yet. */
  stopped: boolean;
  /** Those of the sharers that the way back stopped, by the same identifier, until each runs again. */
  paused: string[];
  /** For each copy that was put back, the one of what its database held until then, to go forward again. */
  ahead: Record<string, string>;
}

/** What a panel keeps of one, past its status and its dates. The rest is worked out when it is asked for. */
export type CheckedDeployRecord = Omit<
  CheckedDeployDetail,
  "id" | "status" | "requestKey" | "pages" | "canRevert" | "actorEmail" | "startedAt" | "finishedAt"
> & { internal: CheckedDeployInternals };

export const checkedDeployUnavailableReasons = [
  /** A Compose stack, a database or a box keeps no version of its own to go back to. */
  "not_supported",
  "not_deployed",
  "stopped",
  /** What runs was not kept as a version: one more ordinary deployment makes one. */
  "no_version",
  /** No app nor stack that runs in the project has a domain on this server: there is no page to look at. */
  "no_domain",
  /** The server asks for a password on every site, and nobody has one yet. */
  "locked",
] as const;
export const checkedDeployUnavailable = z.enum(checkedDeployUnavailableReasons);
export type CheckedDeployUnavailable = z.infer<typeof checkedDeployUnavailable>;

/** GET /api/v1/projects/{project}/services/{service}/checked-deploys */
export const checkedDeploysDocument = z.object({
  /** Null when it can be deployed with a check, otherwise why not. */
  unavailable: checkedDeployUnavailable.nullable(),
  /**
   * The address whose pages are opened, and the pages: those its tests check. Null for a service without a
   * domain, for which only the other sites say whether it is well.
   */
  address: z.string().nullable(),
  paths: z.array(z.string()),
  settings: checkedDeploySettings,
  /** The databases of the project. */
  databases: z.array(
    z.object({
      service: z.string(),
      engine: databaseEngine,
      /** The service is told to connect to it. */
      used: z.boolean(),
      /** It can be copied, and put back. */
      copied: z.boolean(),
      /** Somebody stopped it: it is left alone, since nothing writes in it. */
      stopped: z.boolean(),
      /** The other services that are told to connect to it too. They are stopped while it goes back. */
      sharedWith: z.array(z.string()),
    }),
  ),
  /** The other services of the project that have a site on this server. */
  sites: z.array(
    z.object({
      service: z.string(),
      address: z.string(),
      /** It was deployed and nobody stopped it. A server behind this version does not say. */
      running: z.boolean().default(true),
      /**
       * Its pages are among those a deployment looks at today: it was chosen, or stands in for those that were
       * not. A server behind this version does not say, and only looks at those that were chosen.
       */
      used: z.boolean().optional(),
    }),
  ),
  /** The scripts that follow its deployments, in the order they run. */
  scripts: z.array(z.string()),
  /** Whether it runs an image of a registry, which can be asked for under another tag. */
  takesTag: z.boolean(),
  /** Newest first. */
  items: z.array(checkedDeploy),
});
export type CheckedDeploysDocument = z.infer<typeof checkedDeploysDocument>;

const checkedDeployId = z.string().min(1).max(64);
export const checkedDeployPath = servicePath.extend({ id: checkedDeployId });
export const checkedDeployFilePath = checkedDeployPath.extend({
  file: z.string().regex(/^[a-z0-9-]{1,64}\.(?:jpg|png|webp)$/, "No such file"),
});

/**
 * POST .../checked-deploys/{id}/revert. `confirm` is the service's exact name: what people wrote in its
 * databases since the deployment is no longer in them afterwards.
 */
export const revertCheckedDeployRequest = z.strictObject({ confirm: z.string(), ...asRequested });
export type RevertCheckedDeployRequest = z.infer<typeof revertCheckedDeployRequest>;
