import { isDeepStrictEqual } from "node:util";
import {
  deployActionType,
  type StudioAppDetail,
  type StudioRefresh,
  type StudioSite,
} from "@opsifier/contract";
import type { ActionRow } from "../../core/actions/engine";
import type { AppDeps } from "../../core/context";
import { DockerDriverError } from "../../core/docker";
import { AppError, conflict } from "../../core/errors";
import { requireToGiveHostAccess } from "../access/guard";
import type { Access } from "../access/rules";
import { findAction } from "../actions/repo";
import { runInDatabase } from "../databases/exec";
import { assertCapacityAllows } from "../project-expiry/capacity";
import { getPanelDomainSettings } from "../server/settings";
import { runningContainers } from "../service-tabs/storage/look";
import { qualifiedName } from "../services/compile";
import { STUDIO_LABEL, studioVolumeName } from "../services/compile/studio";
import { openEnv, sealEnv } from "../services/env-store";
import { type DeployOptions, enqueueDeploy, enqueueRestart } from "../services/lifecycle";
import { serviceRedactor } from "../services/masking";
import {
  findService,
  findServiceById,
  listServiceRecords,
  type ServiceRecord,
  saveServiceSpec,
} from "../services/repo";
import { requireService, type ServiceTarget } from "../services/service";
import type { AppServiceSpec } from "../services/spec";
import { requireModel } from "./agents";
import { type FolderReport, inspectFolder } from "./folder";
import { portsAskedFor, toldIn } from "./ports";
import { PREVIEW_PORT, windowEnv, withPreviewEnv } from "./preview";
import * as repo from "./repo";
import { getStudioApp, requireLinked } from "./service";
import { type KeptSite, readSite } from "./site-kept";
import type { StoredStudioFolders } from "./stored";
import { refuseWhilePaused } from "./viewing";

/**
 * A project that shows a site: one of a copied project, that goes on running its own image and reads some of its
 * folders from the project's, as an interpreted site can. The agent's changes are then on the site as it saves
 * them, next to a copy of its contents, and nothing is built. The project's preview is the Studio's window, alone
 * in front of that site. Everything the site had stays: its image, its variables, its volumes, its addresses.
 */

type SiteAsked = Omit<StudioSite, "project" | "service">;

const targetOf = (record: Pick<ServiceRecord, "projectName" | "name">): ServiceTarget => ({
  projectName: record.projectName,
  serviceName: record.name,
});

const isUp = (record: ServiceRecord): boolean => record.deployed !== null && !record.spec.stopped;

const isWithin = (path: string, folder: string): boolean =>
  path === folder || path.startsWith(`${folder === "/" ? "" : folder}/`);

/** What stands in the way of a site as it was asked for, once the project's folder was looked at. */
export function requireSite(
  deps: Pick<AppDeps, "db">,
  { folders, shows }: SiteAsked,
  record: ServiceRecord,
  report: Pick<FolderReport, "missing">,
): void {
  const label = `${record.projectName}/${record.name}`;
  if (report.missing.length > 0) {
    const said = `The project has no folder ${report.missing.map((folder) => folder || "at its root").join(", ")}.`;
    throw new AppError(422, "studio_setup_folder_missing", said, { "site.folders": said });
  }
  // Hiding it would take the site its files, or have Docker refuse two things at one place.
  const hidden = record.spec.mounts.find(({ mountPath }) =>
    folders.some(({ to }) => isWithin(mountPath, to)),
  );
  if (hidden !== undefined) {
    const said = `${label} keeps files of its own at ${hidden.mountPath}: give the folders around it, not one that covers it.`;
    throw conflict("studio_folder_over_volume", said, { "site.folders": said });
  }
  if (shows !== null && findService(deps.db, record.projectName, shows.service) === undefined) {
    const said = `${record.projectName} has no service ${shows.service} on this server.`;
    throw conflict("studio_shown_unknown", said, { "site.shows": said });
  }
}

/** Where the window looks: at the site itself, or at the service of the copy that people see it through. */
export const shownAt = async (
  deps: Pick<AppDeps, "db" | "config" | "secrets">,
  { shows }: SiteAsked,
  record: ServiceRecord,
): Promise<string> =>
  shows === null
    ? `${record.name}:${portsAskedFor(deps, record, await toldIn(deps, record.projectName))[0] ?? PREVIEW_PORT}`
    : `${shows.service}:${shows.port}`;

/** Saves a service and deploys it. Refused, it is as it was: saved only, it would pass for done the next time. */
export function saveAndDeploy(
  deps: AppDeps,
  record: ServiceRecord,
  spec: AppServiceSpec,
  actorEmail: string | undefined,
  options: DeployOptions = {},
): ActionRow {
  const save = (one: AppServiceSpec) =>
    saveServiceSpec(deps.db, record.projectName, record.name, one, new Date(deps.now()));
  save(spec);
  try {
    return enqueueDeploy(deps, targetOf(record), actorEmail, options);
  } catch (error) {
    save(record.spec);
    throw error;
  }
}

/**
 * Has a site read these folders, or its image's own again when there are none. It takes them as it is deployed: at
 * once when it runs, and the next time it is when it does not, since a copy that sleeps is somebody's to wake.
 */
export function layFolders(
  deps: AppDeps,
  site: Pick<ServiceRecord, "projectName" | "name">,
  folders: StoredStudioFolders | null,
  actorEmail: string | undefined,
): ActionRow | null {
  const record = requireService(deps, targetOf(site));
  if (isDeepStrictEqual(record.spec.studio, folders)) {
    return null;
  }
  const spec = { ...record.spec, studio: folders };
  if (isUp(record)) {
    return saveAndDeploy(deps, record, spec, actorEmail, { takesAway: folders === null });
  }
  saveServiceSpec(deps.db, record.projectName, record.name, spec, new Date(deps.now()));
  return null;
}

/** The project's folder on the server, as its own agent server has it. */
function hostDirOf(deps: Pick<AppDeps, "db">, app: repo.StudioAppRow): string {
  const agent = app.agentServiceId === null ? undefined : findServiceById(deps.db, app.agentServiceId);
  const mount = agent?.spec.mounts.find(({ mountPath }) => mountPath === app.workspaceDir);
  if (mount?.type !== "bind") {
    throw conflict(
      "studio_project_agent_missing",
      "The project's own agent server is gone: an administrator gives the project one again from the Studio's settings.",
    );
  }
  return mount.hostPath;
}

const noSite = () =>
  conflict("studio_no_site", "This project's preview runs by itself: there is no site it shows.");

const siteGone = ({ project, service }: KeptSite) =>
  conflict(
    "studio_site_gone",
    `The site this project shows, ${project}/${service}, is gone: take the project out of the Studio, then add it again on another.`,
  );

function requireKept(deps: Pick<AppDeps, "db">, kept: KeptSite): ServiceRecord {
  const record = findServiceById(deps.db, kept.serviceId);
  if (record === undefined) {
    throw siteGone(kept);
  }
  return record;
}

/** Changes the folders a project's site reads, what shows it, or how its changes are made to show. */
export async function saveStudioSite(
  deps: AppDeps,
  target: ServiceTarget,
  asked: SiteAsked,
  access: Access,
  actorEmail: string | undefined,
): Promise<StudioAppDetail> {
  const { app } = requireLinked(deps, target);
  const kept = readSite(deps, app.site);
  if (kept === null) {
    throw noSite();
  }
  refuseWhilePaused(app);
  requireToGiveHostAccess(deps, access);
  const hostDir = hostDirOf(deps, app);
  const report = await inspectFolder(
    deps,
    requireModel(deps),
    app.workspaceDir,
    "",
    asked.folders.map(({ from }) => from),
  );
  const shown = await shownAt(deps, asked, requireKept(deps, kept));
  // As it is now: reading the folders and the rest of the copy took a moment.
  const record = requireKept(deps, kept);
  requireSite(deps, asked, record, report);

  // Said now rather than halfway: two services may have to be deployed again.
  assertCapacityAllows(deps, record.projectName);
  layFolders(
    deps,
    record,
    { app: app.serviceId, hostDir, folders: asked.folders, php: asked.php },
    actorEmail,
  );
  const preview = requireService(deps, target);
  const env = openEnv(deps, preview.spec.sealedEnv);
  const looks = withPreviewEnv(
    env,
    windowEnv(getPanelDomainSettings(deps).url, { target: shown, host: asked.host }),
  );
  if (looks !== env) {
    saveAndDeploy(deps, preview, { ...preview.spec, sealedEnv: sealEnv(deps, looks) }, actorEmail);
  }
  const { serviceId, project, service } = kept;
  const site = JSON.stringify({ ...asked, serviceId, project, service });
  repo.setSite(deps.db, app.serviceId, site, new Date(deps.now()));
  deps.actions.record({
    type: "studio.site",
    title: `Change what ${project}/${service} reads from its Studio project, and how it shows`,
    ...target,
    actorEmail,
  });
  return getStudioApp(deps, target);
}

const POLL_MS = 500;

/** Waits for Actions of other services to end, and says whether they all succeeded. */
export async function settled(
  deps: Pick<AppDeps, "db">,
  ids: readonly string[],
  signal: AbortSignal,
): Promise<boolean> {
  for (;;) {
    const states = ids.map((id) => findAction(deps.db, id)?.status);
    if (states.every((status) => status !== "queued" && status !== "running")) {
      return states.every((status) => status === "succeeded");
    }
    if (signal.aborted) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

const REFRESH_PREFIX = "opsifier-studio-refresh ";
const REFRESH_TIMEOUT_MS = 120_000;
/** Its last line says how it ended, so all of what comes before is read. */
const MAX_REFRESH_CHARS = 1_000_000;
/** How long the site may take to start again before the line is run in it. */
const BACK_WITHIN_MS = 120_000;
/** The end of what a line printed is what says why it failed. */
const SAID_CHARS = 4_000;

/**
 * Runs in the site's container, as the user it runs as. A folder of the project that was taken away and made again
 * since the site started is another one: the site goes on seeing the one that is gone, empty, until it starts
 * again. The kernel marks that one, and it is looked for first.
 */
export const refreshScript = (line: string | null): string =>
  [
    `if grep -q '//deleted ' /proc/self/mountinfo 2>/dev/null; then echo '${REFRESH_PREFIX}gone'; exit 0; fi`,
    ...(line === null ? [`echo '${REFRESH_PREFIX}0'`] : ["(", line, ")", `echo "${REFRESH_PREFIX}$?"`]),
  ].join("\n");

/** What it printed, and the exit code of the line. No code when the line ended the script with it. */
export function readRefresh(output: string): { gone: boolean; code: number | null; output: string } {
  const lines = output.split("\n");
  const at = lines.findLastIndex((line) => line.startsWith(REFRESH_PREFIX));
  const said = at === -1 ? "" : (lines[at] ?? "").slice(REFRESH_PREFIX.length).trim();
  return {
    gone: said === "gone",
    code: /^\d+$/.test(said) ? Number(said) : null,
    output: lines
      .filter((_, index) => index !== at)
      .join("\n")
      .trim(),
  };
}

const siteStopped = (record: ServiceRecord) =>
  conflict(
    "studio_site_stopped",
    `The site, ${record.projectName}/${record.name}, does not run: deploy it to see the project's changes there.`,
  );

/** In each of its containers, whose caches can be their own, until one says that something is wrong. */
async function runInSite(
  deps: AppDeps,
  record: ServiceRecord,
  line: string | null,
): Promise<ReturnType<typeof readRefresh>> {
  // One that was just replaced goes on for a moment, on the files it had.
  const containers = await runningContainers(deps, targetOf(record));
  let ran: ReturnType<typeof readRefresh> | undefined;
  for (const containerId of containers) {
    try {
      const { output } = await runInDatabase(
        deps,
        qualifiedName(record.projectName, record.name),
        { command: ["sh", "-c", refreshScript(line)], containerId },
        { timeoutMs: REFRESH_TIMEOUT_MS, maxOutputChars: MAX_REFRESH_CHARS },
      );
      ran = readRefresh(output);
    } catch (error) {
      throw error instanceof DockerDriverError ? siteStopped(record) : error;
    }
    if (ran.code !== 0) {
      break;
    }
  }
  if (ran === undefined) {
    throw siteStopped(record);
  }
  return ran;
}

async function refresh(
  deps: AppDeps,
  site: KeptSite,
  actorEmail: string | undefined,
): Promise<StudioRefresh> {
  const record = requireKept(deps, site);
  if (!isUp(record)) {
    throw siteStopped(record);
  }
  let ran = await runInSite(deps, record, site.refresh);
  if (ran.gone) {
    const restart = await enqueueRestart(deps, targetOf(record), actorEmail);
    if (!(await settled(deps, [restart.id], AbortSignal.timeout(BACK_WITHIN_MS)))) {
      throw conflict(
        "studio_site_not_back",
        `${record.projectName}/${record.name} had to start again to find the project's folders, and is not back yet: see its last Action.`,
      );
    }
    ran = await runInSite(deps, record, site.refresh);
  }
  const output = serviceRedactor(deps, targetOf(record)).apply(ran.output).slice(-SAID_CHARS);
  return { ok: ran.code === 0, code: ran.code, output };
}

/** The refresh under way, and the one that comes after it once somebody asked for it. */
interface Turn {
  now: Promise<StudioRefresh>;
  next: Promise<StudioRefresh> | null;
}
/** Per project. */
const refreshing = new Map<string, Turn>();

/**
 * Makes the project's changes show on its site, for whoever may work on it and for its agent: runs the line the
 * project was given for that, in the site's container. One at a time for a project: the one under way may have read
 * the files before a change that somebody asks to see, so they get the next one, whoever asks meanwhile with them.
 */
export async function refreshStudioSite(
  deps: AppDeps,
  target: ServiceTarget,
  actorEmail: string | undefined,
): Promise<StudioRefresh> {
  const id = requireLinked(deps, target).app.serviceId;
  const start = async (): Promise<StudioRefresh> => {
    const site = readSite(deps, requireLinked(deps, target).app.site);
    if (site === null) {
      throw noSite();
    }
    return refresh(deps, site, actorEmail);
  };
  const run = (work: Promise<StudioRefresh>): Promise<StudioRefresh> => {
    const turn: Turn = { now: work, next: null };
    refreshing.set(id, turn);
    return work.finally(() => {
      if (turn.next === null) {
        refreshing.delete(id);
      }
    });
  };
  const underWay = refreshing.get(id);
  if (underWay === undefined) {
    return run(start());
  }
  underWay.next ??= underWay.now.catch(() => undefined).then(() => run(start()));
  return underWay.next;
}

/** The same where nobody waits for it: what asked for it is done, whatever this says. */
export async function refreshUnasked(
  deps: AppDeps,
  target: ServiceTarget,
  app: Pick<repo.StudioAppRow, "site">,
): Promise<void> {
  if (readSite(deps, app.site) === null) {
    return;
  }
  try {
    const { ok, output } = await refreshStudioSite(deps, target, undefined);
    if (!ok) {
      deps.logger.warn({ ...target, output }, "A Studio project's site could not be refreshed");
    }
  } catch (error) {
    deps.logger.warn({ err: error, ...target }, "Could not refresh a Studio project's site");
  }
}

/**
 * The same once a site that reads a project's folders was deployed, whoever asked for it: what it kept until then
 * was made of other files, its image's own the first time.
 */
export function refreshOnceDeployed(deps: AppDeps, action: ActionRow): void {
  const { type, status, projectName, serviceName } = action;
  if (type !== deployActionType || status !== "succeeded" || projectName === null || serviceName === null) {
    return;
  }
  const id = findService(deps.db, projectName, serviceName)?.spec.studio?.app;
  const app = id === undefined ? undefined : repo.findApp(deps.db, id);
  const preview = app === undefined ? undefined : findServiceById(deps.db, app.serviceId);
  if (app !== undefined && preview !== undefined) {
    void refreshUnasked(deps, targetOf(preview), app);
  }
}

/** A site that gets its image's own folders back. */
export interface Released {
  site: ServiceRecord;
  /** What takes the project's folders away from it. Null for a site that does not run. */
  deployment: ActionRow | null;
  /** The line that made the project's changes show there, which now makes them go. */
  refresh: string | null;
}

/**
 * Gives back their image's own folders to the sites that no project shows any more: it was taken out of the Studio,
 * or its preview's service was deleted by itself. `last` is the site of the project that is going, as it was kept.
 */
export function releaseSites(
  deps: AppDeps,
  {
    last = null,
    actorEmail,
    notYet,
  }: {
    last?: string | null;
    actorEmail?: string;
    /** Told of a site that can't get them back at once, and why. */
    notYet?: (said: string) => void;
  } = {},
): Released[] {
  const shown = new Map(
    repo
      .listLinkedApps(deps.db)
      .map((app): [string, string | undefined] => [app.serviceId, readSite(deps, app.site)?.serviceId]),
  );
  const going = readSite(deps, last);
  return listServiceRecords(deps.db).flatMap((site): Released[] => {
    const { studio } = site.spec;
    if (studio === null || (site.id !== null && shown.get(studio.app) === site.id)) {
      return [];
    }
    const refresh = going?.serviceId === site.id ? going.refresh : null;
    try {
      return [{ site, deployment: layFolders(deps, site, null, actorEmail), refresh }];
    } catch (error) {
      // It still has them then, so the next look finds it again.
      const label = `${site.projectName}/${site.name}`;
      deps.logger.warn({ err: error, site: label }, "A site can't get its image's own folders back yet");
      const why = error instanceof AppError ? ` ${error.message}` : "";
      notYet?.(`${label} still reads the project's folders.${why} The panel tries again every five minutes`);
      return [];
    }
  });
}

/** Waits for the sites that were released, and has them forget what they made of the project's files. */
export async function finishReleasing(
  deps: AppDeps,
  released: readonly Released[],
  signal: AbortSignal,
  log: (line: string) => void,
): Promise<void> {
  for (const { site, deployment, refresh } of released) {
    const label = `${site.projectName}/${site.name}`;
    if (deployment === null) {
      continue;
    }
    if (!(await settled(deps, [deployment.id], signal))) {
      log(`${label} could not be deployed with its image's own folders: see its own Action`);
    } else if (refresh !== null) {
      log(`${label} is back on its image's own folders. Running ${refresh} there`);
      const { code } = await runInSite(deps, site, refresh);
      log(code === 0 ? "Done" : `It ended with the code ${code ?? "of nothing it said"}`);
    }
  }
}

/**
 * Removes the volumes that stood for the folder of projects that are gone. Docker holds on to them for as long as it
 * keeps the last containers of the site that read them. The folders themselves stay as they are.
 */
export async function removeOldVolumes(deps: AppDeps): Promise<void> {
  const linked = new Set(repo.listLinkedApps(deps.db).map(({ serviceId }) => serviceId));
  for (const { name, labels } of await deps.docker.listVolumes()) {
    const app = labels[STUDIO_LABEL];
    if (app !== undefined && name === studioVolumeName(app) && !linked.has(app)) {
      await deps.docker.removeVolume(name).catch((error: unknown) => {
        deps.logger.debug({ err: error, volume: name }, "A Studio project's volume is still held");
      });
    }
  }
}

const RELEASE_MS = 5 * 60_000;

/** The same as {@link finishReleasing}, where nobody waits for it. */
export function finishReleasingLater(deps: AppDeps, released: readonly Released[]): void {
  if (released.length > 0) {
    const log = (line: string) => deps.logger.info(line);
    finishReleasing(deps, released, AbortSignal.timeout(RELEASE_MS), log).catch((error: unknown) => {
      deps.logger.warn({ err: error }, "Could not finish with a site the Studio let go of");
    });
  }
}

/** Looks every few minutes for sites that no project shows any more. Returns what stops it. */
export function startReleasingSites(deps: AppDeps): () => void {
  const look = async () => {
    finishReleasingLater(deps, releaseSites(deps));
    await removeOldVolumes(deps);
  };
  const timer = setInterval(() => {
    look().catch((error: unknown) => {
      deps.logger.warn({ err: error }, "Could not look for sites the Studio let go of");
    });
  }, RELEASE_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
