import { posix } from "node:path";
import {
  cloneUrlOf,
  type LookAtRepositoryRequest,
  parseRepositoryAddress,
  repositoryLabel,
  type StudioAgent,
  type StudioAppDetail,
  type StudioLook,
  type StudioRepository,
  type StudioSetup,
} from "@opsifier/contract";
import type { z } from "zod";
import type { AppDeps } from "../../core/context";
import { AppError, badRequest, conflict } from "../../core/errors";
import { requireToGiveHostAccess } from "../access/guard";
import type { Access } from "../access/rules";
import { getPanelDomainSettings } from "../server/settings";
import { createFromDefinition } from "../service-definition/service";
import { findService } from "../services/repo";
import { requireService, type ServiceTarget } from "../services/service";
import { type Model, requireModel, requirePanelUrl } from "./agents";
import { serversOf } from "./dev-servers";
import { inspectFolder, requireNoCredentials } from "./folder";
import { isOnGithub } from "./git-hosts";
import {
  createBesideSite,
  createInPlace,
  createOwnProject,
  deployOwnProject,
  type OwnProject,
  type OwnProjectOptions,
  takenOver,
} from "./own-project";
import { listPlaces, type PlaceRecord, requireOwnData, requirePlace } from "./places";
import { inspectorEnv, PREVIEW_RESOURCES, previewDockerfile, withPreviewEnv } from "./preview";
import * as repo from "./repo";
import {
  cloneInAgent,
  dropCopy,
  lookInAgent,
  notItsOwnBranch,
  type RepositoryCopy,
  requireReachable,
} from "./repository-copy";
import { getStudioApp, linkStudioApp, requireAgent, rewriteRoutes } from "./service";
import { readStudioSettings } from "./settings";
import { layFolders, releaseSites, requireSite, shownAt } from "./site";

type AddProject = z.output<typeof import("@opsifier/contract").addStudioProjectRequest>;

/** A service's default address is `<project>-<service>.<base>`, and a DNS label holds 63 characters. */
const MAX_LABEL = 63;
const PREVIEW_SUFFIX = "-preview";

const REPOSITORY_PROBLEMS = {
  invalid:
    "Give the address of a Git repository, such as https://github.com/owner/name or https://git.example.com/team/site, or owner/name for one on GitHub.",
  insecure: "Give the repository's https:// address: over http, its host would be sent the token in clear.",
  credentials:
    "Leave the user and the password out of the address: the Studio's keys, in its settings, are where a token goes.",
} as const;

/** A repository from its address, its SSH address, or owner/name for one on GitHub. */
export function parseRepository(input: string): StudioRepository {
  const parsed = parseRepositoryAddress(input);
  if ("problem" in parsed) {
    const message = REPOSITORY_PROBLEMS[parsed.problem];
    throw badRequest("studio_repository_invalid", message, { repository: message });
  }
  return parsed;
}

/** The project's folder name, from the repository's: lowercase letters, digits and dashes. */
export function folderName(repository: StudioRepository): string {
  const name = (repository.path.split("/").at(-1) ?? "")
    .replace(/\.git$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return name === "" ? "project" : name;
}

/** The preview's service name, short enough for its default address in the agent server's project. */
export function previewName(project: string, folder: string): string {
  const room = MAX_LABEL - project.length - 1 - PREVIEW_SUFFIX.length;
  const base = folder.slice(0, Math.max(1, room)).replace(/-+$/g, "");
  return `${base || "project"}${PREVIEW_SUFFIX}`;
}

/**
 * The server's folder behind the projects folder, from the agent server's mounts. A preview mounts
 * the same folder, so that what the agent writes shows at once.
 */
export function projectsHostDir(deps: AppDeps, agent: StudioAgent & { projectsDir: string }): string {
  const record = requireService(deps, { projectName: agent.project, serviceName: agent.service });
  const covering = record.spec.mounts
    .filter((mount) => mount.type === "bind")
    .filter(
      (mount) => agent.projectsDir === mount.mountPath || agent.projectsDir.startsWith(`${mount.mountPath}/`),
    )
    .sort((a, b) => b.mountPath.length - a.mountPath.length)[0];
  if (covering === undefined || covering.type !== "bind") {
    throw conflict(
      "studio_projects_unmounted",
      `The agent server's service has no folder of the server mounted at ${agent.projectsDir}. Add one in its Storage tab, then add the project again.`,
    );
  }
  return posix.join(covering.hostPath, posix.relative(covering.mountPath, agent.projectsDir));
}

/**
 * The branch a new project pushes to, and to no other, or null for one that works on the repository's own.
 * Left out, a project on GitHub works as they always have, on the branch that was copied; on any other
 * host it gets a branch of its own, since a push there can be what puts a site online.
 */
function branchToPushTo(
  { pushTo, branch }: Pick<AddProject, "pushTo" | "branch">,
  repository: StudioRepository,
  folder: string,
): string | null {
  if (pushTo === undefined) {
    return isOnGithub(repository) ? null : `studio/${folder}`;
  }
  if (pushTo !== null && pushTo === branch) {
    throw notItsOwnBranch();
  }
  return pushTo;
}

/** What only a project with an agent server of its own can have, since the panel stands between the two. */
function refuseOnSharedAgent(
  repository: StudioRepository,
  { pushTo, setup, inPlaceOf, site }: Partial<Pick<AddProject, "pushTo" | "setup" | "inPlaceOf" | "site">>,
): void {
  const why = !isOnGithub(repository)
    ? "a repository elsewhere than on GitHub is reached through the panel, by a project's own agent server."
    : (pushTo ?? null) !== null
      ? "only then does the panel keep an agent to a branch of its own."
      : (setup ?? null) !== null
        ? "next to the projects of the shared agent server, a preview runs Vite only."
        : (inPlaceOf ?? site ?? null) !== null
          ? "only an agent server of the project's own works in a copy of a site."
          : null;
  if (why !== null) {
    throw conflict(
      "studio_agent_per_project_off",
      `Turn on « One agent per project » in the Studio's settings first: ${why}`,
    );
  }
}

/** The folders and the copies that projects are being added in: two at once would take each other's services. */
const adding = new Set<string>();

/** One project at a time in a folder, and in a copy. */
async function alone<T>(places: readonly string[], work: () => Promise<T>): Promise<T> {
  if (places.some((one) => adding.has(one))) {
    throw conflict(
      "studio_project_adding",
      "Another project is being added there: wait until it is, then try again.",
    );
  }
  for (const one of places) {
    adding.add(one);
  }
  try {
    return await work();
  } finally {
    for (const one of places) {
      adding.delete(one);
    }
  }
}

/** A repository as whoever adds it reads it. */
const viewOf = (repository: StudioRepository) => ({
  host: repository.host,
  label: repositoryLabel(repository),
  url: cloneUrlOf(repository).replace(/\.git$/, ""),
});

/**
 * What a repository has that a preview can run, looked at before the project is added: whoever adds it
 * then chooses, and nothing is kept of the look.
 */
export async function lookAtRepository(deps: AppDeps, request: LookAtRepositoryRequest): Promise<StudioLook> {
  const settings = readStudioSettings(deps);
  const agent = requireAgent(deps);
  const asked = parseRepository(request.repository);
  const own = settings.agentPerProject;
  if (!own) {
    refuseOnSharedAgent(asked, {});
  }
  const repository = isOnGithub(asked) ? asked : await requireReachable(deps, asked);
  const facts = await lookInAgent(deps, agent, repository, { branch: request.branch }, own);
  const name = folderName(repository);
  return {
    repository: viewOf(repository),
    branch: facts.branch,
    name,
    servers: serversOf(facts, name),
    places: own ? await listPlaces(deps) : [],
  };
}

/**
 * The development server of a project that was added without a word on what its preview runs, and that is
 * no Vite project at the root of its repository: the only one there is, or a refusal that says what to
 * choose between. Nothing is guessed when there are several.
 */
async function onlyServer(
  deps: AppDeps,
  agent: StudioAgent,
  repository: StudioRepository,
  {
    workspaceDir,
    own,
    name,
    asked,
    asOthers,
  }: { workspaceDir: string; own: boolean; name: string; asked: null | undefined; asOthers: boolean },
): Promise<StudioSetup> {
  const label = repositoryLabel(repository);
  if (!own || (asked === null && !asOthers)) {
    throw new AppError(
      422,
      "studio_project_unsupported",
      `${label} does not use Vite at its root, which is what the Studio's previews run by themselves.${
        own
          ? ""
          : " Turn on « One agent per project » in the Studio's settings to have one run something else."
      }`,
    );
  }
  const facts = await lookInAgent(deps, agent, repository, { dir: workspaceDir }, own);
  const found = serversOf(facts, name, { asOthers }).flatMap(({ framework, setup }) =>
    framework === null || setup === null || (asked === null && setup.directory !== "")
      ? []
      : [{ framework, setup }],
  );
  const [only] = found;
  if (only !== undefined && found.length === 1) {
    return only.setup;
  }
  throw new AppError(
    422,
    "studio_setup_needed",
    only === undefined
      ? `No development server the Studio knows was found in ${label}: say in \`setup\` which command starts it, and in which folder.`
      : `${label} has several: ${found.map(({ framework, setup }) => `${framework} in ${setup.directory || "its root"}`).join(", ")}. Say in \`setup\` which one the preview runs.`,
  );
}

/**
 * Adds a project to the Studio from its Git repository: copies it into the projects folder from inside
 * the agent server's container, makes its preview next to the agent server, and links the two. When each
 * project has an agent server of its own, the preview and that agent server go in an Opsifier project of
 * their own instead: only there does the panel stand between the agent and the repository, so only there
 * can it be on another host than GitHub, or keep the agent to a branch of its own. They can also go in a
 * project that was made as a copy of another one: the preview then takes the place of one of its services, or
 * shows a site of it that keeps its own image. The preview's first deployment installs the project's
 * dependencies; the Studio starts it again when it is opened.
 */
export async function addStudioProject(
  deps: AppDeps,
  request: AddProject,
  access: Access,
  actorEmail: string | undefined,
  isAdmin: boolean,
): Promise<StudioAppDetail> {
  const settings = readStudioSettings(deps);
  const agent = settings.agent;
  if (!settings.enabled || agent === null) {
    throw conflict("studio_off", "Turn the Studio on and choose its agent server first.");
  }
  const projectsDir = agent.projectsDir;
  if (projectsDir === null) {
    throw conflict(
      "studio_projects_unset",
      "Set the Studio's projects folder first, in its settings: where projects go in the agent server's container.",
    );
  }
  const asked = parseRepository(request.repository);
  const own = settings.agentPerProject;
  if (!own) {
    refuseOnSharedAgent(asked, request);
  }
  // Its preview works in a folder of the server. Nothing is copied there for who may not give it one.
  requireToGiveHostAccess(deps, access);
  const folder = request.name ?? folderName(asked);
  const pushesTo = branchToPushTo(request, asked, folder);
  const service = previewName(agent.project, folder);
  if (!own && findService(deps.db, agent.project, service) !== undefined) {
    throw conflict(
      "studio_project_exists",
      `${agent.project}/${service} already exists: link it from the Studio, or remove it first.`,
    );
  }
  const hostDir = posix.join(projectsHostDir(deps, { ...agent, projectsDir }), folder);
  const workspaceDir = posix.join(projectsDir, folder);
  if (repo.listLinkedApps(deps.db).some((app) => app.workspaceDir === workspaceDir)) {
    throw conflict(
      "studio_project_exists",
      `The Studio has a project on ${workspaceDir} already: give this one another name.`,
      { name: "Another project has this name" },
    );
  }
  const model = own ? requireModel(deps, settings) : null;
  if (own) {
    requirePanelUrl(deps);
  }
  const copied = (request.inPlaceOf ?? request.site)?.project;
  return alone([workspaceDir, ...(copied === undefined ? [] : [copied])], () =>
    addThere(deps, {
      request,
      asked,
      agent,
      own,
      model,
      folder,
      pushesTo,
      service,
      hostDir,
      workspaceDir,
      access,
      actorEmail,
      isAdmin,
    }),
  );
}

interface Addition {
  request: AddProject;
  asked: StudioRepository;
  agent: StudioAgent;
  own: boolean;
  /** What its own agent server is made like, when it gets one. */
  model: Model | null;
  folder: string;
  pushesTo: string | null;
  /** Its preview's name next to the shared agent server. */
  service: string;
  hostDir: string;
  workspaceDir: string;
  access: Access;
  actorEmail: string | undefined;
  isAdmin: boolean;
}

/** The services of a copied project that it works in, once they can be: neither for a project of its own. */
async function choosePlaces(
  deps: AppDeps,
  { inPlaceOf, site, env }: AddProject,
): Promise<{ place: PlaceRecord | null; shown: PlaceRecord | null }> {
  const place = inPlaceOf === null ? null : requirePlace(deps, inPlaceOf, "inPlaceOf");
  const shown = site === null ? null : requirePlace(deps, site, "site");
  if (place !== null) {
    await requireOwnData(deps, { ...place, spec: takenOver(deps, place, env) }, "env");
  }
  if (shown !== null) {
    await requireOwnData(deps, shown, "site");
  }
  return { place, shown };
}

async function addThere(deps: AppDeps, addition: Addition): Promise<StudioAppDetail> {
  const { request, asked, agent, own, pushesTo, workspaceDir, actorEmail } = addition;
  // Before anything is copied.
  await choosePlaces(deps, request);

  const repository = isOnGithub(asked) ? asked : await requireReachable(deps, asked);
  const copy = await cloneInAgent(
    deps,
    agent,
    repository,
    workspaceDir,
    { branch: request.branch, pushesTo, folder: request.setup?.directory },
    own,
  );
  let added: { target: ServiceTarget; where: string };
  try {
    added = await addCopied(deps, addition, repository, copy);
  } catch (error) {
    // On the shared agent server, a service made by hand can still show the one that the Studio's can't. Somebody
    // may have linked one to this copy meanwhile as well: it is theirs then.
    const isTaken = repo.listLinkedApps(deps.db).some((app) => app.workspaceDir === workspaceDir);
    if (own && !copy.reused && !isTaken) {
      await dropCopy(deps, agent, workspaceDir);
    }
    throw error;
  }
  const { target, where } = added;
  if (!own) {
    await linkStudioApp(deps, target, { workspaceDir });
  }
  deps.actions.record({
    type: "studio.add-project",
    title: `Add ${repositoryLabel(repository)} to the Studio${where}${pushesTo === null ? "" : `, on the branch ${pushesTo}`}`,
    ...target,
    actorEmail,
  });
  return getStudioApp(deps, target);
}

/** Makes the services of a project whose repository was copied. Those it made are gone when it is refused. */
async function addCopied(
  deps: AppDeps,
  addition: Addition,
  repository: StudioRepository,
  copy: RepositoryCopy,
): Promise<{ target: ServiceTarget; where: string }> {
  const { request, agent, own, model, folder, pushesTo, service, hostDir, workspaceDir } = addition;
  const { access, actorEmail, isAdmin } = addition;
  const { site } = request;
  const inPlace = request.inPlaceOf !== null;
  const label = repositoryLabel(repository);
  if (request.setup && copy.folder === false) {
    const said = `${label} has no folder ${request.setup.directory} on ${copy.branch}.`;
    throw new AppError(422, "studio_setup_folder_missing", said, { "setup.directory": said });
  }
  const setup =
    request.setup ??
    (site !== null || (copy.vite && !inPlace)
      ? null
      : await onlyServer(deps, agent, repository, {
          workspaceDir,
          own,
          name: folder,
          asked: copy.vite ? null : request.setup,
          asOthers: inPlace,
        }));

  if (model !== null) {
    const report = await inspectFolder(
      deps,
      model,
      workspaceDir,
      "",
      site?.folders.map(({ from }) => from),
    );
    // A copy reused as it was may carry a credential in its git settings, which its agent would read.
    requireNoCredentials(report, workspaceDir);
    // As they are now: the copy can take minutes, and nobody waited for it.
    const { place, shown } = await choosePlaces(deps, request);
    const options: OwnProjectOptions = {
      model,
      folder,
      hostDir,
      workspaceDir,
      repository,
      origin: cloneUrlOf(repository),
      preview: { uid: copy.uid, gid: copy.gid, setup, env: request.env },
      access,
      actorEmail,
      isAdmin,
    };
    let where = ", with an agent server of its own";
    let created: OwnProject;
    if (site !== null && shown !== null) {
      requireSite(deps, site, shown, report);
      const looksAt = { target: await shownAt(deps, site, shown), host: site.host };
      created = await createBesideSite(deps, options, shown.projectName, looksAt);
      where = `, on the site ${shown.projectName}/${shown.name}`;
    } else if (place !== null && setup !== null) {
      const preview = { ...options.preview, setup };
      created = await createInPlace(deps, { ...options, preview }, place);
      where = `, in place of ${place.projectName}/${place.name}`;
    } else {
      created = await createOwnProject(deps, options);
    }
    const ownTarget = { projectName: created.project, serviceName: created.preview.name };
    try {
      await linkStudioApp(deps, ownTarget, { workspaceDir });
      repo.setAppAgent(
        deps.db,
        created.preview.id,
        {
          agentServiceId: created.agent.id,
          gitHost: repository.host,
          repository: repository.path,
          gitTokenHash: created.gitTokenHash,
          pushesTo,
          madeFrom: pushesTo === null || copy.madeFrom === pushesTo ? null : (copy.madeFrom ?? null),
          setup: created.setup === null ? null : JSON.stringify(created.setup),
          site: shown === null ? null : JSON.stringify({ ...site, serviceId: shown.id }),
        },
        new Date(deps.now()),
      );
      // Linked first, so that the preview never answers without the Studio's sign-in. What was there before is
      // the first to be deployed: when that is refused, nothing is under way.
      if (site !== null && shown !== null) {
        const { folders, php } = site;
        layFolders(deps, shown, { app: created.preview.id, hostDir, folders, php }, actorEmail);
      }
      deployOwnProject(deps, created, actorEmail);
    } catch (error) {
      repo.deleteApp(deps.db, created.preview.id);
      // A site that sleeps was given the project's folders without being deployed.
      releaseSites(deps, { actorEmail });
      await created.undo();
      await rewriteRoutes(deps, ownTarget);
      throw error;
    }
    return { target: ownTarget, where };
  }

  const panel = getPanelDomainSettings(deps).url;
  await createFromDefinition(
    deps,
    agent.project,
    {
      name: service,
      source: { type: "dockerfile", dockerfile: previewDockerfile(copy) },
      env: withPreviewEnv(request.env, inspectorEnv(panel)),
      domains: [],
      mounts: [{ type: "bind", hostPath: hostDir, mountPath: "/app", acknowledgeRisk: false }],
      resources: PREVIEW_RESOURCES,
      deploy: true,
    },
    access,
    actorEmail,
    isAdmin,
  );
  return { target: { projectName: agent.project, serviceName: service }, where: "" };
}
