import {
  type DeliveryEnvironment,
  type FoundPipelineProject,
  githubRepository,
  type PipelineProjectEntry,
  type PipelineProjectList,
  type PipelineProjectsQuery,
  type PipelineRefusal,
  type PipelineService,
  type PipelineSettings,
  type ProjectPipeline,
  type QuietHours,
  type SavePipelineRequest,
} from "@opsifier/contract";
import type { Context } from "hono";
import type { AppDeps, AppEnv } from "../../core/context";
import { badRequest, notFound } from "../../core/errors";
import { type LinkProjectPipeline, linkProjectPipeline } from "../../core/link/protocol";
import { type Access, canSeeProject, hasProjectLevel } from "../access/rules";
import { dropPipelineBuilds } from "../images/builds";
import { targetsOf } from "../images/plan";
import { listImages } from "../images/repo";
import { repositoryOf, sourceKey } from "../images/source";
import { listNodeServices } from "../nodes/directory";
import { isOfAnotherVersion } from "../nodes/exchange";
import { askNodes, nodesWith } from "../nodes/gather";
import { listProjects } from "../projects/repo";
import { companionsOf } from "../service-tabs/checked-deploys/service";
import { githubRepositoryKey, tryRepositoryKey } from "../service-tabs/source/identity";
import { normalizeImageReference } from "../services/foreign-images";
import { listServiceRecords, type ServiceRecord } from "../services/repo";
import { requireProject, type ServiceTarget } from "../services/service";
import { allRefusals, refusalsOf, underWay } from "./barrier";
import { environmentOf, environmentsIn, isQuietNow, type KnowingDeps, knownOf, servicesKnown } from "./known";
import {
  findEnvironment,
  findPipelineProject,
  listEnvironments,
  listPipelineProjects,
  readPipeline,
  switchProject,
  trackersOf,
  writeEnvironment,
  writePipeline,
} from "./repo";
import { settleRequests } from "./requests";

const iso = (date: Date | undefined): string | null => date?.toISOString() ?? null;

const byName = (one: { serviceName: string }, other: { serviceName: string }): number =>
  one.serviceName.localeCompare(other.serviceName, "en");

/** What somebody said of the projects in reach, by name: of one nobody has spoken of, that it is off. */
function entriesOf(deps: KnowingDeps, access: Access): PipelineProjectEntry[] {
  const isAnyDeclared = listEnvironments(deps.db).length > 0;
  const switched = new Map(listPipelineProjects(deps.db).map((row) => [row.projectName, row]));
  return listProjects(deps.db)
    .filter(({ name }) => canSeeProject(access, name))
    .map(({ name: projectName }) => {
      const row = switched.get(projectName);
      const environments = isAnyDeclared ? [...environmentsIn(deps, projectName)] : [];
      const namesIn = (wanted: DeliveryEnvironment): string[] =>
        environments.flatMap(([name, environment]) => (environment === wanted ? [name] : [])).sort();
      return {
        projectName,
        on: row?.isOn === true,
        stop: row?.stop ?? null,
        staging: namesIn("staging"),
        production: namesIn("production"),
      };
    })
    .sort((one, other) => one.projectName.localeCompare(other.projectName, "en"));
}

/** The whole panel, with the projects in reach where somebody said something of it. */
export function readSettings(deps: AppDeps, access: Access): PipelineSettings {
  const { on, quietHours, changedBy, changedAt } = readPipeline(deps.db);
  const switched = new Set(listPipelineProjects(deps.db).map(({ projectName }) => projectName));
  return {
    on,
    quietHours,
    quietNow: isQuietNow(deps, quietHours),
    changedBy,
    changedAt,
    projects: entriesOf(deps, access).filter(
      ({ projectName, staging, production }) =>
        switched.has(projectName) || staging.length + production.length > 0,
    ),
  };
}

/** A host and a path on it. */
const NAMES_ONE = /^[^/]+\/./;

/** What a repository is compared by, whichever way its address was written. What names none is said to be wrong. */
function repositoryAsked(text: string): string {
  const written = text.replace(/\/+$/, "");
  const github = githubRepository.safeParse(written);
  if (github.success) {
    return githubRepositoryKey(github.data);
  }
  // People leave out how it is reached, or who signs in over SSH.
  const ways = written.includes("://") ? [written] : [written, `https://${written}`, `git@${written}`];
  const key = ways.map((way) => tryRepositoryKey(way)).find((each) => each !== null && NAMES_ONE.test(each));
  if (key === undefined || key === null) {
    throw badRequest("not_a_repository", "This is not the address of a repository.", {
      repository: "Enter owner/repository for one on GitHub, or the address of any other",
    });
  }
  return key;
}

/** The projects in reach, or those that a repository or an issue tracker leads to. */
export function findProjects(
  deps: KnowingDeps,
  access: Access,
  { repository, tracker }: PipelineProjectsQuery,
): PipelineProjectList {
  const wanted = repository === undefined ? undefined : repositoryAsked(repository);
  const images = listImages(deps.db);
  const items = entriesOf(deps, access).flatMap((entry): FoundPipelineProject[] => {
    const { projectName } = entry;
    const readsAll = hasProjectLevel(access, projectName, "operator");
    const trackers = readsAll ? trackersOf(deps.db, projectName) : [];
    const own = images.filter(
      (image) =>
        image.projectName === projectName &&
        (wanted === undefined || (readsAll && sourceKey(image.source) === wanted)),
    );
    return (wanted !== undefined && own.length === 0) ||
      (tracker !== undefined && !trackers.includes(tracker))
      ? []
      : [
          {
            ...entry,
            trackers,
            images: own.map(({ name, source }) => ({
              name,
              repository: readsAll ? repositoryOf(source) : null,
            })),
          },
        ];
  });
  return { panelOn: readPipeline(deps.db).on, items };
}

const say = (on: boolean): string => (on ? "on" : "off");

const sayHours = (hours: QuietHours | null): string =>
  hours === null
    ? "Let delivery pipelines act at any time"
    : `Keep delivery pipelines from acting from ${hours.from} to ${hours.to} (${hours.timeZone})`;

/** Each of the two is changed on its own, and leaves its own line in the activity. */
export function saveSettings(
  deps: AppDeps,
  access: Access,
  { on, quietHours }: SavePipelineRequest,
): PipelineSettings {
  const changedBy = access.principal.user.email;
  const now = readPipeline(deps.db);
  const next = { on: on ?? now.on, quietHours: quietHours === undefined ? now.quietHours : quietHours };
  writePipeline(deps.db, { ...next, changedBy }, new Date(deps.now()));
  if (!next.on) {
    dropPipelineBuilds(deps);
  }
  const titles = [
    ...(on === undefined ? [] : [`Turn delivery pipelines ${say(on)} on this panel`]),
    ...(quietHours === undefined ? [] : [sayHours(quietHours)]),
  ];
  for (const title of titles) {
    deps.actions.record({ type: "pipeline.settings", title, actorEmail: changedBy });
  }
  return readSettings(deps, access);
}

/** Only what somebody said of has companions worth finding: the rest is out of reach whatever is beside it. */
async function companionsIfAny(deps: AppDeps, target: ServiceTarget, isDeclared: boolean): Promise<string[]> {
  try {
    return isDeclared ? await companionsOf(deps, target) : [];
  } catch (error) {
    deps.logger.debug({ err: error, ...target }, "Could not tell what a deployment would take along");
    return [];
  }
}

/** What only a panel can tell of a project: a deployment under way holds back all of its services. */
const underWayIn = (deps: AppDeps, projectName: string): PipelineRefusal[] =>
  deps.config.link === null && underWay(deps, projectName) !== null ? ["deployment_under_way"] : [];

/** Where a service gets its image, whichever version of it. Null for one that has none of its own. */
const placeOf = ({ spec: { source } }: ServiceRecord): string | null =>
  source?.type === "image" ? normalizeImageReference(source.image) : null;

type KnownService = LinkProjectPipeline["services"][number];

/** The services of a project, each with the image of this project that goes where it gets its own. */
function withImages(
  deps: AppDeps,
  projectName: string,
  services: readonly KnownService[],
): PipelineService[] {
  const names = new Map(
    listImages(deps.db, [projectName]).flatMap((image) =>
      targetsOf(deps, image).map(({ key }) => [normalizeImageReference(key), image.name] as const),
    ),
  );
  return services.map(({ runs, ...service }) => ({ ...service, image: names.get(runs ?? "") ?? null }));
}

const ownServices = (deps: AppDeps, projectName: string): Promise<KnownService[]> =>
  Promise.all(
    listServiceRecords(deps.db, projectName).map(async (record): Promise<KnownService> => {
      const target: ServiceTarget = { projectName, serviceName: record.name };
      const environment = environmentOf(deps, projectName, record.id);
      const companions = await companionsIfAny(deps, target, environment === "staging");
      const said = record.id === null ? undefined : findEnvironment(deps.db, projectName, record.id);
      return {
        serviceName: record.name,
        node: null,
        environment,
        changedBy: said?.changedBy ?? null,
        changedAt: iso(said?.changedAt),
        image: null,
        runs: placeOf(record),
        refusals: allRefusals(refusalsOf(deps, target, { companions }), underWayIn(deps, projectName)),
      };
    }),
  );

/** What this server knows of a project, which on a node is all there is to say of the services it runs. */
export async function readHere(deps: AppDeps, projectName: string): Promise<LinkProjectPipeline> {
  requireProject(deps, projectName);
  const { on, stopped, quietHours } = knownOf(deps, projectName);
  const row = findPipelineProject(deps.db, projectName);
  const isPanel = deps.config.link === null;
  return {
    projectName,
    panelOn: isPanel ? readPipeline(deps.db).on : on,
    on: isPanel ? row?.isOn === true : on && !stopped,
    stop: row?.stop ?? null,
    quietNow: isQuietNow(deps, quietHours),
    changedBy: row?.changedBy ?? null,
    changedAt: iso(row?.changedAt),
    services: await ownServices(deps, projectName),
  };
}

/** A project as a whole: each node says what holds a pipeline back from the services it runs. */
export async function readEverywhere(
  deps: AppDeps,
  c: Context<AppEnv>,
  projectName: string,
): Promise<ProjectPipeline> {
  requireProject(deps, projectName);
  await settleRequests(deps, projectName);
  const own = await readHere(deps, projectName);
  const nodes = nodesWith(deps, projectName);
  if (nodes.length === 0) {
    return { ...own, services: withImages(deps, projectName, own.services) };
  }
  const answers = await askNodes(deps, c, nodes, linkProjectPipeline, {
    path: `/api/v1/projects/${projectName}/pipeline`,
  });
  const there = answers.flatMap(({ node, value }) => {
    // One of another version is asked for nothing of the kind, whatever it says of itself.
    const services = isOfAnotherVersion(deps, node) ? undefined : value?.services;
    const said = new Map(services?.map((service) => [service.serviceName, service]));
    return listNodeServices(deps.db, { project: projectName, nodeId: node.id }).map(
      ({ name, serviceId }): KnownService => {
        const target = { projectName, serviceName: name };
        const saved = serviceId === null ? undefined : findEnvironment(deps.db, projectName, serviceId);
        // The panel is the first to refuse, and its server then does by itself.
        const here = allRefusals(refusalsOf(deps, target), underWayIn(deps, projectName));
        return {
          serviceName: name,
          node: node.name,
          environment: saved?.environment ?? null,
          changedBy: saved?.changedBy ?? null,
          changedAt: iso(saved?.changedAt),
          image: null,
          runs: said.get(name)?.runs ?? null,
          refusals: allRefusals(here, said.get(name)?.refusals ?? ["server_unreachable"]),
        };
      },
    );
  });
  // Read again: a node has just been asked, and may have told of a version that was taken back.
  return {
    ...(await readHere(deps, projectName)),
    services: withImages(deps, projectName, [...own.services, ...there].sort(byName)),
  };
}

export function saveProject(deps: AppDeps, access: Access, projectName: string, on: boolean): void {
  requireProject(deps, projectName);
  const changedBy = access.principal.user.email;
  switchProject(deps.db, projectName, on, changedBy, new Date(deps.now()));
  if (!on) {
    dropPipelineBuilds(deps, projectName);
  }
  deps.actions.record({
    type: "pipeline.project",
    title: `Turn the delivery pipelines of ${projectName} ${say(on)}`,
    projectName,
    actorEmail: changedBy,
  });
}

export function saveEnvironment(
  deps: AppDeps,
  access: Access,
  { projectName, serviceName }: ServiceTarget,
  environment: DeliveryEnvironment | null,
): void {
  requireProject(deps, projectName);
  const service = servicesKnown(deps.db, projectName).find(({ name }) => name === serviceName);
  if (service === undefined) {
    throw notFound("This service does not exist.");
  }
  const changedBy = access.principal.user.email;
  writeEnvironment(
    deps.db,
    { serviceId: service.id, projectName },
    environment,
    changedBy,
    new Date(deps.now()),
  );
  deps.actions.record({
    type: "pipeline.environment",
    title:
      environment === null
        ? `Leave unsaid what ${projectName}/${serviceName} is for`
        : `Declare ${projectName}/${serviceName} in ${environment}`,
    projectName,
    serviceName,
    actorEmail: changedBy,
  });
}
