import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  type CreateRegistryRequest,
  REGISTRY_PORT,
  REGISTRY_TYPE,
  type ServiceDetail,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { conflict } from "../../core/errors";
import { generatePassword } from "../databases/service";
import { assertCapacityAllows } from "../project-expiry/capacity";
import { assignDefaultDomain } from "../service-tabs/domains/service";
import { volumeName } from "../services/compile/mounts";
import { REGISTRY_IMAGE } from "../services/compile/registry";
import { enqueueDeploy } from "../services/lifecycle";
import { assertNameFreeInDocker } from "../services/ownership";
import { findService, insertService, saveServiceSpec } from "../services/repo";
import {
  assertAddressFree,
  assertNameFits,
  assertRoomForServices,
  getServiceDetail,
  requireProject,
  type ServiceTarget,
  serviceDir,
  writeProxyConfig,
} from "../services/service";
import { type AppServiceSpec, appServiceSpec } from "../services/spec";
import { hashPassword } from "./accesses";
import { listRegistries, targetOf } from "./record";
import {
  REGISTRY_COPY_PASSWORD_CONTEXT,
  REGISTRY_DATA_PATH,
  REGISTRY_PANEL_PASSWORD_CONTEXT,
  REGISTRY_VOLUME,
  type StoredCopyOf,
  type StoredRegistry,
  storedCopyOf,
  storedRegistry,
} from "./spec";

/** The panel's own account, with a password nobody is shown, and nobody else let in. */
export async function newStoredRegistry(deps: Pick<AppDeps, "secrets">): Promise<StoredRegistry> {
  const password = generatePassword();
  return storedRegistry.parse({
    sealedPanelPassword: deps.secrets.seal(password, REGISTRY_PANEL_PASSWORD_CONTEXT),
    panelPasswordHash: await hashPassword(password),
  });
}

/** Which registry a copy is of, by its id and by what it is called now. */
export interface Original {
  id: string;
  projectName: string;
  serviceName: string;
}

/** What makes a registry the copy of another. Its password is drawn here, and only its hash is ever told. */
export async function newCopyOf(deps: Pick<AppDeps, "secrets">, original: Original): Promise<StoredCopyOf> {
  const password = generatePassword();
  return storedCopyOf.parse({
    ...original,
    sealedPassword: deps.secrets.seal(password, REGISTRY_COPY_PASSWORD_CONTEXT),
    passwordHash: await hashPassword(password),
  });
}

/**
 * A name for the volume that nothing is kept under, on this server's Docker or in the service's folder. What
 * an earlier service of that name left behind is somebody's to keep or delete, not this one's to start with.
 */
export async function pickVolume(
  deps: AppDeps,
  { projectName, serviceName }: ServiceTarget,
  usual: string,
): Promise<string> {
  const folder = join(serviceDir(deps, projectName, serviceName), "volumes");
  for (let attempt = 1; attempt <= 100; attempt += 1) {
    const name = attempt === 1 ? usual : `${usual}-${attempt}`;
    const files = await readdir(join(folder, name)).catch(() => []);
    if (
      files.length === 0 &&
      (await deps.docker.inspectVolume(volumeName(projectName, serviceName, name))) === null
    ) {
      return name;
    }
  }
  throw conflict("volume_exists", "No unused volume name is left for this service.", {
    name: "Pick another name",
  });
}

async function registrySpec(
  deps: AppDeps,
  target: ServiceTarget,
  original: Original | null,
): Promise<AppServiceSpec> {
  return appServiceSpec.parse({
    registry: {
      ...(await newStoredRegistry(deps)),
      copyOf: original === null ? null : await newCopyOf(deps, original),
    },
    source: { type: "image", image: REGISTRY_IMAGE, username: null, sealedPassword: null },
    mounts: [
      {
        type: "volume",
        name: await pickVolume(deps, target, REGISTRY_VOLUME),
        mountPath: REGISTRY_DATA_PATH,
      },
    ],
    // One task at a time: two would each clean up what the other is still being sent.
    deploy: { replicas: 1, zeroDowntime: false, tiniInit: true },
  });
}

/** With an original, it is a copy of that one: it answers on no address until it takes its place. */
export async function createRegistry(
  deps: AppDeps,
  projectName: string,
  { name: serviceName }: Pick<CreateRegistryRequest, "name">,
  actorEmail: string | undefined,
  original: Original | null = null,
): Promise<ServiceDetail> {
  const target = { projectName, serviceName };
  requireProject(deps, projectName);
  assertNameFits(projectName, serviceName);
  assertRoomForServices(deps, projectName);
  if (findService(deps.db, projectName, serviceName) !== undefined) {
    throw conflict("service_exists", "A service with this name already exists.", {
      name: "This name is taken in this project",
    });
  }
  assertAddressFree(deps, target);
  // Asked before the row exists: what would refuse its deployment would leave it there, undeployed.
  assertCapacityAllows(deps, projectName);
  await assertNameFreeInDocker(deps, target);

  const spec = await registrySpec(deps, target, original);
  const now = new Date(deps.now());
  deps.db.transaction((tx) => {
    insertService(tx, projectName, serviceName, REGISTRY_TYPE, spec, now);
    if (original === null) {
      assignDefaultDomain(deps, tx, target, now, { port: REGISTRY_PORT });
    }
  });
  await mkdir(serviceDir(deps, projectName, serviceName), { recursive: true, mode: 0o700 });
  await writeProxyConfig(deps, target, spec);
  deps.actions.record({
    type: "service.create",
    title:
      original === null
        ? `Create ${projectName}/${serviceName}`
        : `Create ${projectName}/${serviceName}, a copy of ${original.projectName}/${original.serviceName}`,
    ...target,
    actorEmail,
  });
  // Closed to everyone until it is given an access, so there is nothing to set before it runs.
  enqueueDeploy(deps, target, actorEmail);
  return getServiceDetail(deps, target);
}

/**
 * Gives every registry the image this version of the panel was made for. Each goes on running what it runs
 * until somebody deploys it, and says until then that changes are waiting.
 */
export function followRegistryImage(deps: Pick<AppDeps, "db" | "now">): void {
  for (const record of listRegistries(deps)) {
    const { source } = record.spec;
    if (source?.type === "image" && source.image === REGISTRY_IMAGE) {
      continue;
    }
    const { projectName, serviceName } = targetOf(record);
    saveServiceSpec(
      deps.db,
      projectName,
      serviceName,
      {
        ...record.spec,
        source: { type: "image", image: REGISTRY_IMAGE, username: null, sealedPassword: null },
      },
      new Date(deps.now()),
    );
  }
}
