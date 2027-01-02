import { mkdir, rename as moveDirectory, readdir, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type CreateServiceRequest,
  type LastEnd,
  MAX_SERVICES_PER_PROJECT,
  type RenameServiceRequest,
  type ServiceDetail,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { DockerDriverError } from "../../core/docker";
import { AppError, badRequest, conflict, notFound } from "../../core/errors";
import { namesElsewhere, runsElsewhere } from "../nodes/directory";
import { assertProgramMayChange, assertProgramMayTouchKept } from "../pipeline/barrier";
import { otherThan, processorName, processorOf } from "../processors/kinds";
import { isClosed } from "../project-move/hold";
import { movingOn } from "../project-move/repo";
import { PROXY_SERVICE } from "../projects/network";
import { findProject, type ProjectRow } from "../projects/repo";
import { assertNoCompanions } from "../service-tabs/companions/service";
import {
  assignDefaultDomain,
  listDomainRows,
  primaryUrl,
  toCompileDomains,
} from "../service-tabs/domains/service";
import { toPublicSource } from "../service-tabs/source/public";
import { hasPendingChanges } from "./applied";
import { compileService, type ProxyConfig, qualifiedName } from "./compile";
import { volumeName } from "./compile/mounts";
import { builtImageName, formerNames, heldImageName, networkNames } from "./compile/names";
import { lastEndOf } from "./endings";
import { hasDiskOfItsOwn } from "./own-disk";
import { assertNameFreeInDocker, isOwnedSwarmService, isOwnedVolume, removeOwnedService } from "./ownership";
import {
  countServices,
  deleteServiceRow,
  findService,
  insertService,
  listServiceIdentities,
  listServiceRecords,
  moveServiceRow,
  type ServiceIdentity,
  type ServiceKey,
  type ServiceRecord,
} from "./repo";
import { assertRuntimeCertain } from "./runtime-state";
import { type AppServiceSpec, appServiceSpec } from "./spec";
import { indexActiveActions, readLiveState, summarize } from "./status";

export interface ServiceTarget {
  projectName: string;
  serviceName: string;
}

const MAX_QUALIFIED_NAME = 63;

export function serviceDir(deps: Pick<AppDeps, "config">, project: string, service: string): string {
  return join(deps.config.dataDir, "projects", project, service);
}

/** A reported Docker failure on a synchronous route. Slow work reports its failures on the Action. */
export function dockerFailure(error: DockerDriverError): AppError {
  return new AppError(502, "docker_error", `Docker refused this: ${error.message}`);
}

export function requireProject(deps: Pick<AppDeps, "db">, name: string): ProjectRow {
  const project = findProject(deps.db, name);
  if (project === undefined) {
    throw notFound("This project does not exist.");
  }
  return project;
}

export function requireService(deps: Pick<AppDeps, "db">, target: ServiceTarget): ServiceRecord {
  const service = findService(deps.db, target.projectName, target.serviceName);
  if (service === undefined) {
    throw (
      runsElsewhere(deps.db, target.projectName, target.serviceName) ??
      notFound("This service does not exist.")
    );
  }
  return service;
}

/** How long the name of a project can be, for it to hold services with these names. */
export const roomForProjectName = (services: readonly string[]): number =>
  MAX_QUALIFIED_NAME - 1 - Math.max(0, ...services.map((name) => name.length));

/** Docker caps the qualified name, and each part only knows its own length. */
export function assertNameFits(project: string, service: string): void {
  if (qualifiedName(project, service).length > MAX_QUALIFIED_NAME) {
    throw badRequest("validation_failed", "Some fields need attention.", {
      name: `Must fit in ${MAX_QUALIFIED_NAME} characters together with the project name`,
    });
  }
}

/**
 * A project's services share one overlay network, and it has only so many addresses to give out. Those
 * on other servers count too, so that a project holds as many wherever they are.
 */
export function assertRoomForServices(deps: Pick<AppDeps, "db">, project: string, adding = 1): void {
  const held = countServices(deps.db, project) + namesElsewhere(deps.db, project).length;
  if (held + adding > MAX_SERVICES_PER_PROJECT) {
    throw conflict("too_many_services", "This project holds as many services as it can.");
  }
}

/** Everything a service answers to on its project's network, for having been copied or for its mail included. */
export const namesOf = ({
  projectName,
  name,
  copyOf,
  mailHosts,
}: Omit<ServiceIdentity, "type">): string[] => [
  ...networkNames(projectName, name),
  name,
  ...formerNames(copyOf),
  ...mailHosts,
];

/**
 * Every service is `<project>_<name>` and `<project>-<name>` on its project's network, and just
 * `<name>` there too. A copy also goes by the first two of what it was copied from. Those names mean
 * nothing outside that network. Whoever holds an address keeps it, so a name that would take one over
 * is refused, in terms that say nothing about whose it is. The project's services on other servers keep
 * theirs too: a name says which server to ask, so it means one service only.
 */
export function assertAddressFree(
  deps: Pick<AppDeps, "actions" | "config" | "db" | "now">,
  target: ServiceTarget,
  options: { moving?: ServiceTarget } = {},
): void {
  // Every way to a new name comes by here.
  assertProgramMayTouchKept(deps, target);
  const everywhere = networkNames(target.projectName, target.serviceName);
  const inProject = [...everywhere, target.serviceName];
  const { projectName } = target;
  const others = [
    ...listServiceIdentities(deps.db).filter((other) => other.projectName === projectName),
    ...namesElsewhere(deps.db, projectName).map((name) => ({
      projectName,
      name,
      copyOf: [],
      mailHosts: [],
    })),
  ];
  const taken =
    everywhere.includes(PROXY_SERVICE) ||
    others.some(
      (other) =>
        !(options.moving?.projectName === projectName && options.moving.serviceName === other.name) &&
        inProject.some((name) => namesOf(other).includes(name)),
    );
  if (taken) {
    throw conflict("address_taken", "This name can't be used: another service already answers to it.", {
      name: "Another service already answers to this name",
    });
  }
}

/** What the proxy is told of a service: its addresses, and all that stands between them and their visitors. */
export const proxyConfigOf = (deps: AppDeps, target: ServiceTarget, spec: AppServiceSpec): ProxyConfig =>
  compileService({
    project: requireProject(deps, target.projectName),
    // One that a move keeps closed answers its visitors as if it were stopped, whether or not it runs.
    service: {
      name: target.serviceName,
      spec: isClosed(deps, target) ? { ...spec, stopped: true } : spec,
    },
    domains: toCompileDomains(listDomainRows(deps.db, target)),
    dataDir: deps.config.dataDir,
    forceUpdate: 0,
  }).proxyConfig;

/** Recompiles the routes of a service and writes them. Traefik picks up the file by itself. */
export async function writeProxyConfig(
  deps: AppDeps,
  target: ServiceTarget,
  spec: AppServiceSpec,
): Promise<void> {
  if (spec.database !== null) {
    // A database has no routes, so it leaves the proxy's configuration exactly as it found it.
    return;
  }
  if (movingOn(deps.db, null).passing.has(`${target.projectName}/${target.serviceName}`)) {
    // Its visitors belong to the other server, and what passes them on to it is kept in the same file.
    return;
  }
  await deps.proxy.writeService(target.projectName, target.serviceName, proxyConfigOf(deps, target, spec));
}

export async function getServiceDetail(deps: AppDeps, target: ServiceTarget): Promise<ServiceDetail> {
  const record = requireService(deps, target);
  const live = await readLiveState(deps);
  return toDetail(deps, record, live, await lastEndOf(deps, record, live));
}

function toDetail(
  deps: AppDeps,
  record: ServiceRecord,
  live: Awaited<ReturnType<typeof readLiveState>>,
  lastEnd: LastEnd | null,
): ServiceDetail {
  const { source, notes, notesHidden, stopped } = record.spec;
  const target = { projectName: record.projectName, serviceName: record.name };
  const madeFor = processorOf(record.deployed?.madeFor);
  return {
    ...summarize(deps, record, live, indexActiveActions(deps)),
    source: source === null ? null : toPublicSource(source),
    notes,
    notesHidden,
    stopped,
    primaryUrl: primaryUrl(deps.db, target),
    pendingChanges: hasPendingChanges(deps, target, record),
    answering: record.answering,
    emulated:
      madeFor === null
        ? null
        : { madeFor: processorName(madeFor), server: processorName(otherThan(madeFor)) },
    lastEnd,
  };
}

/** Takes back a service that was being made, and that nothing was deployed of. */
export async function discardService(
  deps: AppDeps,
  { projectName, serviceName }: ServiceTarget,
): Promise<void> {
  deleteServiceRow(deps.db, projectName, serviceName);
  await deps.proxy.removeService(projectName, serviceName).catch(() => undefined);
  // Only an empty folder can go, so one that a former service of this name left its volumes in stays.
  await rmdir(serviceDir(deps, projectName, serviceName)).catch(() => undefined);
}

export async function createService(
  deps: AppDeps,
  projectName: string,
  request: CreateServiceRequest,
  actorEmail: string | undefined,
): Promise<ServiceDetail> {
  const target = { projectName, serviceName: request.name };
  requireProject(deps, projectName);
  assertNameFits(projectName, request.name);
  assertRoomForServices(deps, projectName);
  if (findService(deps.db, projectName, request.name) !== undefined) {
    throw conflict("service_exists", "A service with this name already exists.", {
      name: "This name is taken in this project",
    });
  }
  assertAddressFree(deps, target);
  await assertNameFreeInDocker(deps, target);

  const now = new Date(deps.now());
  const spec = appServiceSpec.parse({});
  deps.db.transaction((tx) => {
    insertService(tx, projectName, request.name, request.type, spec, now);
    assignDefaultDomain(deps, tx, target, now);
  });

  try {
    await mkdir(serviceDir(deps, projectName, request.name), { recursive: true, mode: 0o700 });
    await writeProxyConfig(deps, target, spec);
  } catch (error) {
    // On a full disk, for one. Left there, it would hold a name that nobody was told was given.
    await discardService(deps, target);
    throw error;
  }

  deps.actions.record({
    type: "service.create",
    title: `Create ${projectName}/${request.name}`,
    ...target,
    actorEmail,
  });
  return getServiceDetail(deps, target);
}

/** What comes into a project gets the variables and the network of all that is there. */
function assertMayBringTo(
  deps: AppDeps,
  from: ServiceTarget,
  { projectName }: { projectName: string },
): void {
  if (projectName !== from.projectName) {
    assertProgramMayChange(deps, { projectName, serviceName: null });
  }
}

/** Renames or moves a stopped service, inside the Action that serializes work on it. */
export async function performRename(
  deps: AppDeps,
  from: ServiceTarget,
  request: RenameServiceRequest,
  log: (line: string) => void,
): Promise<void> {
  const record = requireService(deps, from);
  const to = { projectName: request.projectName, serviceName: request.name };
  assertMayBringTo(deps, from, to);
  await assertHoldsNothing(serviceDir(deps, to.projectName, to.serviceName));

  await removeOwnedService(deps, from, log);
  await carryBuiltImage(deps, record, from, to, log);
  await dropHeldImage(deps, from);
  await removeRenamedVolumes(deps, record, from, log);

  const key = (target: ServiceTarget): ServiceKey => ({
    project: target.projectName,
    name: target.serviceName,
  });
  moveServiceRow(deps.db, key(from), key(to), new Date(deps.now()));

  log("Moving the service's data directory");
  const source = serviceDir(deps, from.projectName, from.serviceName);
  const destination = serviceDir(deps, to.projectName, to.serviceName);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await moveDirectory(source, destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") {
      throw error;
    }
  });

  if (await hasDiskOfItsOwn(destination)) {
    log(
      `Its volumes are on a disk of their own, which is now mounted on ${join(destination, "volumes")}. Write that path in the server's /etc/fstab in place of ${join(source, "volumes")}: the disk won't be found again when the server restarts otherwise.`,
    );
  }

  log("Rewriting the routes");
  await deps.proxy.removeService(from.projectName, from.serviceName);
  await writeProxyConfig(deps, to, record.spec);
}

/** A built image exists only here, under the service's name. Nothing should have to rebuild it. */
async function carryBuiltImage(
  deps: Pick<AppDeps, "docker">,
  record: ServiceRecord,
  from: ServiceTarget,
  to: ServiceTarget,
  log: (line: string) => void,
): Promise<void> {
  const { source } = record.spec;
  if (source === null || source.type === "image") {
    return;
  }
  const image = builtImageName(from.projectName, from.serviceName);
  if ((await deps.docker.inspectImage(image)) === null) {
    // Whatever still goes by the new name was built for a service that had it before, maybe in a project
    // destroyed and made again since: the first start must not find it.
    await deps.docker.removeImage(builtImageName(to.projectName, to.serviceName)).catch(() => undefined);
    return;
  }
  log("Moving the built image to its new name");
  await deps.docker.tagImage(image, builtImageName(to.projectName, to.serviceName));
  await deps.docker.removeImage(image);
}

/** An outgoing image a deployment set aside and could not release. Its name is about to mean nothing. */
const dropHeldImage = (deps: Pick<AppDeps, "docker">, target: ServiceTarget): Promise<void> =>
  deps.docker.removeImage(heldImageName(target.projectName, target.serviceName)).catch(() => undefined);

/**
 * A volume's data lives in the service's folder, which is about to move, so the Docker object
 * pointing at it has to go. The next deploy or start makes one under the new name. Docker refuses for
 * as long as the tasks that just went are still being cleaned up.
 */
async function removeRenamedVolumes(
  deps: Pick<AppDeps, "docker" | "rollout">,
  record: ServiceRecord,
  from: ServiceTarget,
  log: (line: string) => void,
): Promise<void> {
  const names = record.spec.mounts.flatMap((mount) =>
    mount.type === "volume" ? [volumeName(from.projectName, from.serviceName, mount.name)] : [],
  );
  const deadline = performance.now() + deps.rollout.stableMs;
  for (const name of names) {
    const volume = await deps.docker.inspectVolume(name);
    if (volume === null || !isOwnedVolume(volume, from)) {
      continue;
    }
    for (;;) {
      try {
        await deps.docker.removeVolume(name);
        break;
      } catch (error) {
        if (performance.now() >= deadline) {
          log(
            `Could not remove the old Docker volume ${name}, which holds no data: ${(error as Error).message}`,
          );
          break;
        }
        await sleep(deps.rollout.pollMs);
      }
    }
  }
}

/** Refuses a name when a folder that would become the service's holds what an earlier one left. */
export async function assertHoldsNothing(folder: string): Promise<void> {
  const entries = await readdir(folder).catch(() => []);
  if (entries.length > 0) {
    throw conflict(
      "name_holds_kept_data",
      "Volumes kept from an earlier service of this name are still on the server. Delete them under Monitor, Storage, or pick another name.",
      { name: "Holds volumes kept from an earlier service" },
    );
  }
}

/** A stack's containers, networks and volumes carry its name, and other services can refer to a database by it. */
function assertRenameable(deps: Pick<AppDeps, "db">, from: ServiceTarget, record: ServiceRecord): void {
  if (record.spec.compose !== null) {
    throw conflict(
      "service_renaming",
      "A Compose stack keeps its name: its volumes and networks are named after it.",
    );
  }
  if (record.spec.database !== null) {
    const dependents = listServiceRecords(deps.db, from.projectName).filter((candidate) =>
      Object.values(candidate.spec.references.databases).some(
        (reference) => reference.service === from.serviceName,
      ),
    );
    if (dependents.length > 0) {
      throw conflict(
        "service_renaming",
        `${dependents[0]?.name} connects to this database by name. Remove that first, or leave the name as it is.`,
      );
    }
  }
}

export async function validateRename(
  deps: AppDeps,
  from: ServiceTarget,
  request: RenameServiceRequest,
): Promise<void> {
  const record = requireService(deps, from);
  requireProject(deps, request.projectName);
  assertNameFits(request.projectName, request.name);
  assertNoCompanions(deps, from);
  assertRenameable(deps, from, record);
  assertRuntimeCertain(deps, from);

  const same = from.projectName === request.projectName && from.serviceName === request.name;
  if (same) {
    throw conflict("service_exists", "Pick a different name or project.", { name: "Nothing would change" });
  }
  if (from.projectName !== request.projectName) {
    assertMayBringTo(deps, from, request);
    assertRoomForServices(deps, request.projectName);
  }
  if (findService(deps.db, request.projectName, request.name) !== undefined) {
    throw conflict("service_exists", "A service with this name already exists.", {
      name: "This name is taken in that project",
    });
  }
  assertAddressFree(deps, { projectName: request.projectName, serviceName: request.name }, { moving: from });
  await assertHoldsNothing(serviceDir(deps, request.projectName, request.name));
  await assertNameFreeInDocker(deps, { projectName: request.projectName, serviceName: request.name });
  // What someone else runs under this name is no reason to keep it: leaving it is the way out.
  const swarm = await deps.docker.inspectService(qualifiedName(from.projectName, from.serviceName));
  if (
    swarm !== null &&
    isOwnedSwarmService(swarm, from) &&
    (swarm.spec.Mode?.Replicated?.Replicas ?? 0) > 0
  ) {
    throw conflict("service_running", "Stop the service before renaming it.");
  }
}
