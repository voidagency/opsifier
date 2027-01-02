import { mkdir, readdir, readFile, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { deployActionType, type RenameServiceRequest } from "@opsifier/contract";
import type { ActionContext, ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import type { RuntimeUncertainty } from "../../core/db/schema";
import {
  LIVE_STATES,
  type RegistryAuth,
  type ServiceInfo,
  type SwarmServiceSpec,
  type TaskInfo,
  waitForRollout,
  waitForShutdown,
} from "../../core/docker";
import { conflict } from "../../core/errors";
import { writeFileAtomic } from "../../core/proxy";
import { noteDeployment } from "../actions/repo";
import { deployBox } from "../box/deploy";
import {
  enqueueComposeDeploy,
  enqueueComposeRestart,
  enqueueComposeStart,
  enqueueComposeStop,
  removeComposeStack,
} from "../compose/lifecycle";
import { assertBinaryLogsUnread, removeUnreadBinaryLogs } from "../databases/binary-logs";
import { copyBeforeMajorChange } from "../databases/major-version";
import { databaseAvailability, isDatabaseRecord } from "../databases/service";
import { deleteRepositoryHook } from "../github/hooks";
import { answeredSince, outgoingMailbox } from "../mailbox/standing";
import { fetchImage, fitAgain, fitImage } from "../processors/fit";
import type { Processor } from "../processors/kinds";
import { assertCapacityAllows } from "../project-expiry/capacity";
import { assertProjectBoundaries } from "../projects/isolation";
import {
  ensureProjectNetwork,
  isOnSharedNetwork,
  prepareRoutedNetworks,
  releaseProxyFromProjectNetwork,
} from "../projects/network";
import { prepareRegistry } from "../registry/apply";
import { refusalOf, registryAuthFor, typedPrint } from "../registry/projects/right";
import { mountInReleases, recordSuccess, removeReleases } from "../releases/service";
import { retainServiceVolumes } from "../retained-volumes/service";
import { dropCheckedCopies } from "../service-tabs/checked-deploys/databases";
import { awaitItsDatabases } from "../service-tabs/checked-deploys/newcomers";
import { assertMayDeploy, assertMayStart } from "../service-tabs/checked-deploys/revertible";
import { moveCompanionsToProxyNetwork, removeAllCompanions } from "../service-tabs/companions/service";
import { deployDatabaseWithPort } from "../service-tabs/expose/service";
import { buildServiceImage } from "../service-tabs/source/build/pipeline";
import type { StoredSource } from "../service-tabs/source/stored";
import {
  type Carried,
  carryIntoNewVolumes,
  NOTHING_CARRIED,
  withMounts,
} from "../service-tabs/storage/carry";
import { lookMeanwhile, tellUnkept } from "../service-tabs/storage/look";
import { prepareMounts } from "../service-tabs/storage/service";
import { keepsItsOwnFiles } from "../service-tabs/storage/unkept";
import { isAlreadyHere } from "./already-here";
import { compileDesired, effectiveOf, recordApplied } from "./applied";
import { checkAnswering } from "./availability";
import { type CompiledService, qualifiedName } from "./compile";
import { imageNamesOf, neverTwoAtOnce, stoppingFirst } from "./compile/database-folder";
import { RESTART_POLICY } from "./compile/deploy";
import type { MountFile } from "./compile/mounts";
import { builtImageName, heldImageName } from "./compile/names";
import { besideImagePhp } from "./compile/studio";
import { type DeployRequest, deployRun, type ExactImage, joinDeployRun } from "./deploy-request";
import { assertDeploySpace, buildDiskNeed, imageDiskNeed } from "./disk-check";
import { describeEnding, endingOf, lastFallen } from "./endings";
import { assertImageAllowed } from "./foreign-images";
import { firstPortInUse, PortInUseError } from "./host-ports";
import { type ImageIdentity, pinnedReference, resolveImage } from "./image-identity";
import { containersOf, tellLastWords } from "./last-words";
import { inspectOwnedService, removeOwnedService } from "./ownership";
import {
  deleteServiceRow,
  findService,
  type ServiceRecord,
  saveDeployed,
  saveRuntimeUncertain,
  saveServiceSpec,
} from "./repo";
import {
  performRename,
  requireProject,
  requireService,
  type ServiceTarget,
  serviceDir,
  validateRename,
  writeProxyConfig,
} from "./service";
import type { AppServiceSpec } from "./spec";

export function withReplicas(spec: SwarmServiceSpec, replicas: number): SwarmServiceSpec {
  return { ...spec, Mode: { Replicated: { Replicas: replicas } } };
}

export function currentReplicas(spec: SwarmServiceSpec): number {
  return spec.Mode?.Replicated?.Replicas ?? 0;
}

export function withImage(spec: SwarmServiceSpec, image: string): SwarmServiceSpec {
  return {
    ...spec,
    TaskTemplate: {
      ...spec.TaskTemplate,
      ContainerSpec: { ...spec.TaskTemplate.ContainerSpec, Image: image },
    },
  };
}

/** The tasks that exist now. A rollout is finished when different tasks have replaced them. */
async function currentTaskIds(
  deps: AppDeps,
  name: string,
  exists: boolean,
  { live = true }: { live?: boolean } = {},
): Promise<Set<string>> {
  if (!exists) {
    return new Set();
  }
  const tasks = await deps.docker.listTasks({ service: name });
  const isLive = ({ state, desiredState }: TaskInfo) => desiredState === "running" && LIVE_STATES.has(state);
  return new Set(tasks.filter((task) => live || !isLive(task)).map((task) => task.id));
}

/** Read here and not when the work began: whatever was saved in the meantime has to stay saved. */
function setStopped(deps: AppDeps, target: ServiceTarget, stopped: boolean): AppServiceSpec {
  const spec = { ...requireService(deps, target).spec, stopped };
  saveServiceSpec(deps.db, target.projectName, target.serviceName, spec, new Date(deps.now()));
  return spec;
}

export interface DeployOptions extends DeployRequest {
  /** It takes something away from what runs already: a server that is nearly full is no reason to refuse it. */
  takesAway?: boolean;
}

/** What whoever runs a deployment as a part of its own work can add to it. */
export interface DeployStep extends DeployOptions {
  /** Runs this image of a registry instead of the saved one. What is saved stays as it is. */
  image?: string;
  /** The image has to be this one, `sha256:…`. Whatever else its name leads to by now is not run. */
  digest?: string;
  /** Runs last before the switch: the new version is there to be started, and nothing has changed yet. */
  beforeReplacing?: () => Promise<void>;
  /** A version that stays, however few are kept: the one to go back to. */
  keepRelease?: number;
}

/** The service as it is to be deployed: as it is saved, but for the image that was asked for. */
function withAskedImage(record: ServiceRecord, image: string | undefined): ServiceRecord {
  const { source } = record.spec;
  return image === undefined || source?.type !== "image"
    ? record
    : { ...record, spec: { ...record.spec, source: { ...source, image } } };
}

interface DeploymentPlan {
  compiled: CompiledService;
  swarmSpec: SwarmServiceSpec;
  source: StoredSource;
  /** What to record as applied if this plan succeeds. From the same moment as the rest of it. */
  effective: unknown;
}

function planDeployment(
  deps: AppDeps,
  target: ServiceTarget,
  record: ServiceRecord,
  forceUpdate: number,
  gitSha: string | null = null,
): DeploymentPlan {
  const { source } = record.spec;
  if (source === null) {
    throw new Error("This service has no source to deploy.");
  }
  const compiled = compileDesired(deps, target, record, forceUpdate, gitSha);
  if (compiled.swarmSpec === null) {
    throw new Error("This service has no source to deploy.");
  }
  return { compiled, swarmSpec: compiled.swarmSpec, source, effective: effectiveOf(deps, target, record) };
}

export async function writeMountFiles(files: DeploymentPlan["compiled"]["files"]): Promise<void> {
  for (const file of files) {
    await mkdir(dirname(file.path), { recursive: true, mode: 0o700 });
    await writeFileAtomic(file.path, file.content, file.mode ?? 0o600);
  }
}

export async function prepareNetwork(
  deps: AppDeps,
  target: ServiceTarget,
  ctx: ActionContext,
): Promise<void> {
  ctx.log(`Preparing the network of ${target.projectName}`);
  const project = requireProject(deps, target.projectName);
  const record = requireService(deps, target);
  if (project.closedNetwork) {
    ctx.log("This network is closed: nothing on it reaches the outside.");
    // One that came from another project may have some.
    if (record.spec.ports.length > 0 || (record.spec.database?.exposedPort ?? 0) > 0) {
      ctx.log("Its ports are not published on the server.");
    }
  }
  if (isDatabaseRecord(record)) {
    await ensureProjectNetwork(deps.docker, project);
  } else {
    await prepareRoutedNetworks(deps, target.projectName, ctx.log);
  }
}

/** What a deployment keeps of the image it replaces, in case it has to go back. */
export interface OutgoingImage {
  /** A name of its own for the image, which nothing else moves. */
  heldImage: string | null;
  /** What the spec's image tag meant before this deployment. A pull or a build moves a tag. */
  imageId: string | null;
}

/** What a deployment is about to replace, kept so that it can be put back. */
interface ReplacedRuntime extends OutgoingImage {
  version: number;
  spec: SwarmServiceSpec;
  taskIds: ReadonlySet<string>;
  stopped: boolean;
  /** What its file mounts held, since a failed update can't leave those changed either. */
  files: MountFile[];
  /** Its spec has these volumes already: it wrote what they start with. */
  carried: Carried;
}

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The error to report, with what became of the previous version. */
const withOutcome = (error: unknown, outcome: string): Error =>
  new Error(`${describeError(error)} ${outcome}`, { cause: error });

async function imageIdOf(deps: Pick<AppDeps, "docker">, spec: SwarmServiceSpec): Promise<string | null> {
  const image = await deps.docker.inspectImage(spec.TaskTemplate.ContainerSpec.Image).catch(() => null);
  return image?.id ?? null;
}

/**
 * Gives the outgoing image a name no pull or build can move. Docker's image store drops an image
 * the moment its last tag moves away, whatever containers still refer to it by ID, so without this
 * there would be nothing to go back to.
 */
async function holdOutgoingImage(
  deps: Pick<AppDeps, "docker">,
  target: ServiceTarget,
  spec: SwarmServiceSpec,
  ctx: ActionContext,
): Promise<string | null> {
  const image = spec.TaskTemplate.ContainerSpec.Image;
  const held = heldImageName(target.projectName, target.serviceName);
  if (image !== held && (await deps.docker.inspectImage(image)) === null) {
    return null;
  }
  try {
    if (image !== held) {
      await deps.docker.tagImage(image, held);
    }
    return held;
  } catch (error) {
    ctx.log(`Could not set the current image aside: ${describeError(error)}`);
    return null;
  }
}

/** Run before the pull or the build, which can move the tag to something else. */
export async function setOutgoingImageAside(
  deps: Pick<AppDeps, "docker">,
  target: ServiceTarget,
  spec: SwarmServiceSpec,
  ctx: ActionContext,
): Promise<OutgoingImage> {
  const imageId = await imageIdOf(deps, spec);
  return { imageId, heldImage: await holdOutgoingImage(deps, target, spec, ctx) };
}

/** Fails while nothing has been replaced yet, instead of with the old task already stopped. */
async function assertPortsAvailable(
  deps: AppDeps,
  target: ServiceTarget,
  swarmSpec: SwarmServiceSpec,
): Promise<void> {
  const clash = await firstPortInUse(
    deps,
    target,
    (swarmSpec.EndpointSpec?.Ports ?? []).flatMap((entry) =>
      entry.PublishedPort === undefined
        ? []
        : [{ protocol: entry.Protocol === "udp" ? "udp" : "tcp", port: entry.PublishedPort }],
    ),
  );
  if (clash !== null) {
    throw new PortInUseError(
      `Port ${clash.port}/${clash.protocol} is already in use on this server, so nothing was replaced.`,
    );
  }
}

/**
 * Who Docker may ask for the image of a Swarm service as, null being anybody. What runs, what is saved and what a
 * failed deployment puts back can come from different registries, and each only hears of its own.
 */
export const identityFor = (
  deps: Pick<AppDeps, "db" | "secrets">,
  target: ServiceTarget,
  { TaskTemplate }: SwarmServiceSpec,
): RegistryAuth | null =>
  registryAuthFor(
    deps,
    target,
    findService(deps.db, target.projectName, target.serviceName)?.spec.source ?? null,
    TaskTemplate.ContainerSpec.Image,
  ) ?? null;

/**
 * Puts the previous version back after a failed update, and answers when it is running again. A
 * tag that a pull or a build has moved no longer means what ran before, so the held name is used
 * instead. Tasks the rollout never got round to replacing count as being back: they are still up,
 * and go only once Swarm has started their replacements.
 */
async function restorePrevious(
  deps: AppDeps,
  target: ServiceTarget,
  ctx: ActionContext,
  replaced: ReplacedRuntime,
): Promise<"restored" | "untouched"> {
  const name = qualifiedName(target.projectName, target.serviceName);
  const current = await deps.docker.inspectService(name);
  if (current?.version === replaced.version) {
    await replaced.carried.undo();
    return "untouched";
  }

  ctx.log("Putting the previous version back");
  const { mounts, from } = replaced.carried;
  if (mounts.length > 0) {
    // It may still be there, when the version that failed never got to replace it.
    await replaced.carried.letGo();
    ctx.log(
      `It keeps its new volume, as the failed version left it. The container ${from} has the files as they were before, until the server is next cleaned up, or some deployments from now.`,
    );
  }
  const imageMoved =
    replaced.heldImage !== null && (await imageIdOf(deps, replaced.spec)) !== replaced.imageId;
  // Right before the update: a restart of a failing task must not be mistaken for the restored ones.
  const tasks = await deps.docker.listTasks({ service: name });
  const survivors = tasks.filter(
    (task) => replaced.taskIds.has(task.id) && task.state === "running" && task.desiredState === "running",
  );
  const desired = currentReplicas(replaced.spec);
  // The version that failed may still be up, and hold the same files.
  const before = neverTwoAtOnce(replaced.spec, imageNamesOf(requireService(deps, target).spec));
  const spec = imageMoved && replaced.heldImage !== null ? withImage(before, replaced.heldImage) : before;
  await deps.docker.updateService(name, spec, { registryAuth: identityFor(deps, target, spec) });
  await keepCarried(deps, target, ctx, replaced.carried);
  await waitForRollout({
    docker: deps.docker,
    timing: deps.rollout,
    service: name,
    desired,
    previousTaskIds: new Set(tasks.filter((task) => !survivors.includes(task)).map((task) => task.id)),
    log: ctx.log,
  });
  if (replaced.stopped) {
    await writeProxyConfig(deps, target, setStopped(deps, target, true));
  }
  return "restored";
}

/** Docker has a version with these volumes: they stay, and the versions kept from before have them too. */
async function keepCarried(
  deps: AppDeps,
  target: ServiceTarget,
  ctx: ActionContext,
  carried: Carried,
): Promise<void> {
  await carried.taken();
  const given = mountInReleases(deps, requireService(deps, target), carried);
  if (given > 0) {
    ctx.log(
      `The ${given === 1 ? "version" : `${given} versions`} kept from before ${given === 1 ? "has" : "have"} this volume too, to go back to without losing them`,
    );
  }
}

/** The error of a version that didn't stay up, with why it ended when Docker's words don't say it. */
async function withReason(
  deps: AppDeps,
  { projectName, serviceName }: ServiceTarget,
  { log }: Pick<ActionContext, "log">,
  error: unknown,
  before: ReadonlySet<string> | undefined,
): Promise<unknown> {
  const tasks = await deps.docker
    .listTasks({ service: qualifiedName(projectName, serviceName) })
    .catch((): TaskInfo[] => []);
  const last = lastFallen(tasks.filter(({ id }) => before?.has(id) !== true));
  const ending = last === undefined ? null : describeEnding(await endingOf(deps, last));
  if (ending === null) {
    return error;
  }
  log(`${ending.why} ${ending.remedy}`);
  return withOutcome(error, ending.why);
}

/** Leaves a failed deployment in a state that can be stated, and returns the error to report. */
async function settleFailedDeployment(
  deps: AppDeps,
  target: ServiceTarget,
  ctx: ActionContext,
  failure: {
    error: unknown;
    replaced: ReplacedRuntime | null;
    uncertainBefore: RuntimeUncertainty | null;
  },
): Promise<unknown> {
  const { replaced, uncertainBefore } = failure;
  const { projectName, serviceName } = target;
  const isCancelled = ctx.signal.aborted;
  const error = isCancelled
    ? failure.error
    : await withReason(deps, target, ctx, failure.error, replaced?.taskIds);
  if (replaced === null) {
    saveRuntimeUncertain(deps.db, projectName, serviceName, uncertainBefore);
    // Nothing ran before it to put back: it stays, and Docker goes on trying. An exit code alone says little.
    if (!isCancelled) {
      await tellLastWords(deps, target, ctx, await containersOf(deps, target, () => true), "it");
    }
    return error;
  }
  const failed = await containersOf(deps, target, ({ id }) => !replaced.taskIds.has(id));
  try {
    await writeMountFiles(replaced.files);
    const outcome = await restorePrevious(deps, target, ctx, replaced);
    saveRuntimeUncertain(deps.db, projectName, serviceName, uncertainBefore);
    if (outcome === "untouched") {
      return error;
    }
    ctx.log("The previous version is running again");
    return withOutcome(error, "The previous version is running again.");
  } catch (restoreError) {
    // Docker may not have said a word about the update. A version that still runs is not left held still for that.
    await replaced.carried.letGo();
    saveRuntimeUncertain(deps.db, projectName, serviceName, { reason: "restore_failed", actionId: ctx.id });
    ctx.log(`Could not put the previous version back: ${describeError(restoreError)}`);
    return withOutcome(
      error,
      "The previous version could not be put back, so what is running is uncertain until a deployment succeeds.",
    );
  } finally {
    // Docker keeps the containers of tasks that ended a little longer, so the site doesn't wait for this.
    if (!isCancelled) {
      await tellLastWords(deps, target, ctx, failed);
    }
  }
}

/** What a replacement needs from whoever worked out what to run. */
export interface Replacement {
  swarmSpec: SwarmServiceSpec;
  compiled: Pick<CompiledService, "files" | "volumes">;
  existing: ServiceInfo | null;
  outgoing: OutgoingImage | null;
  /** The processor it is made for, when that isn't this server's own. */
  madeFor: Processor | null;
  /** Runs last before the switch, for what has to hold what the old version wrote right up to it. */
  beforeReplacing?: () => Promise<void>;
}

/** What a file mount holds now. A file that does not exist yet has nothing to be put back. */
async function readMountFiles(files: readonly MountFile[]): Promise<MountFile[]> {
  const read = await Promise.all(
    files.map(async (file) => ({
      file,
      content: await readFile(file.path, "utf8").catch(() => null),
    })),
  );
  return read.flatMap(({ file, content }) => (content === null ? [] : [{ ...file, content }]));
}

/**
 * Puts `swarmSpec` in place of what runs, whichever way it was arrived at, and answers whether the
 * result answers on its port. It watches the new tasks through a stability window, and if they don't
 * make it the previous version goes back with its files, and the error says so.
 */
export async function replaceRunningTasks(
  deps: AppDeps,
  target: ServiceTarget,
  ctx: ActionContext,
  { swarmSpec, compiled, existing, outgoing, madeFor, beforeReplacing }: Replacement,
): Promise<boolean | null> {
  const { projectName, serviceName } = target;
  const name = qualifiedName(projectName, serviceName);

  ctx.phase("rollout");
  await assertPortsAvailable(deps, target, swarmSpec);
  const replacedFiles = await readMountFiles(compiled.files);
  await prepareRegistry(deps, target);
  await prepareMounts(deps, target, { ...compiled, swarmSpec }, ctx.log);
  let carried = NOTHING_CARRIED;
  let previous: Set<string>;
  try {
    await beforeReplacing?.();
    ctx.phase("rollout");
    if (existing !== null) {
      const { volumes = [] } = compiled;
      carried = await carryIntoNewVolumes(deps, target, ctx, { existing, swarmSpec, volumes });
      ctx.signal.throwIfAborted();
    }
    previous = await currentTaskIds(deps, name, existing !== null);
  } catch (error) {
    await carried.undo();
    // What runs reads these files again each time it starts, and it is staying.
    await writeMountFiles(replacedFiles);
    throw error;
  }
  const replaced: ReplacedRuntime | null =
    existing === null
      ? null
      : {
          version: existing.version,
          spec: withMounts(existing.spec, carried.mounts),
          heldImage: outgoing?.heldImage ?? null,
          imageId: outgoing?.imageId ?? null,
          taskIds: previous,
          stopped: requireService(deps, target).spec.stopped,
          files: replacedFiles,
          carried,
        };

  // Written first: should the panel die from here on, the flag outlives it and says so.
  const uncertainBefore = requireService(deps, target).runtimeUncertain;
  saveRuntimeUncertain(deps.db, projectName, serviceName, {
    reason: uncertainBefore?.reason ?? "interrupted",
    actionId: ctx.id,
  });

  // One that is still there while the next one starts would go on writing where nobody looks any more.
  const switched =
    carried.mounts.length === 0 || swarmSpec.UpdateConfig?.Order === "stop-first"
      ? swarmSpec
      : stoppingFirst(swarmSpec);
  try {
    const registryAuth = identityFor(deps, target, swarmSpec);
    if (existing === null) {
      ctx.log(`Creating the Swarm service ${name}`);
      await deps.docker.createService(swarmSpec, { registryAuth });
    } else {
      ctx.log(`Updating the Swarm service ${name}`);
      await deps.docker.updateService(name, switched, { registryAuth });
      await keepCarried(deps, target, ctx, carried);
    }

    await writeProxyConfig(deps, target, setStopped(deps, target, false));

    const desired = currentReplicas(swarmSpec);
    ctx.phase("verify");
    ctx.log(`Waiting for ${desired} new task${desired === 1 ? "" : "s"} to settle`);
    await waitForRollout({
      docker: deps.docker,
      timing: deps.rollout,
      service: name,
      desired,
      previousTaskIds: previous,
      signal: ctx.signal,
      log: ctx.log,
    });
    if (switched !== swarmSpec) {
      // It was only for this switch. Docker replaces nothing for it.
      await deps.docker.updateService(name, swarmSpec, { registryAuth }).catch(() => undefined);
    }
    return await checkAnswering(deps, target, ctx, { emulated: madeFor !== null });
  } catch (error) {
    throw await settleFailedDeployment(deps, target, ctx, { error, replaced, uncertainBefore });
  }
}

/** The name a held image goes by is only for the length of a deployment. */
export async function releaseOutgoingImage(
  deps: Pick<AppDeps, "docker">,
  outgoing: OutgoingImage | null,
): Promise<void> {
  if (outgoing?.heldImage !== null && outgoing?.heldImage !== undefined) {
    // Refused while a stopped container still uses it. The next deployment replaces the name anyway.
    await deps.docker.removeImage(outgoing.heldImage).catch(() => undefined);
  }
}

/** What a deployment of a repository was asked to build: a push's commit, or the saved branch or tag. */
function requestedRefOf(source: StoredSource, commit: string | undefined): string | null {
  return source.type === "git" || source.type === "github" ? (commit ?? source.ref) : null;
}

/**
 * Pulls an image as the service: with its own credentials, or as this panel lets its project into one of its
 * registries. A registry only says no, and the panel says why when it is the one that keeps the project out.
 */
async function pullAs(
  deps: AppDeps,
  target: ServiceTarget,
  source: Extract<StoredSource, { type: "image" }>,
  asked: string,
  ctx: Pick<ActionContext, "log" | "signal">,
): Promise<void> {
  ctx.log(`Pulling image ${asked}`);
  const as = registryAuthFor(deps, target, source, asked);
  try {
    await fetchImage(deps, asked, as, ctx);
  } catch (error) {
    ctx.signal.throwIfAborted();
    const isTyped = as !== undefined && as.username === source.username;
    const refusal = isTyped ? null : refusalOf(deps, target.projectName, asked);
    if (refusal === null) {
      throw error;
    }
    ctx.log(error instanceof Error ? error.message : String(error));
    throw refusal;
  }
}

/**
 * Has an image on this server, pulled with the service's credentials: the one its saved name means now, or
 * exactly one that is known already. That one keeps the name it was deployed under, and is run by what it is.
 * A registry is not asked for what is here and can't be anything else, so that one that is down keeps nobody
 * from deploying again.
 */
export async function pullExactly(
  deps: AppDeps,
  target: ServiceTarget,
  source: Extract<StoredSource, { type: "image" }>,
  exactly: ExactImage | undefined,
  ctx: Pick<ActionContext, "log" | "signal">,
): Promise<{
  identity: ImageIdentity;
  pinned: string;
  madeFor: Processor | null;
  /** Stands for the typed name and password the registry just gave it to. */
  acceptedAs: string | null;
}> {
  const asked = exactly?.digest ?? source.image;
  const isHere = await isAlreadyHere(deps, target, source, asked);
  if (isHere) {
    ctx.log(`${asked} is on this server already: its registry is not asked for it`);
  } else {
    await pullAs(deps, target, source, asked, ctx);
  }
  const found = await resolveImage(deps, asked, { fromRegistry: true });
  return {
    identity: exactly === undefined ? found : { ...found, ref: exactly.image },
    pinned: pinnedReference(found),
    madeFor: await fitImage(deps, found.id, ctx),
    acceptedAs: isHere ? null : typedPrint(deps, source, asked),
  };
}

/** Between the moment an image is chosen and its turn, somebody can give its name to another. */
function assertIsAsked({ ref, digest }: ImageIdentity, asked: string | undefined): void {
  const found = digest?.split("@")[1] ?? null;
  if (asked !== undefined && found !== asked) {
    throw conflict(
      "image_changed",
      `${ref} is ${found ?? "an image its registry does not name"}, and not ${asked}, which was asked for: that name was given to another image. Nothing was replaced.`,
    );
  }
}

/** Pull or build, roll out, and only then report success: after the new tasks have proved they stay up. */
export async function runDeploy(
  deps: AppDeps,
  target: ServiceTarget,
  ctx: ActionContext,
  options: DeployStep = {},
): Promise<void> {
  await awaitItsDatabases(deps, ctx, target);
  const record = withAskedImage(requireService(deps, target), options.image);
  const existing = await inspectOwnedService(deps, target);
  const forceUpdate = existing === null ? 0 : (existing.spec.TaskTemplate.ForceUpdate ?? 0) + 1;
  let plan = planDeployment(deps, target, record, forceUpdate);
  const requestedRef = requestedRefOf(plan.source, options.commit);
  noteDeployment(deps.db, ctx.id, {
    requestedRef,
    image: plan.source.type === "image" ? plan.source.image : null,
  });
  if (plan.source.type === "image") {
    // Saved before the rule, or by a way that skips the Source tab: a template, a database.
    assertImageAllowed(plan.source.image, target.projectName);
  }

  await assertProjectBoundaries(deps, target, record);
  if (existing !== null && isDatabaseRecord(record)) {
    await assertBinaryLogsUnread(deps, target, record);
  }
  const leavingSharedNetwork =
    existing !== null && isDatabaseRecord(record) && (await isOnSharedNetwork(deps.docker, existing));
  if (leavingSharedNetwork) {
    ctx.log(
      "This database is leaving the network databases used to share: only its own project can reach it from now on. Its address and connection strings stay the same.",
    );
  }

  if (record.spec.mailbox === null) {
    await assertDeploySpace(
      deps,
      plan.source.type === "image"
        ? await imageDiskNeed(deps, plan.source.image, record.deployed?.image ?? null)
        : await buildDiskNeed(deps, target),
      ctx,
    );
  }

  await prepareNetwork(deps, target, ctx);

  const outgoing = existing === null ? null : await setOutgoingImageAside(deps, target, existing.spec, ctx);
  const unkept =
    existing !== null && keepsItsOwnFiles(record)
      ? lookMeanwhile(deps, target, { signal: ctx.signal, next: plan.swarmSpec })
      : null;

  let builtCommit: string | null = null;
  let acceptedAs: string | null = null;
  let identity: ImageIdentity;
  let pinned: string;
  let madeFor: Processor | null;
  if (plan.source.type === "image") {
    ctx.phase("pull");
    const pulled = await pullExactly(deps, target, plan.source, options.exactly, ctx);
    ({ identity, pinned, madeFor, acceptedAs } = pulled);
    assertIsAsked(identity, options.digest);
  } else {
    ctx.phase("build");
    const built = await buildServiceImage(deps, target, record, ctx, {
      force: options.force === true,
      commit: options.commit,
    });
    plan = planDeployment(deps, target, record, forceUpdate, built.gitSha);
    builtCommit = built.gitSha;
    madeFor = built.madeFor;
    identity = await resolveImage(deps, built.image, { fromRegistry: false });
    pinned = pinnedReference(identity);
  }

  // From here on the deployment deals in this answer, whatever a tag comes to mean in the meantime.
  const swarmSpec = await besideImagePhp(deps, withImage(plan.swarmSpec, pinned));
  ctx.log(`${identity.ref} is ${identity.digest ?? identity.id}`);
  if (identity.revision !== null) {
    ctx.log(`OCI revision ${identity.revision}`);
  }
  noteDeployment(deps.db, ctx.id, {
    image: identity.ref,
    imageId: identity.id,
    digest: identity.digest,
    builtCommit,
    ociRevision: identity.revision,
  });

  if (keepsItsOwnFiles(record)) {
    await tellUnkept(deps, ctx, (await unkept?.()) ?? null, swarmSpec);
  }

  const replaced = existing;
  const copyDatabase =
    replaced === null || !isDatabaseRecord(record)
      ? undefined
      : () =>
          copyBeforeMajorChange(
            deps,
            target,
            record,
            // Both by name, since a pinned digest says nothing about which major version it is.
            record.deployed?.image ?? replaced.spec.TaskTemplate.ContainerSpec.Image,
            plan.swarmSpec.TaskTemplate.ContainerSpec.Image,
            ctx,
          );
  const mail = await outgoingMailbox(deps, target, record);
  const answering = await replaceRunningTasks(deps, target, ctx, {
    swarmSpec,
    compiled: plan.compiled,
    existing,
    outgoing,
    madeFor,
    beforeReplacing: options.beforeReplacing ?? copyDatabase,
  });

  await recordSuccess(deps, target, ctx, {
    identity,
    swarm: swarmSpec,
    compiled: plan.compiled,
    effective: plan.effective,
    requestedRef,
    builtCommit,
    madeFor,
    acceptedAs,
    rollbackOf: null,
    answering,
    desired: currentReplicas(swarmSpec),
    answeredMail:
      mail === null ? undefined : await answeredSince(deps, target, mail, record.spec.mailbox?.hosts ?? []),
    keepRelease: options.keepRelease,
  });
  await releaseOutgoingImage(deps, outgoing);
  if (isDatabaseRecord(record)) {
    await removeUnreadBinaryLogs(deps, target, record, ctx);
  }
  if (leavingSharedNetwork) {
    await moveCompanionsToProxyNetwork(deps, target, ctx);
  }
  await releaseProxyFromProjectNetwork(deps.docker, target.projectName, ctx.log);
  ctx.log(`Deployed ${identity.digest ?? identity.ref}`);
}

/**
 * Says whether the engine that just started really lets the panel in, and fails nothing if it doesn't. It
 * is of use to others too: until somebody has signed in with an account, MySQL keeps out the clients that
 * can't offer it a safe connection, and it forgets who did each time it stops.
 */
export async function logDatabaseAvailability(
  deps: AppDeps,
  target: ServiceTarget,
  ctx: Pick<ActionContext, "log" | "signal">,
  done: "Deployed" | "Started" | "Restarted",
): Promise<void> {
  try {
    const { signIn, detail } = await databaseAvailability(deps, target, ctx.signal);
    if (signIn === "accepted") {
      ctx.log("The database accepts the panel's credentials.");
    } else {
      ctx.log(`${done}, but the panel could not sign in: ${detail ?? "no answer from the database."}`);
    }
  } catch (error) {
    ctx.log(`${done}, but the panel could not check that it can sign in: ${(error as Error).message}`);
  }
}

export async function runStop(deps: AppDeps, target: ServiceTarget, ctx: ActionContext): Promise<void> {
  const name = qualifiedName(target.projectName, target.serviceName);
  const swarm = await requireSwarmService(deps, target);

  ctx.log(`Scaling ${name} to zero`);
  await deps.docker.updateService(name, withReplicas(swarm.spec, 0));
  await writeProxyConfig(deps, target, setStopped(deps, target, true));
  await waitForShutdown({
    docker: deps.docker,
    timing: deps.rollout,
    service: name,
    signal: ctx.signal,
    log: ctx.log,
  });
  ctx.log("Stopped");
}

/**
 * A service, or a server of its own that a restore starts, must not be handed an image by name: Swarm
 * pulls it on its own, and when that pull fails it runs whatever the server holds under the name, which
 * another project may have pulled with its own credentials. So the panel pulls it first, with this
 * service's, stops if that fails, and gives Swarm exactly what it got, as a deployment does.
 */
export async function pullPinned(
  deps: AppDeps,
  target: ServiceTarget,
  ctx: ActionContext,
  source: Extract<StoredSource, { type: "image" }>,
  swarmSpec: SwarmServiceSpec,
  exactly?: ExactImage,
): Promise<SwarmServiceSpec> {
  assertImageAllowed(source.image, target.projectName);
  const { identity, pinned } = await pullExactly(deps, target, source, exactly, ctx);
  ctx.log(`${identity.ref} is ${identity.digest ?? identity.id}`);
  return withImage(swarmSpec, pinned);
}

/**
 * Starting or restarting what is deployed pulls nothing again, so only the name it runs under is held to
 * the rule. The service's own built and held names pass, which a project called `releases` from before
 * the name was reserved shares with the server's.
 */
function assertRunningImageAllowed(target: ServiceTarget, spec: SwarmServiceSpec): void {
  const image = spec.TaskTemplate.ContainerSpec.Image;
  const own = [
    builtImageName(target.projectName, target.serviceName),
    heldImageName(target.projectName, target.serviceName),
  ];
  if (!own.includes(image)) {
    assertImageAllowed(image, target.projectName);
  }
}

/**
 * Waits for a service to run what it ran before. When it doesn't stay up there is no version to put back, and
 * Docker goes on trying: the log keeps what it printed last, and the error says why it ended.
 */
async function waitForItAgain(
  deps: AppDeps,
  target: ServiceTarget,
  ctx: ActionContext,
  desired: number,
  previousTaskIds: ReadonlySet<string>,
): Promise<void> {
  try {
    await waitForRollout({
      docker: deps.docker,
      timing: deps.rollout,
      service: qualifiedName(target.projectName, target.serviceName),
      desired,
      previousTaskIds,
      signal: ctx.signal,
      log: ctx.log,
    });
  } catch (error) {
    if (ctx.signal.aborted) {
      throw error;
    }
    const told = await withReason(deps, target, ctx, error, previousTaskIds);
    const itsOwn = await containersOf(deps, target, ({ id }) => !previousTaskIds.has(id));
    await tellLastWords(deps, target, ctx, itsOwn, "it");
    throw told;
  }
}

export async function runStart(deps: AppDeps, target: ServiceTarget, ctx: ActionContext): Promise<void> {
  const record = requireService(deps, target);
  const name = qualifiedName(target.projectName, target.serviceName);
  const existing = await inspectOwnedService(deps, target);
  // A start that was cut short may have its tasks there already, and Docker makes no others for this one.
  const previous = await currentTaskIds(deps, name, existing !== null, { live: false });

  let desired: number;
  let plan: DeploymentPlan | null = null;
  if (existing === null) {
    await assertProjectBoundaries(deps, target, record);
    // A rename removes the stopped Swarm service, so the first start creates it again. Starting never
    // builds anything: a rename carries a built image over, and without one there is nothing to start.
    const source = record.spec.source;
    if (source !== null && source.type !== "image") {
      const image = builtImageName(target.projectName, target.serviceName);
      if ((await deps.docker.inspectImage(image)) === null) {
        throw conflict(
          "image_missing",
          "This service's image is not on this server. Deploy it to build one.",
        );
      }
      await fitImage(deps, image, ctx);
    }
    plan = planDeployment(deps, target, record, 0);
    if (source?.type === "image") {
      plan = { ...plan, swarmSpec: await pullPinned(deps, target, ctx, source, plan.swarmSpec) };
    }
    plan = { ...plan, swarmSpec: await besideImagePhp(deps, plan.swarmSpec) };
    await prepareNetwork(deps, target, ctx);
    await prepareRegistry(deps, target);
    await prepareMounts(deps, target, plan.compiled, ctx.log);
    ctx.log(`Creating the Swarm service ${name}`);
    await deps.docker.createService(plan.swarmSpec, {
      registryAuth: identityFor(deps, target, plan.swarmSpec),
    });
    desired = currentReplicas(plan.swarmSpec);
  } else {
    assertRunningImageAllowed(target, existing.spec);
    await fitAgain(deps, record.deployed, ctx);
    desired = record.spec.deploy.replicas;
    ctx.log(`Scaling ${name} to ${desired}`);
    await deps.docker.updateService(name, withReplicas(existing.spec, desired), {
      registryAuth: identityFor(deps, target, existing.spec),
    });
  }

  await writeProxyConfig(deps, target, setStopped(deps, target, false));
  await waitForItAgain(deps, target, ctx, desired, previous);
  if (plan !== null) {
    recordApplied(deps, target, plan.effective);
  }
  ctx.log("Started");
  if (isDatabaseRecord(record)) {
    await logDatabaseAvailability(deps, target, ctx, "Started");
    // Settings saved and applied while it was stopped take effect here.
    await removeUnreadBinaryLogs(deps, target, record, ctx);
  }
}

/** Replaces its tasks and leaves the rest of what Docker was told as it is, but for what `changes` says. */
async function runRestart(
  deps: AppDeps,
  target: ServiceTarget,
  ctx: ActionContext,
  changes: Partial<SwarmServiceSpec["TaskTemplate"]> = {},
): Promise<void> {
  const record = requireService(deps, target);
  const name = qualifiedName(target.projectName, target.serviceName);
  const swarm = await requireSwarmService(deps, target);
  assertRunningImageAllowed(target, swarm.spec);
  const previous = await currentTaskIds(deps, name, true);
  await fitAgain(deps, record.deployed, ctx);

  ctx.log(`Replacing the tasks of ${name}`);
  const { TaskTemplate } = swarm.spec;
  const again: SwarmServiceSpec = {
    ...swarm.spec,
    TaskTemplate: { ...TaskTemplate, ...changes, ForceUpdate: (TaskTemplate.ForceUpdate ?? 0) + 1 },
  };
  // It runs what it ran, until the next deployment. Settings that ask it to stop first can't wait for one: who
  // turned zero downtime off did it for the task that runs.
  const spec = record.spec.deploy.zeroDowntime
    ? neverTwoAtOnce(again, imageNamesOf(record.spec))
    : stoppingFirst(again);
  const mail = await outgoingMailbox(deps, target, record);
  await deps.docker.updateService(name, spec, { registryAuth: identityFor(deps, target, spec) });
  await waitForItAgain(deps, target, ctx, currentReplicas(swarm.spec), previous);
  if (mail !== null && record.deployed !== null) {
    // What is saved since waits for the next deployment: it answers to the names it had.
    const answeredMail = await answeredSince(deps, target, mail, [...mail.names.keys()]);
    saveDeployed(deps.db, target.projectName, target.serviceName, { ...record.deployed, answeredMail });
  }
  ctx.log("Restarted");
  if (isDatabaseRecord(record)) {
    await logDatabaseAvailability(deps, target, ctx, "Restarted");
  }
}

/**
 * Everything in the service's folder except its volumes, which are not a service's to take with it. The
 * volumes of a registry can be a disk of their own. One mounted since the panel started looks like an empty
 * folder from here, and removing that folder would unmount the disk: it is left where it is.
 */
async function removeServiceFiles(
  deps: Pick<AppDeps, "config">,
  target: ServiceTarget,
  record: ServiceRecord | undefined,
): Promise<void> {
  const directory = serviceDir(deps, target.projectName, target.serviceName);
  const entries = await readdir(directory).catch(() => []);
  await Promise.all(
    entries
      .filter((entry) => entry !== "volumes")
      .map((entry) => rm(join(directory, entry), { recursive: true, force: true })),
  );
  // Only an empty folder can go, so one holding a kept volume stays.
  if (record?.spec.registry == null) {
    await rmdir(join(directory, "volumes")).catch(() => undefined);
  }
  await rmdir(directory).catch(() => undefined);
}

/**
 * How often to look whether a removed service's containers have gone, and how many times: two minutes,
 * far past the ten seconds a task gets to stop unless its service says otherwise.
 */
const CONTAINERS_GONE_POLL_MS = 1000;
const CONTAINERS_GONE_ATTEMPTS = 120;

/** The names Docker would not remove. */
async function removeImageNames(deps: Pick<AppDeps, "docker">, names: readonly string[]): Promise<string[]> {
  const left: string[] = [];
  for (const name of names) {
    await deps.docker.removeImage(name).catch(() => left.push(name));
  }
  return left;
}

/**
 * The names the panel built and set aside for a service. Left behind, they would be found by the next
 * service of that name, in a project of that name made again by anyone. Docker keeps the last name of
 * an image while a container of it is there, and Swarm stops and removes a removed service's containers
 * in its own time: a name that stays is removed again once they have gone, and the log says if it still
 * stays.
 */
async function removeBuiltImages(
  deps: Pick<AppDeps, "docker">,
  target: ServiceTarget,
  log: (line: string) => void,
): Promise<void> {
  let left = await removeImageNames(deps, [
    builtImageName(target.projectName, target.serviceName),
    heldImageName(target.projectName, target.serviceName),
  ]);
  if (left.length === 0) {
    return;
  }
  log(`Waiting for the service's containers to go, to remove ${left.join(" and ")}`);
  const service = qualifiedName(target.projectName, target.serviceName);
  for (let attempt = 0; attempt < CONTAINERS_GONE_ATTEMPTS; attempt += 1) {
    // Without sizes: Docker would otherwise work out every container's, each second.
    const containers = await deps.docker.listContainers({ size: false }).catch(() => null);
    if (
      containers !== null &&
      !containers.some((container) => container.labels["com.docker.swarm.service.name"] === service)
    ) {
      break;
    }
    await sleep(CONTAINERS_GONE_POLL_MS);
  }
  left = await removeImageNames(deps, left);
  if (left.length > 0) {
    log(
      `Could not remove ${left.join(" and ")}, which a service of this name made again would find. Remove ${left.length === 1 ? "it" : "them"} with docker image rm.`,
    );
  }
}

export interface RemovalOptions {
  /**
   * The service goes on, on another server: what GitHub tells it of a push stays in place, and this
   * takes its routes away by itself, since this server may have to pass its visitors on.
   */
  leaving?: { removeRoutes: () => Promise<void> };
}

/**
 * Removes a service from Docker, the proxy and the database, with the files that only made sense for
 * it. Named volumes and backups stay: deleting those is always a separate decision.
 */
export async function removeServiceEverywhere(
  deps: AppDeps,
  target: ServiceTarget,
  log: (line: string) => void,
  { leaving }: RemovalOptions = {},
): Promise<void> {
  const record = findService(deps.db, target.projectName, target.serviceName);
  const source = record?.spec.source;
  if (leaving === undefined && source?.type === "github" && source.webhookId !== null) {
    await deleteRepositoryHook(deps, source.repository, source.webhookId);
  }
  if (record?.spec.compose != null) {
    await removeComposeStack(deps, target, record, log);
  } else {
    await removeOwnedService(deps, target, log);
  }
  log("Removing the routes");
  await (leaving?.removeRoutes() ?? deps.proxy.removeService(target.projectName, target.serviceName));
  if (record !== undefined && isDatabaseRecord(record)) {
    await removeAllCompanions(deps, target, record, log);
  }
  log("Removing the service's files");
  await removeServiceFiles(deps, target, record);
  await removeBuiltImages(deps, target, log);
  await removeReleases(deps, record, log);
  await dropCheckedCopies(deps, target, log);
  await retainServiceVolumes(deps, target, record, log);
  log("Backups stay at their destination");
  deleteServiceRow(deps.db, target.projectName, target.serviceName);
}

async function requireSwarmService(deps: AppDeps, target: ServiceTarget): Promise<ServiceInfo> {
  const swarm = await inspectOwnedService(deps, target);
  if (swarm === null) {
    throw new Error("This service has not been deployed yet.");
  }
  return swarm;
}

function assertDeployed(swarm: ServiceInfo | null): asserts swarm is ServiceInfo {
  if (swarm === null) {
    throw conflict("service_not_deployed", "Deploy this service first.");
  }
}

/** A stopped service may be set to zero replicas, but there would be nothing to bring back up. */
export function assertHasReplicas(spec: AppServiceSpec): void {
  if (spec.deploy.replicas < 1) {
    throw conflict("service_has_no_replicas", "Set at least one replica before starting this service.");
  }
}

function enqueue(
  deps: AppDeps,
  target: ServiceTarget,
  verb: { type: string; title: string },
  actorEmail: string | undefined,
  run: (ctx: ActionContext) => Promise<void>,
): ActionRow {
  return deps.actions.enqueue({
    type: verb.type,
    title: `${verb.title} ${target.projectName}/${target.serviceName}`,
    projectName: target.projectName,
    serviceName: target.serviceName,
    actorEmail,
    run,
  });
}

export function enqueueDeploy(
  deps: AppDeps,
  target: ServiceTarget,
  actorEmail: string | undefined,
  options: DeployOptions = {},
): ActionRow {
  const record = requireService(deps, target);
  if (options.takesAway !== true) {
    assertCapacityAllows(deps, target.projectName);
  }
  assertMayDeploy(deps, record);
  const { spec } = record;
  if (spec.compose !== null) {
    return enqueueComposeDeploy(deps, target, actorEmail, options);
  }
  if (spec.source === null) {
    throw conflict("service_has_no_source", "Save a source before deploying.");
  }
  assertHasReplicas(spec);
  const deploy = isDatabaseRecord(record)
    ? deployDatabaseWithPort
    : record.spec.box !== null
      ? deployBox
      : runDeploy;
  const work = async (request: DeployRequest, ctx: ActionContext) => {
    await deploy(deps, target, ctx, request);
    if (isDatabaseRecord(record)) {
      await logDatabaseAvailability(deps, target, ctx, "Deployed");
    }
  };
  return deps.actions.enqueue({
    type: deployActionType,
    title: `Deploy ${target.projectName}/${target.serviceName}`,
    projectName: target.projectName,
    serviceName: target.serviceName,
    actorEmail,
    run: deployRun(options, work),
    join: (waiting) => joinDeployRun(waiting, options, work),
  });
}

export async function enqueueStop(
  deps: AppDeps,
  target: ServiceTarget,
  actorEmail: string | undefined,
): Promise<ActionRow> {
  const record = requireService(deps, target);
  if (record.spec.compose !== null) {
    return enqueueComposeStop(deps, target, actorEmail);
  }
  assertDeployed(await inspectOwnedService(deps, target));
  if (record.spec.stopped) {
    throw conflict("service_stopped", "This service is already stopped.");
  }
  return enqueue(deps, target, { type: "service.stop", title: "Stop" }, actorEmail, (ctx) =>
    runStop(deps, target, ctx),
  );
}

export async function enqueueStart(
  deps: AppDeps,
  target: ServiceTarget,
  actorEmail: string | undefined,
): Promise<ActionRow> {
  const record = requireService(deps, target);
  // A database that only runs to be read goes down again. A start asked for meanwhile comes after that.
  const isDown = record.spec.stopped || (record.spec.database?.awake ?? null) !== null;
  if (isDown) {
    assertMayStart(deps, record);
  }
  if (record.spec.compose !== null) {
    return enqueueComposeStart(deps, target, actorEmail);
  }
  if (!isDown) {
    assertDeployed(await inspectOwnedService(deps, target));
    throw conflict("service_running", "This service is already running.");
  }
  assertHasReplicas(record.spec);
  return enqueue(deps, target, { type: "service.start", title: "Start" }, actorEmail, async (ctx) => {
    assertMayStart(deps, requireService(deps, target));
    await runStart(deps, target, ctx);
  });
}

export async function enqueueRestart(
  deps: AppDeps,
  target: ServiceTarget,
  actorEmail: string | undefined,
): Promise<ActionRow> {
  const record = requireService(deps, target);
  if (record.spec.compose !== null) {
    return enqueueComposeRestart(deps, target, actorEmail);
  }
  assertDeployed(await inspectOwnedService(deps, target));
  if (record.spec.stopped) {
    throw conflict("service_stopped", "Start this service first.");
  }
  return enqueue(deps, target, { type: "service.restart", title: "Restart" }, actorEmail, (ctx) =>
    runRestart(deps, target, ctx),
  );
}

/**
 * For a service that ended although nobody stopped it, and that Docker leaves off. It runs what it ran,
 * and from then on Swarm starts it again by itself, as it does for whatever this version deploys.
 * `isOff` is asked when its turn comes, since somebody may have seen to it by then.
 */
export function enqueueStartAgain(
  deps: AppDeps,
  target: ServiceTarget,
  isOff: () => Promise<boolean>,
): ActionRow {
  return enqueue(deps, target, { type: "service.restart", title: "Start again" }, undefined, async (ctx) => {
    if (!(await isOff())) {
      ctx.log("It has been seen to meanwhile: there is nothing left to do.");
      return;
    }
    ctx.log("Its program ended without an error, so Docker left it off. Nobody had stopped it.");
    ctx.log("A health check that keeps failing also ends it like that, when the program stops properly.");
    await runRestart(deps, target, ctx, { RestartPolicy: RESTART_POLICY });
    ctx.log("From now on, Docker starts it again by itself, however it ends");
  });
}

/** Whatever it runs goes with it, so it doesn't matter that nobody could say what that is. */
export function enqueueDestroy(
  deps: AppDeps,
  target: ServiceTarget,
  confirm: string,
  actorEmail: string | undefined,
): ActionRow {
  requireService(deps, target);
  if (confirm !== target.serviceName) {
    throw conflict("confirmation_mismatch", "Type the service's exact name to confirm.", {
      confirm: "Does not match the service's name",
    });
  }
  return enqueue(deps, target, { type: "service.destroy", title: "Destroy" }, actorEmail, async (ctx) => {
    if (findService(deps.db, target.projectName, target.serviceName) === undefined) {
      ctx.log("This service is already gone.");
      return;
    }
    await removeServiceEverywhere(deps, target, ctx.log);
    ctx.log("Destroyed");
  });
}

/** Runs the rename as an Action, so it queues behind other work, and answers when it has finished. */
export async function renameService(
  deps: AppDeps,
  from: ServiceTarget,
  request: RenameServiceRequest,
  actorEmail: string | undefined,
): Promise<ServiceTarget> {
  await validateRename(deps, from, request);
  const to = { projectName: request.projectName, serviceName: request.name };

  await new Promise<void>((resolve, reject) => {
    enqueue(deps, from, { type: "service.rename", title: "Rename" }, actorEmail, async (ctx) => {
      try {
        await performRename(deps, from, request, ctx.log);
        ctx.log(`Renamed to ${to.projectName}/${to.serviceName}`);
        resolve();
      } catch (error) {
        reject(error);
        throw error;
      }
    });
  });
  return to;
}
