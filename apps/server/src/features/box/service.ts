import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  BOX_MATRIX_REVISION,
  BOX_RUN_AS,
  BOX_WORKSPACE_PATH,
  BOX_WORKSPACE_VOLUME,
  type BoxDatabaseEngine,
  type BoxDetail,
  type BoxHooks,
  type BoxModulesConfig,
  type BoxPreset,
  type BoxPresetId,
  type BoxProcess,
  boxModuleIssues,
  boxPreset,
  type CreateBoxRequest,
  type ServiceDetail,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { AppError, badRequest, conflict, notFound } from "../../core/errors";
import { requireHostAccessFor, requireHostAccessNow } from "../access/guard";
import type { Access } from "../access/rules";
import { seedWorkspaceFiles } from "../box-ide/confined";
import { type DatabaseRecord, prepareDatabaseSpec, startDatabase } from "../databases/service";
import { assertCapacityAllows } from "../project-expiry/capacity";
import { assignDefaultDomain } from "../service-tabs/domains/service";
import { networkNames } from "../services/compile/names";
import { openEnv, sealEnv } from "../services/env-store";
import { assertNameFreeInDocker } from "../services/ownership";
import { findService, insertService, type ServiceRecord, saveServiceSpec } from "../services/repo";
import {
  assertAddressFree,
  assertNameFits,
  assertRoomForServices,
  getServiceDetail,
  requireProject,
  requireService,
  type ServiceTarget,
  serviceDir,
  writeProxyConfig,
} from "../services/service";
import { type AppServiceSpec, appServiceSpec } from "../services/spec";
import { databaseReference, databaseVariables } from "./database";
import { renderBoxDockerfile } from "./dockerfile";
import { boxChanges, boxManifestOf } from "./manifest";
import { type StoredBox, storedBox } from "./spec";
import { primaryAddress, withStarters, withVariables } from "./starters";

export type BoxRecord = ServiceRecord & { spec: AppServiceSpec & { box: StoredBox } };

export const isBoxRecord = (record: ServiceRecord): record is BoxRecord => record.spec.box !== null;

export function requireBox(deps: Pick<AppDeps, "db">, target: ServiceTarget): BoxRecord {
  const record = requireService(deps, target);
  if (!isBoxRecord(record)) {
    throw notFound("This service is not a box.");
  }
  return record;
}

/** Where the workspace lives on this server. The container sees it as {@link BOX_WORKSPACE_PATH}. */
export const boxWorkspaceDir = (deps: Pick<AppDeps, "config">, target: ServiceTarget): string =>
  join(serviceDir(deps, target.projectName, target.serviceName), "volumes", BOX_WORKSPACE_VOLUME);

/** Exists from the start, so the IDE and a preset's starter files have somewhere to work before a deploy. */
async function ensureWorkspace(deps: Pick<AppDeps, "config">, target: ServiceTarget): Promise<string> {
  const directory = boxWorkspaceDir(deps, target);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o777);
  return directory;
}

/** Only what the settings generate is ever built: a Dockerfile written by hand would be overwritten. */
function withDockerfile(
  record: ServiceRecord,
  box: StoredBox,
): Pick<AppServiceSpec, "source"> & { box: StoredBox } {
  // A selection the matrix no longer offers keeps its last Dockerfile, and a deployment says why it stopped.
  return boxModuleIssues(box.modules).length > 0
    ? { source: record.spec.source, box }
    : { source: { type: "dockerfile", dockerfile: renderBoxDockerfile(box) }, box };
}

/** Saves settings and the Dockerfile they generate, reading the row in the same tick as the write. */
export function saveBox(
  deps: AppDeps,
  target: ServiceTarget,
  change: (box: StoredBox) => StoredBox,
): StoredBox {
  const record = requireBox(deps, target);
  const box = change(record.spec.box);
  saveServiceSpec(
    deps.db,
    target.projectName,
    target.serviceName,
    { ...record.spec, ...withDockerfile(record, box) },
    new Date(deps.now()),
  );
  return box;
}

const invalidModules = (issues: ReadonlyArray<{ field: string; message: string }>) =>
  badRequest(
    "box_modules_invalid",
    "Some fields need attention.",
    Object.fromEntries(issues.map(({ field, message }) => [field, message])),
  );

export function assertModulesSupported(modules: BoxModulesConfig): void {
  const issues = boxModuleIssues(modules);
  if (issues.length > 0) {
    throw invalidModules(issues);
  }
}

export function getBoxDetail(deps: AppDeps, target: ServiceTarget): BoxDetail {
  const record = requireBox(deps, target);
  const { box, source } = record.spec;
  return {
    modules: box.modules,
    processes: box.processes,
    hooks: box.hooks,
    preset: box.preset,
    matrixRevision: BOX_MATRIX_REVISION,
    built: box.built,
    pendingChanges: boxChanges(box.built, boxManifestOf(box)),
    issues: boxModuleIssues(box.modules),
    history: box.history,
    runtime: {
      ...BOX_RUN_AS,
      workspacePath: BOX_WORKSPACE_PATH,
      workspaceVolume: BOX_WORKSPACE_VOLUME,
    },
    dockerfile: source?.type === "dockerfile" ? source.dockerfile : "",
  };
}

/** A name no service of the project has, or answers to, and that Docker runs nothing under. */
async function assertNameUsable(deps: AppDeps, target: ServiceTarget): Promise<void> {
  assertNameFits(target.projectName, target.serviceName);
  if (findService(deps.db, target.projectName, target.serviceName) !== undefined) {
    throw conflict("service_exists", "A service with this name already exists.", {
      name: "This name is taken in this project",
    });
  }
  assertAddressFree(deps, target);
  await assertNameFreeInDocker(deps, target);
}

interface PlannedDatabase {
  target: ServiceTarget;
  engine: BoxDatabaseEngine;
  spec: DatabaseRecord["spec"];
}

const addressesOf = ({ projectName, serviceName }: ServiceTarget): string[] => [
  ...networkNames(projectName, serviceName),
  serviceName,
];

/** The database to make with a box: its name checked against the box's too, its credentials generated. */
async function planDatabase(
  deps: AppDeps,
  box: ServiceTarget,
  { engine, name }: NonNullable<CreateBoxRequest["database"]>,
): Promise<PlannedDatabase> {
  const target = { projectName: box.projectName, serviceName: name };
  try {
    if (addressesOf(target).some((address) => addressesOf(box).includes(address))) {
      throw conflict("address_taken", "The box and its database can't answer to the same name.", {
        name: "The box already answers to this name",
      });
    }
    await assertNameUsable(deps, target);
    // It deploys at once, so what would refuse that has to be asked before anything exists.
    assertCapacityAllows(deps, box.projectName);
    return { target, engine, spec: await prepareDatabaseSpec(deps, box.projectName, { engine, name }) };
  } catch (error) {
    if (!(error instanceof AppError) || error.fields?.name === undefined) {
      throw error;
    }
    // The form has a field for each of the two names, and this is about the second.
    throw new AppError(error.status, error.code, error.message, { "database.name": error.fields.name });
  }
}

/** What a preset sets a box to contain and run. */
const settingsOf = ({ id, modules, processes, hooks }: BoxPreset) => ({
  modules,
  processes,
  hooks,
  preset: id,
});

/**
 * Creates a box, and the database it was asked with, or neither. Nothing of the box is built or run
 * until someone deploys it. Its database has nothing left to set up, so it deploys straight away.
 */
export async function createBox(
  deps: AppDeps,
  projectName: string,
  request: CreateBoxRequest,
  actorEmail: string | undefined,
): Promise<ServiceDetail> {
  const target = { projectName, serviceName: request.name };
  const project = requireProject(deps, projectName);
  assertRoomForServices(deps, projectName, request.database == null ? 1 : 2);
  await assertNameUsable(deps, target);
  const database = request.database == null ? null : await planDatabase(deps, target, request.database);

  const preset = request.preset == null ? null : boxPreset(request.preset);
  const box = storedBox.parse(preset === null ? {} : settingsOf(preset));
  const now = new Date(deps.now());
  const initial = appServiceSpec.parse({
    box,
    source: { type: "dockerfile", dockerfile: renderBoxDockerfile(box) },
    mounts: [{ type: "volume", name: BOX_WORKSPACE_VOLUME, mountPath: BOX_WORKSPACE_PATH }],
    // One task at a time: two running at once would both be writing to the same workspace.
    deploy: { replicas: 1, zeroDowntime: false, tiniInit: true },
    ...(database === null
      ? {}
      : {
          references: databaseReference(database.target.serviceName),
          sealedEnv: sealEnv(
            deps,
            withVariables(
              "",
              databaseVariables(projectName, database.target.serviceName, database.spec.database),
            ),
          ),
        }),
  });
  const spec = deps.db.transaction((tx) => {
    if (database !== null) {
      insertService(tx, projectName, database.target.serviceName, database.engine, database.spec, now);
    }
    insertService(tx, projectName, request.name, "box", initial, now);
    assignDefaultDomain(deps, tx, target, now);
    if (preset === null) {
      return initial;
    }
    // A preset's variables may hold the box's address, which it only has now.
    const started = withStarters(deps, initial, preset, {
      projectEnv: openEnv(deps, project.sealedEnv),
      address: primaryAddress(tx, target, true),
    });
    saveServiceSpec(tx, projectName, request.name, started.spec, now);
    return started.spec;
  });

  await mkdir(serviceDir(deps, projectName, request.name), { recursive: true, mode: 0o700 });
  await seedWorkspaceFiles(await ensureWorkspace(deps, target), preset?.starterFiles ?? {});
  await writeProxyConfig(deps, target, spec);

  deps.actions.record({
    type: "service.create",
    title: `Create ${projectName}/${request.name}`,
    ...target,
    actorEmail,
  });
  if (database !== null) {
    await startDatabase(deps, database.target, actorEmail);
  }
  return getServiceDetail(deps, target);
}

/** What a box builds and starts is what runs in it, so in one that reaches the server it is an administrator's. */
export function requireBoxControl(
  deps: Pick<AppDeps, "db">,
  target: ServiceTarget,
  access: Access,
): BoxRecord {
  const record = requireBox(deps, target);
  requireHostAccessFor(access, record);
  return record;
}

export function saveBoxModules(
  deps: AppDeps,
  target: ServiceTarget,
  modules: BoxModulesConfig,
  access: Access,
): BoxDetail {
  requireBoxControl(deps, target, access);
  assertModulesSupported(modules);
  saveBox(deps, target, (box) => ({ ...box, modules }));
  return getBoxDetail(deps, target);
}

export function saveBoxProcesses(
  deps: AppDeps,
  target: ServiceTarget,
  processes: BoxProcess[],
  access: Access,
): BoxDetail {
  requireBoxControl(deps, target, access);
  saveBox(deps, target, (box) => ({ ...box, processes }));
  return getBoxDetail(deps, target);
}

export function saveBoxHooks(
  deps: AppDeps,
  target: ServiceTarget,
  hooks: BoxHooks,
  access: Access,
): BoxDetail {
  requireBoxControl(deps, target, access);
  saveBox(deps, target, (box) => ({ ...box, hooks }));
  return getBoxDetail(deps, target);
}

const counted = (count: number, noun: string): string[] =>
  count === 0 ? [] : [`${count} ${noun}${count === 1 ? "" : "s"}`];

/** `, adding 1 starter file, 7 scripts and 1 variable`, or nothing when nothing was. */
function additions(files: number, scripts: number, variables: number): string {
  const parts = [
    ...counted(files, "starter file"),
    ...counted(scripts, "script"),
    ...counted(variables, "variable"),
  ];
  const last = parts.pop();
  if (last === undefined) {
    return "";
  }
  return `, adding ${parts.length === 0 ? last : `${parts.join(", ")} and ${last}`}`;
}

/**
 * Replaces what a box is set to contain, and nothing it already holds: files, scripts and variables are
 * only ever added, where nothing has their name. Like any setting, it reaches the box at the next deploy.
 */
export async function applyBoxPreset(
  deps: AppDeps,
  target: ServiceTarget,
  presetId: BoxPresetId,
  actorEmail: string | undefined,
  access: Access,
): Promise<BoxDetail> {
  // Its starter files land in the workspace the running task reads at once, not at the next deploy.
  await requireHostAccessNow(deps, access, target, requireBox(deps, target));
  const preset = boxPreset(presetId);
  const directory = await ensureWorkspace(deps, target);
  const files = await seedWorkspaceFiles(directory, preset.starterFiles);

  const record = requireBox(deps, target);
  const { spec, scripts, variables } = withStarters(deps, record.spec, preset, {
    projectEnv: openEnv(deps, requireProject(deps, target.projectName).sealedEnv),
    address: primaryAddress(deps.db, target, record.spec.envInterpolation),
  });
  saveServiceSpec(
    deps.db,
    target.projectName,
    target.serviceName,
    { ...spec, ...withDockerfile(record, { ...record.spec.box, ...settingsOf(preset) }) },
    new Date(deps.now()),
  );
  deps.actions.record({
    type: "box.preset",
    title: `Apply the ${preset.id} preset to ${target.projectName}/${target.serviceName}${additions(files, scripts, variables)}`,
    ...target,
    actorEmail,
  });
  return getBoxDetail(deps, target);
}

/** Runs at boot, so that a panel upgraded to a newer matrix says at once which boxes it affects. */
export function refreshBoxDockerfiles(deps: AppDeps, records: readonly ServiceRecord[]): void {
  for (const record of records) {
    if (!isBoxRecord(record)) {
      continue;
    }
    const generated = withDockerfile(record, record.spec.box);
    const unchanged =
      record.spec.source?.type === "dockerfile" &&
      generated.source?.type === "dockerfile" &&
      record.spec.source.dockerfile === generated.source.dockerfile;
    if (!unchanged) {
      saveServiceSpec(
        deps.db,
        record.projectName,
        record.name,
        { ...record.spec, ...generated },
        new Date(deps.now()),
      );
    }
  }
}
