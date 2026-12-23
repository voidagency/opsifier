import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import {
  isValidHostname,
  isValidMiddlewareName,
  isValidResolverName,
  isValidRoutePath,
  type MoveBlocker,
  type MoveWarning,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { templateInstalls } from "../../core/db/schema";
import { ArchiveRefused, VolumeExtractor } from "../backups/archive";
import { insertConfig, listConfigs, updateConfig } from "../backups/repo";
import { importExportIntoVolume } from "../backups/restore";
import { freeBytes, humanSize, PLAIN_SPACE_RATIO, SPACE_MARGIN_BYTES, volumeDirectory } from "../backups/run";
import { nextRunFrom } from "../backups/service";
import { isDatabaseRecord, pickVolumeName } from "../databases/service";
import { isGithubConfigured } from "../github/service";
import { deleteRetainedVolume } from "../retained-volumes/repo";
import { removeDockerVolume, removeEmptyParents } from "../retained-volumes/service";
import { insertException } from "../security-watch/repo";
import { isReservedForPanel } from "../server/panel-host";
import { readProtection } from "../server-purpose/repo";
import {
  type DomainRow,
  insertDomain,
  isPassedOn,
  listServiceDomains,
  routeConflicts,
} from "../service-tabs/domains/repo";
import { deployDatabaseWithPort, findPortOwner } from "../service-tabs/expose/service";
import { saveSchedule } from "../service-tabs/scripts/repo";
import { nextRunOf } from "../service-tabs/scripts/schedule";
import { writeSettings } from "../service-tabs/site-tests/repo";
import { buildServiceImage } from "../service-tabs/source/build/pipeline";
import { qualifiedName } from "../services/compile";
import { volumeName } from "../services/compile/mounts";
import type { DeployRequest, ExactImage } from "../services/deploy-request";
import { assertDeploySpace, buildDiskNeed, imageDiskNeed } from "../services/disk-check";
import { firstPortInUse } from "../services/host-ports";
import { pullExactly, removeServiceEverywhere, runDeploy } from "../services/lifecycle";
import { isOwnedSwarmService } from "../services/ownership";
import { reachesServer } from "../services/reach";
import { findService, receiveService, type ServiceRecord } from "../services/repo";
import { requireProject, requireService, type ServiceTarget } from "../services/service";
import { type AppServiceSpec, appServiceSpec } from "../services/spec";
import { findProviderRow } from "../storage-providers/repo";
import { allTogether, asAction, type MoveContext } from "./context";
import { clearWorkFolder, isEmptyFolder, pathOf, targetOf } from "./files";
import { sealSecrets } from "./secrets";
import { removeRoutes } from "./source";
import type {
  About,
  AboutArrivals,
  AboutServices,
  AboutVersion,
  MovingFile,
  PackedProject,
  PackedService,
  Reception,
  RunningVersion,
  SurveyedService,
  Written,
} from "./wire";

/** Room kept free on the disk after a copy, so the server and what it runs can go on writing. */

/** Lines of a service that did not start, for the log of its move. */
const LAST_WORDS = 20;
const LAST_WORDS_TIMEOUT_MS = 10_000;
const isPanel = (deps: Pick<AppDeps, "config">): boolean => deps.config.link === null;

/** What of the other server's services this one has no room, no name or no access for. Changes nothing. */
export async function inspectArrivals(
  deps: AppDeps,
  { project, services }: { project: string; services: SurveyedService[] },
): Promise<Reception> {
  const { db } = deps;
  const blockers: MoveBlocker[] = [];
  const warnings: MoveWarning[] = [];
  const names = new Set(services.map(({ name }) => name));
  let bytes = 0;

  for (const { name, addresses, ports, volumes, dataBytes, github, destinations } of services) {
    const target = targetOf({ project, service: name });
    const block = (code: MoveBlocker["code"], message: string, params: Record<string, string> = {}) =>
      blockers.push({ code, service: name, message, params });

    const swarm = await deps.docker.inspectService(qualifiedName(project, name));
    if (
      findService(db, project, name) !== undefined ||
      (swarm !== null && !isOwnedSwarmService(swarm, target))
    ) {
      block("name_taken", `The other server already has something named ${name} in this project.`);
    }
    for (const address of addresses) {
      const { host, path, wildcard } = address;
      const shown = `${wildcard ? "*." : ""}${host}${path === "/" ? "" : path}`;
      if (isHeld(deps, project, names, address)) {
        block("address_taken", `The other server already answers on ${shown}.`, { address: shown });
      }
    }
    for (const { protocol, port } of ports) {
      const taken =
        protocol === "tcp"
          ? (await findPortOwner(deps, target, port)) !== null
          : (await firstPortInUse(deps, target, [{ protocol, port }])) !== null;
      if (taken) {
        block("port_taken", `Port ${port} of the other server is taken.`, { port: String(port) });
      }
    }
    // What a database holds, and the export it is loaded from.
    bytes += dataBytes * (1 + PLAIN_SPACE_RATIO);
    for (const volume of volumes) {
      bytes += volume.bytes;
      if (!(await isVolumeFree(deps, target, volume.name))) {
        block(
          "volume_kept",
          `The other server still keeps a volume ${volume.name} of an earlier ${name}. Delete it there first, under Monitor, Storage.`,
          { volume: volume.name },
        );
      }
    }
    if (github && !isGithubConfigured(deps)) {
      block("github", `${name} comes from GitHub, and the other server was given no access to it.`);
    }
    for (const destination of destinations) {
      if (findProviderRow(db, destination.id) === undefined) {
        warnings.push({
          code: "backup_destination",
          service: name,
          message: `The backups of ${name} to ${destination.name} stop: the other server was not given this destination.`,
          params: { destination: destination.name },
        });
      }
    }
  }

  const free = await freeBytes(deps.config.dataDir).catch(() => null);
  const needed = Math.ceil(bytes) + SPACE_MARGIN_BYTES;
  if (free !== null && free < needed) {
    blockers.push({
      code: "disk",
      service: null,
      message: `The other server has ${humanSize(free)} free, and this takes ${humanSize(needed)}.`,
      params: { needed: String(needed), free: String(free) },
    });
  }
  return {
    architecture: process.arch,
    purpose: readProtection(db).purpose,
    blockers,
    warnings,
    freeBytes: free === null ? null : Math.max(0, free - SPACE_MARGIN_BYTES),
  };
}

/**
 * Whether an address is somebody else's here. The panel's own server passes the visitors of a node's site
 * on, so when that very site comes to it, the address is already the site's.
 */
function isHeld(
  deps: AppDeps,
  project: string,
  arriving: ReadonlySet<string>,
  claim: Pick<DomainRow, "host" | "path" | "wildcard">,
): boolean {
  if (isPanel(deps) && isReservedForPanel(deps, claim.host, claim.wildcard)) {
    return true;
  }
  return routeConflicts(deps.db, claim, project).some(
    (held) =>
      !(isPassedOn(held) && held.project === project && held.service !== null && arriving.has(held.service)),
  );
}

async function isVolumeFree(deps: AppDeps, target: ServiceTarget, volume: string): Promise<boolean> {
  return (
    (await isEmptyFolder(volumeDirectory(deps, target, volume))) &&
    (await deps.docker.inspectVolume(volumeName(target.projectName, target.serviceName, volume))) === null
  );
}

/**
 * The settings a service arrives with, as this server would have taken them from a person. A node is
 * believed about nothing: what it sends is held to the same rules, and gets no right over this server.
 */
function readSpec(deps: AppDeps, { name, spec: sent, running }: PackedService): AppServiceSpec {
  const spec = appServiceSpec.parse(sealSecrets(deps, sent));
  if (spec.compose !== null || spec.box !== null || reachesServer({ spec })) {
    throw new Error(`${name} can't be taken in: it would reach this server.`);
  }
  // Nothing runs here yet. What did over there is started once everything it needs has come.
  return { ...spec, stopped: running || spec.stopped };
}

function assertDomainsFit(deps: AppDeps, project: string, services: readonly PackedService[]): void {
  const names = new Set(services.map(({ name }) => name));
  for (const { name, domains } of services) {
    for (const row of domains) {
      const { host, path, destinationPath, middlewares, certificateResolver } = row;
      const valid =
        row.projectName === project &&
        row.serviceName === name &&
        isValidHostname(host) &&
        isValidRoutePath(path) &&
        isValidRoutePath(destinationPath) &&
        Array.isArray(middlewares) &&
        middlewares.every((entry) => typeof entry === "string" && isValidMiddlewareName(entry)) &&
        (certificateResolver === null || isValidResolverName(certificateResolver));
      if (!valid) {
        throw new Error(`A domain of ${name} can't be taken in as it is: ${host}${path}.`);
      }
      if (isHeld(deps, project, names, row)) {
        throw new Error(`This server already answers on ${host}${path}.`);
      }
    }
  }
}

/**
 * Makes the services this server's own, by the names and identifiers they had, and starts nothing. Their
 * addresses wait until they run. Asked twice for the same ones, it leaves them as they are.
 */
export async function receiveProject(
  deps: AppDeps,
  { project, services, installs }: About & PackedProject,
  ctx: MoveContext,
): Promise<Record<string, never>> {
  const { db } = deps;
  requireProject(deps, project);
  assertDomainsFit(deps, project, services);
  const arriving: Array<{ packed: PackedService; spec: AppServiceSpec }> = [];
  for (const packed of services) {
    const { id, name, volumes } = packed;
    const target = targetOf({ project, service: name });
    const known = findService(db, project, name);
    if (known !== undefined) {
      if (known.id === id) {
        continue;
      }
      throw new Error(`This server already has a service named ${name} in ${project}.`);
    }
    for (const volume of volumes) {
      if (!(await isVolumeFree(deps, target, volume.name))) {
        throw new Error(`This server already keeps a volume ${volume.name} of ${name}.`);
      }
    }
    const spec = readSpec(deps, packed);
    arriving.push({
      packed,
      spec:
        spec.database === null
          ? spec
          : {
              ...spec,
              database: {
                ...spec.database,
                companions: {},
                rotation: null,
                volume: await pickVolumeName(deps, project, name),
              },
            },
    });
  }

  const now = new Date(deps.now());
  db.transaction((tx) => {
    for (const install of installs) {
      tx.insert(templateInstalls)
        .values({ ...install, projectName: project })
        .onConflictDoNothing()
        .run();
    }
    for (const { packed, spec } of arriving) {
      const { id, name, type, createdAt } = packed;
      receiveService(tx, { id, projectName: project, name, type, createdAt, spec }, now);
      if (packed.tests !== null) {
        writeSettings(tx, targetOf({ project, service: name }), packed.tests.settings);
      }
      for (const exception of packed.exceptions) {
        insertException(tx, { ...exception, projectName: project, serviceName: name });
      }
      for (const backup of packed.backups) {
        // Every server has a destination on its own disk, by the same identifier.
        if (
          backup.storageProviderId === null ||
          findProviderRow(tx, backup.storageProviderId) === undefined
        ) {
          ctx.log(`${name}: a backup schedule stays behind, since this server has no such destination`);
          continue;
        }
        // Without a next time it does not run. It gets one when the move is over.
        insertConfig(tx, { ...backup, projectName: project, serviceName: name, nextRunAt: null });
      }
    }
  });
  ctx.log(`Took in ${arriving.map(({ packed }) => packed.name).join(", ")}`);
  return {};
}

/** Exactly what ran, unless its saved settings ask for another image by now. */
function exactlyOf({ spec }: ServiceRecord, { image, digest }: RunningVersion): ExactImage | undefined {
  return spec.source?.type === "image" && digest !== null && image === spec.source.image
    ? { image, digest }
    : undefined;
}

const requestOf = (record: ServiceRecord, version: RunningVersion): DeployRequest => ({
  exactly: exactlyOf(record, version),
  commit: version.commit ?? undefined,
});

/** Gets everything a service is started from, while it still runs where it is: that can take long. */
export async function prepareImage(
  deps: AppDeps,
  { move, project, service, version }: AboutVersion,
  ctx: MoveContext,
): Promise<Record<string, never>> {
  const target = targetOf({ project, service });
  const record = requireService(deps, target);
  const { source } = record.spec;
  const action = asAction(ctx, move);
  if (source === null) {
    return {};
  }
  if (source.type === "image") {
    await assertDeploySpace(deps, await imageDiskNeed(deps, source.image, null), action);
    const { pinned } = await pullExactly(deps, source, exactlyOf(record, version), ctx);
    ctx.log(`${service}: ${pinned} is here`);
    return {};
  }
  await assertDeploySpace(deps, await buildDiskNeed(deps, target), action);
  await buildServiceImage(deps, target, record, action, {
    force: false,
    commit: version.commit ?? undefined,
  });
  return {};
}

class Meter extends Transform {
  bytes = 0;

  override _transform(chunk: Buffer, _encoding: string, done: (error: null, chunk: Buffer) => void): void {
    this.bytes += chunk.length;
    done(null, chunk);
  }
}

/** Writes what comes from the other server where it belongs here. */
export async function writeFile(
  deps: AppDeps,
  file: MovingFile,
  packed: Readable,
  ctx: Pick<MoveContext, "signal">,
): Promise<Written> {
  const path = pathOf(deps, file);
  const meter = new Meter({ highWaterMark: 1 << 20 });
  let entries = 1;
  if (file.kind === "volume") {
    await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await isEmptyFolder(path))) {
      throw new Error(`${path} already holds files, so nothing was copied into it.`);
    }
    const extractor = new VolumeExtractor({
      root: path,
      maxBytes: null,
      ignoreOwners: process.getuid?.() !== 0,
    });
    await pipeline(packed, createGunzip(), meter, extractor, { signal: ctx.signal }).catch(
      (error: unknown) => {
        throw error instanceof ArchiveRefused
          ? new Error(`The volume ${file.name} of ${file.service} could not be copied: ${error.message}`)
          : error;
      },
    );
    entries = extractor.entries;
  } else {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await rm(path, { force: true });
    await pipeline(packed, createGunzip(), meter, createWriteStream(path, { mode: 0o600 }), {
      signal: ctx.signal,
    });
  }
  return { entries, bytes: meter.bytes };
}

/** Loads a database's export into its new volume, with the very version it is going to run. */
export async function loadDatabase(
  deps: AppDeps,
  { move, project, service, version }: AboutVersion,
  ctx: MoveContext,
): Promise<Record<string, never>> {
  const target = targetOf({ project, service });
  const record = requireService(deps, target);
  if (!isDatabaseRecord(record)) {
    throw new Error(`${service} is not a database.`);
  }
  const file = pathOf(deps, { move, project, service, kind: "export", name: "" });
  await importExportIntoVolume(
    deps,
    { target, file, volume: record.spec.database.volume, exactly: exactlyOf(record, version) },
    asAction(ctx, move),
  );
  await rm(file, { force: true });
  return {};
}

/** Gives a service its addresses back, and starts it when it ran before. */
export async function startServices(
  deps: AppDeps,
  { move, project, services }: AboutArrivals,
  ctx: MoveContext,
): Promise<Record<string, never>> {
  await allTogether(services, ctx, async ({ name, version, running, domains }, own) => {
    const target = targetOf({ project, service: name });
    const record = requireService(deps, target);
    const known = new Set(listServiceDomains(deps.db, project, name).map(({ id }) => id));
    assertDomainsFit(deps, project, [
      { name, domains: domains.filter(({ id }) => !known.has(id)) } as PackedService,
    ]);
    deps.db.transaction((tx) => {
      for (const row of domains) {
        if (!known.has(row.id)) {
          insertDomain(tx, row);
        }
      }
    });
    if (!running) {
      return;
    }
    own.log(`${name}: starting`);
    const deploy = isDatabaseRecord(record) ? deployDatabaseWithPort : runDeploy;
    try {
      await deploy(deps, target, asAction(own, move), requestOf(record, version));
    } catch (error) {
      own.signal.throwIfAborted();
      await tellLastWords(deps, target, own);
      throw new Error(`${name} does not start there. ${error instanceof Error ? error.message : error}`, {
        cause: error,
      });
    }
  });
  return {};
}

/** What a service had to say before it stopped: its copy is about to go, and its output with it. */
async function tellLastWords(deps: AppDeps, target: ServiceTarget, ctx: MoveContext): Promise<void> {
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(LAST_WORDS_TIMEOUT_MS)]);
  const name = qualifiedName(target.projectName, target.serviceName);
  try {
    for await (const { line } of deps.docker.serviceLogs(name, { tail: LAST_WORDS, signal })) {
      ctx.log(`${target.serviceName} | ${line.slice(0, 500)}`);
    }
  } catch {
    // Only a help to whoever reads the log.
  }
}

/** The move is over: what these services do by themselves, they do from here from now on. */
export async function settleServices(
  deps: AppDeps,
  { move, project, services }: AboutServices,
  _ctx: MoveContext,
): Promise<Record<string, never>> {
  const now = deps.now();
  deps.db.transaction((tx) => {
    for (const { id, name } of services) {
      const record = findService(tx, project, name);
      if (record?.id !== id) {
        continue;
      }
      for (const config of listConfigs(tx, project, name)) {
        if (config.enabled && config.nextRunAt === null) {
          updateConfig(tx, config.id, { nextRunAt: new Date(nextRunFrom(config.schedule, now)) });
        }
      }
      for (const script of record.spec.scripts) {
        const next = script.schedule === null ? null : nextRunOf(script.schedule, now);
        if (next !== null) {
          saveSchedule(tx, targetOf({ project, service: name }), script.name, new Date(next));
        }
      }
    }
  });
  await clearWorkFolder(deps, move);
  return {};
}

/**
 * Removes what a move that goes back had made here, data included: it was a copy, and what it was copied
 * from runs. Only services with the identifiers of that move are looked at, whatever has their names.
 */
export async function discardArrivals(
  deps: AppDeps,
  { move, project, services }: AboutServices,
  ctx: MoveContext,
): Promise<Record<string, never>> {
  for (const { id, name } of services) {
    const record = findService(deps.db, project, name);
    if (record === undefined || record.id !== id) {
      continue;
    }
    const target = targetOf({ project, service: name });
    ctx.log(`${name}: removing its copy`);
    await removeServiceEverywhere(deps, target, () => {}, {
      leaving: { removeRoutes: () => removeRoutes(deps, project, name) },
    });
    const volumes = record.spec.mounts.flatMap((mount) => (mount.type === "volume" ? [mount.name] : []));
    for (const volume of volumes) {
      const docker = volumeName(project, name, volume);
      await removeDockerVolume(deps, docker, ctx.signal);
      const directory = volumeDirectory(deps, target, volume);
      await rm(directory, { recursive: true, force: true });
      await removeEmptyParents(deps, directory);
      deleteRetainedVolume(deps.db, docker);
    }
    if (record.spec.database !== null) {
      await removeDockerVolume(deps, record.spec.database.volume, ctx.signal);
      deleteRetainedVolume(deps.db, record.spec.database.volume);
    }
  }
  await clearWorkFolder(deps, move);
  return {};
}
