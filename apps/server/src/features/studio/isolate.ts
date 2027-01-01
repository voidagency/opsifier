import { posix } from "node:path";
import {
  cloneUrlOf,
  repositoryLabel,
  type StudioIsolateAll,
  type StudioIsolated,
  type StudioRepository,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { AppError, conflict, notFound } from "../../core/errors";
import { requireToGiveHostAccess } from "../access/guard";
import type { Access } from "../access/rules";
import { enqueueStop } from "../services/lifecycle";
import { findService, findServiceById, type ServiceRecord } from "../services/repo";
import { requireService, type ServiceTarget } from "../services/service";
import { indexActiveActions } from "../services/status";
import { callAgent } from "./agent";
import {
  createOwnAgent,
  freeName,
  hashGitToken,
  type Model,
  newGitToken,
  OWN_AGENT,
  OWN_PREVIEW,
  remoteAddresses,
  requireModel,
  requirePanelUrl,
} from "./agents";
import { inspectFolder, requireNoCredentials } from "./folder";
import { createOwnProject } from "./own-project";
import { parseRepository, projectsHostDir } from "./projects";
import * as repo from "./repo";
import { rewriteRoutes } from "./service";
import { readStudioSettings } from "./settings";

/** A remote's address without the user or token some tools write into it. */
const withoutCredentials = (address: string): string => address.replace(/^([a-z]+:\/\/)[^@/]*@/i, "$1");

/** The folder under the projects folder: only a project there can be given a folder of its own. */
function folderOf(model: Model, workspaceDir: string): string {
  const relative = posix.relative(model.agent.projectsDir, workspaceDir);
  if (relative === "" || relative.startsWith("..") || posix.isAbsolute(relative)) {
    throw conflict(
      "studio_folder_outside",
      `${workspaceDir} is not inside the Studio's projects folder, ${model.agent.projectsDir}: only a project there can have an agent server of its own.`,
    );
  }
  return relative;
}

const bare = (address: string): string =>
  address
    .toLowerCase()
    .replace(/\/$/, "")
    .replace(/\.git$/, "");

/** Whether an address is one of this repository's: over SSH or not, with `.git` at its end or not. */
const leadsTo = (repository: StudioRepository, address: string): boolean =>
  remoteAddresses(repository, null).some((known) => bare(known) === bare(address));

/**
 * The repository an agent server of its own opens. What the folder says is for its agent to write, and a key of the
 * Studio's can open several: it counts for a project that somebody linked, the first time, and never again.
 */
function repositoryOf(app: repo.StudioAppRow, origin: string): StudioRepository {
  if (app.repository !== null) {
    const kept = { host: app.gitHost, path: app.repository };
    if (!leadsTo(kept, origin)) {
      const command = `git -C ${app.workspaceDir} remote set-url origin ${cloneUrlOf(kept)}`;
      throw conflict(
        "studio_repository_changed",
        `The folder ${app.workspaceDir} does not name ${repositoryLabel(kept)} as its remote any more. Put its address back, with \`${command}\` in the agent server's console, then try again.`,
        undefined,
        { command },
      );
    }
    return kept;
  }
  let named: StudioRepository | null = null;
  try {
    named = parseRepository(origin);
  } catch {
    // Said below.
  }
  if (named === null) {
    throw conflict(
      "studio_repository_unknown",
      `${app.workspaceDir} is not a copy of a Git repository on the web, so an agent server of its own would have nowhere to push.`,
    );
  }
  return named;
}

const hasOwnAgent = (deps: Pick<AppDeps, "db">, app: repo.StudioAppRow): boolean =>
  app.agentServiceId !== null && findServiceById(deps.db, app.agentServiceId) !== undefined;

/** The projects being given their own agent server: two requests for one would make two. */
const isolating = new Set<string>();

/**
 * Gives a Studio project an agent server of its own, by where its service lives:
 * - in an Opsifier project other than the shared agent server's, the agent server goes next to it,
 *   in that project, whose network is the project's own already: nothing moves, copies or stops;
 * - in the shared agent server's project, among other projects' previews, a preview the Studio makes
 *   (a Vite project) moves to an Opsifier project of its own, with the agent server; the project's
 *   link, conversations and accounts move there, and the old preview is stopped, out of the Studio,
 *   for an administrator to remove: still running, it would show the folder without the sign-in;
 * - anything else there is refused: the Studio does not know how to make it again elsewhere.
 * Nothing is deployed: each project's services start when it is first opened. Its conversations on
 * the shared agent server, which holds the GitHub token, are paused. The agent goes on working on the
 * repository's own branches: it was linked, or added, to do so.
 */
export async function isolateStudioApp(
  deps: AppDeps,
  target: ServiceTarget,
  access: Access,
  actorEmail: string | undefined,
  isAdmin: boolean,
): Promise<StudioIsolated> {
  const settings = readStudioSettings(deps);
  if (!settings.agentPerProject) {
    throw conflict(
      "studio_agent_per_project_off",
      "Turn on an agent server for each project, in the Studio's settings, first.",
    );
  }
  const model = requireModel(deps, settings);
  requirePanelUrl(deps);
  // Its agent server works in a folder of the server, beside this service or in a project of their own.
  requireToGiveHostAccess(deps, access);
  const record = requireService(deps, target);
  const app = record.id === null ? undefined : repo.findApp(deps.db, record.id);
  if (app === undefined) {
    throw notFound("This service is not linked to the Studio.");
  }
  if (hasOwnAgent(deps, app)) {
    throw conflict("studio_project_isolated", "This project has an agent server of its own already.");
  }
  if (isolating.has(app.serviceId)) {
    throw conflict("studio_project_isolating", "This project is being given its own agent server already.");
  }
  isolating.add(app.serviceId);
  try {
    return await isolate(deps, { target, record, app, model, access, actorEmail, isAdmin });
  } finally {
    isolating.delete(app.serviceId);
  }
}

interface Isolation {
  target: ServiceTarget;
  record: ServiceRecord;
  app: repo.StudioAppRow;
  model: Model;
  access: Access;
  actorEmail: string | undefined;
  isAdmin: boolean;
}

async function isolate(deps: AppDeps, isolation: Isolation): Promise<StudioIsolated> {
  const { target, record, app, model, access, actorEmail, isAdmin } = isolation;
  const hostDir = posix.join(projectsHostDir(deps, model.agent), folderOf(model, app.workspaceDir));
  const folder = await inspectFolder(deps, model, app.workspaceDir);
  if (!folder.exists) {
    throw conflict("studio_folder_missing", `The agent server has no folder ${app.workspaceDir}.`);
  }
  requireNoCredentials(folder, app.workspaceDir);
  const origin = withoutCredentials(folder.origin);
  const repository = repositoryOf(app, origin);
  const now = new Date(deps.now());

  const shared = repo
    .listConversations(deps.db, app.serviceId)
    .filter((conversation) => conversation.sharedAgent)
    .slice(0, 20);

  // Its service lives in an Opsifier project of its own: its agent server goes next to it.
  if (record.projectName !== model.agent.project) {
    const token = newGitToken();
    const agent = await createOwnAgent(deps, {
      project: record.projectName,
      name: freeName(deps, record.projectName, OWN_AGENT),
      model,
      hostDir,
      workspaceDir: app.workspaceDir,
      appId: app.serviceId,
      addresses: remoteAddresses(repository, origin),
      token,
      showsSite: app.site !== null,
      actorEmail,
    });
    repo.setAppAgent(
      deps.db,
      app.serviceId,
      {
        agentServiceId: agent.id,
        gitHost: repository.host,
        repository: repository.path,
        gitTokenHash: hashGitToken(token),
      },
      now,
    );
    await pauseShared(deps, model, shared);
    recordIsolation(deps, record.projectName, actorEmail, target, repository);
    return { project: record.projectName, service: record.name };
  }

  // Among other projects' previews: only a preview the Studio knows how to make moves.
  if (!folder.vite) {
    throw conflict(
      "studio_preview_not_movable",
      `${target.projectName}/${target.serviceName} is not the preview of a Vite project, which the Studio knows how to make again, so it is not moved: move it to an Opsifier project of its own, then give it its agent server.`,
    );
  }

  const own = await createOwnProject(deps, {
    model,
    folder: posix.basename(app.workspaceDir),
    hostDir,
    workspaceDir: app.workspaceDir,
    repository,
    origin,
    preview: { uid: folder.uid, gid: folder.gid, setup: null, env: "" },
    access,
    actorEmail,
    isAdmin,
  });
  deps.db.transaction((tx) =>
    repo.moveApp(tx, app.serviceId, {
      serviceId: own.preview.id,
      workspaceDir: app.workspaceDir,
      agentServiceId: own.agent.id,
      gitHost: repository.host,
      repository: repository.path,
      gitTokenHash: own.gitTokenHash,
      pushesTo: app.pushesTo,
      madeFrom: app.madeFrom,
      setup: app.setup,
      site: app.site,
      viewing: null,
      // The move starts what it makes: the project is not on pause anymore.
      paused: null,
      createdAt: app.createdAt,
      updatedAt: now,
    }),
  );
  await rewriteRoutes(deps, { projectName: own.project, serviceName: OWN_PREVIEW });
  await rewriteRoutes(deps, target);
  await pauseShared(deps, model, shared);
  await stopOldPreview(deps, target, actorEmail);
  recordIsolation(deps, own.project, actorEmail, target, repository);
  return { project: own.project, service: OWN_PREVIEW };
}

/** The shared agent server, which holds the GitHub token, stops working on the project's folder. */
export async function pauseShared(
  deps: AppDeps,
  model: Model,
  conversations: readonly repo.StudioConversationRow[],
): Promise<void> {
  if (conversations.length === 0) {
    return;
  }
  try {
    await callAgent(
      deps,
      model.agent,
      conversations.map((conversation) => ({
        method: "POST" as const,
        path: `/api/conversations/${conversation.id}/pause`,
      })),
    );
  } catch (error) {
    deps.logger.warn(
      { err: error },
      "Could not pause a Studio project's conversations on the shared agent server",
    );
  }
}

/** The project's preview so far, out of the Studio now, is stopped: it would show the folder to anyone. */
async function stopOldPreview(
  deps: AppDeps,
  target: ServiceTarget,
  actorEmail: string | undefined,
): Promise<void> {
  const record = findService(deps.db, target.projectName, target.serviceName);
  if (
    record === undefined ||
    record.deployed === null ||
    record.spec.stopped ||
    indexActiveActions(deps).has(`${target.projectName}/${target.serviceName}`)
  ) {
    return;
  }
  try {
    await enqueueStop(deps, target, actorEmail);
  } catch (error) {
    deps.logger.warn({ err: error, ...target }, "Could not stop a Studio project's preview so far");
  }
}

function recordIsolation(
  deps: AppDeps,
  project: string,
  actorEmail: string | undefined,
  from: ServiceTarget,
  repository: StudioRepository,
): void {
  deps.actions.record({
    type: "studio.isolate",
    title: `Give ${from.projectName}/${from.serviceName} an agent server of its own, in ${project}, for ${repositoryLabel(repository)}`,
    projectName: project,
    serviceName: OWN_PREVIEW,
    actorEmail,
  });
}

/** Every Studio project still on the shared agent server gets its own, one after the other. */
export async function isolateAllStudioApps(
  deps: AppDeps,
  access: Access,
  actorEmail: string | undefined,
  isAdmin: boolean,
): Promise<StudioIsolateAll> {
  const result: StudioIsolateAll = { isolated: [], failed: [] };
  for (const app of repo.listLinkedApps(deps.db)) {
    if (hasOwnAgent(deps, app)) {
      continue;
    }
    const from = { project: app.projectName, service: app.serviceName };
    try {
      const to = await isolateStudioApp(
        deps,
        { projectName: app.projectName, serviceName: app.serviceName },
        access,
        actorEmail,
        isAdmin,
      );
      result.isolated.push({ from, to });
    } catch (error) {
      if (!(error instanceof AppError)) {
        deps.logger.warn({ err: error, ...from }, "Could not give a Studio project its own agent server");
      }
      result.failed.push({ ...from, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}
