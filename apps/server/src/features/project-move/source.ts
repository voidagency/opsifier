import { setTimeout as sleep } from "node:timers/promises";
import { type MoveBlocker, type MoveWarning, moveActionType } from "@opsifier/contract";
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { actions, checkedDeploySettings, siteTestSettings, templateInstalls } from "../../core/db/schema";
import { AppError, conflict } from "../../core/errors";
import { serviceFileName } from "../../core/proxy";
import { findRefusedEntry } from "../backups/archive";
import { databaseStateOf } from "../backups/awake";
import { backupOpsFor } from "../backups/engines";
import { findUnresolvedRestore, listConfigs } from "../backups/repo";
import {
  directoryBytes,
  freeBytes,
  humanSize,
  instanceBytes,
  PLAIN_SPACE_RATIO,
  SPACE_MARGIN_BYTES,
  volumeDirectory,
} from "../backups/run";
import { listCertificates } from "../certificates/service";
import { isDatabaseRecord } from "../databases/service";
import { certificateCovers } from "../domains/service";
import { listFileSources } from "../file-sources/repo";
import { emulatorsOf } from "../processors/emulators";
import { registryAuthFor } from "../registry/projects/right";
import { listExceptions } from "../security-watch/repo";
import { readProtection } from "../server-purpose/repo";
import { halfWayWith } from "../service-tabs/checked-deploys/revertible";
import { listDomainRows } from "../service-tabs/domains/service";
import { uploadedArchive } from "../service-tabs/source/build/pipeline";
import { hasPendingChanges } from "../services/applied";
import { removeServiceEverywhere, runStart, runStop } from "../services/lifecycle";
import { inspectOwnedService } from "../services/ownership";
import { anyTaskReachesServer, reachesServer } from "../services/reach";
import { findService, listServiceRecords, type ServiceRecord, saveServiceSpec } from "../services/repo";
import type { ServiceTarget } from "../services/service";
import { indexActiveActions, readLiveState, summarize } from "../services/status";
import { isRelayConfig } from "../site-relay/panel";
import { findProviderRow } from "../storage-providers/repo";
import { listLinkedApps } from "../studio/repo";
import { rememberDatabases } from "../templates/references";
import { allTogether, asAction, type MoveContext } from "./context";
import { clearWorkFolder, exists, targetOf } from "./files";
import { isShutOff, letBackIn } from "./seclude";
import { openSecrets } from "./secrets";
import type {
  About,
  AboutServices,
  PackedProject,
  PublishedImages,
  StartedAgain,
  Survey,
  SurveyedService,
} from "./wire";

/** Databases first: whatever starts after them may need them. */
export const byDependency = (a: ServiceRecord, b: ServiceRecord): number =>
  Number(!isDatabaseRecord(a)) - Number(!isDatabaseRecord(b));

/** A type of what is under way in a project on this server, moves left out. Null when it is quiet. */
export function underWay(db: DbHandle, project: string): string | null {
  return (
    db
      .select({ type: actions.type })
      .from(actions)
      .where(
        and(
          eq(actions.projectName, project),
          isNull(actions.node),
          inArray(actions.status, ["queued", "running"]),
          ne(actions.type, moveActionType),
        ),
      )
      .limit(1)
      .get()?.type ?? null
  );
}

/** The volumes a service has in its settings, whether or not anything is in them yet. */
export const volumesOf = ({ spec }: Pick<ServiceRecord, "spec">): string[] =>
  spec.mounts.flatMap((mount) => (mount.type === "volume" ? [mount.name] : []));

const portsOf = ({ spec }: ServiceRecord): SurveyedService["ports"] => [
  ...spec.ports.map(({ protocol, published }) => ({ protocol, port: published })),
  ...(spec.database === null || spec.database.exposedPort === 0
    ? []
    : [{ protocol: "tcp" as const, port: spec.database.exposedPort }]),
];

/**
 * What a project has on this server, or one service of it, and what stands in the way of a move. Changes
 * nothing.
 */
export async function surveyProject(
  deps: AppDeps,
  { project, service }: { project: string; service?: string | undefined },
  ctx: MoveContext,
): Promise<Survey> {
  const { db } = deps;
  const blockers: MoveBlocker[] = [];
  const warnings: MoveWarning[] = [];
  const live = await readLiveState(deps);
  const active = indexActiveActions(deps);
  const linked = new Set(
    listLinkedApps(db)
      .filter(({ projectName }) => projectName === project)
      .map(({ serviceName }) => serviceName),
  );
  const busy = underWay(db, project);
  if (busy !== null) {
    blockers.push({
      code: "busy",
      service: null,
      message: `Something is under way in ${project} (${busy}). Wait until it has ended.`,
      params: { action: busy },
    });
  }

  const brought = (await listCertificates(deps)).filter(({ imported }) => imported);
  const services: SurveyedService[] = [];
  let exports = 0;
  const asked = listServiceRecords(db, project).filter(
    ({ name }) => service === undefined || name === service,
  );
  for (const record of asked.sort(byDependency)) {
    ctx.signal.throwIfAborted();
    const { name, spec } = record;
    const target = targetOf({ project, service: name });
    const block = (code: MoveBlocker["code"], message: string, params: Record<string, string> = {}) =>
      blockers.push({ code, service: name, message, params });
    const warn = (code: MoveWarning["code"], message: string, params: Record<string, string> = {}) =>
      warnings.push({ code, service: name, message, params });

    if (spec.compose !== null) {
      block("compose", `${name} is a Compose stack, and a stack can't be moved.`);
      continue;
    }
    if (spec.box !== null) {
      block("box", `${name} is a box, and a box can't be moved.`);
      continue;
    }
    if (linked.has(name) || spec.studio !== null) {
      block("studio", `${name} belongs to an app of the Studio, which works on this server only.`);
    }
    if (reachesServer(record) || (await anyTaskReachesServer(deps, target))) {
      block("reaches_server", `${name} was given a path of its server or rights over it.`);
    }
    const { status } = summarize(deps, record, live, active);
    const rotating = spec.database !== null && spec.database.rotation !== null;
    if ((status !== "running" && status !== "stopped" && status !== "undeployed") || rotating) {
      block("unsettled", `${name} has to be running or stopped first. It is ${status}.`, { status });
    }
    // Only this server knows what is left to put back, and has the copies for it.
    if (findUnresolvedRestore(db, project, name) !== undefined) {
      block(
        "restore_unresolved",
        `A restore of ${name} did not finish cleanly, and the state of its data is unknown. Settle it first, among its backups.`,
      );
    }
    const undoing = halfWayWith(deps, record);
    if (undoing !== null && !blockers.some(({ params }) => params.undoing === undoing)) {
      block(
        "undo_unfinished",
        `The last checked deployment of ${undoing} was being undone, and that did not get to its end. Undo it again first, to finish.`,
        { undoing },
      );
    }
    const running = status === "running";

    let exported = false;
    if (isDatabaseRecord(record)) {
      const exportable = backupOpsFor(record.spec.database.engine) !== null;
      const isDown = !running && exportable && (await databaseStateOf(deps, record)) === "down";
      exported = exportable && (running || isDown);
      if (isDown) {
        warn(
          "database_down",
          `${name} is not running. It is started for as long as its data is read, where nothing can reach it, and is not running on the other server either.`,
        );
      }
      if (status !== "undeployed" && !exportable) {
        warn("starts_empty", `${name} has no export, so it starts empty on the other server.`, {
          engine: record.spec.database.engine,
        });
      }
      if (Object.keys(record.spec.database.companions).length > 0) {
        warn("web_tools", `The web tools of ${name} don't come along. Open them again there.`);
      }
    }

    // Not worth stopping for: the engine is asked again when its data is exported.
    const dataBytes =
      exported && running ? ((await instanceBytes(deps, target, ctx.signal).catch(() => null)) ?? 0) : 0;
    exports += dataBytes * PLAIN_SPACE_RATIO;

    const volumes: SurveyedService["volumes"] = [];
    for (const volume of volumesOf(record)) {
      const directory = volumeDirectory(deps, target, volume);
      if (!(await exists(directory))) {
        // There is nothing to copy, and the other server has to have nothing under its name either.
        volumes.push({ name: volume, bytes: 0 });
        continue;
      }
      const [bytes, refused] = await Promise.all([
        directoryBytes(directory, ctx.signal),
        findRefusedEntry(directory, ctx.signal),
      ]);
      volumes.push({ name: volume, bytes });
      if (refused !== null) {
        block(
          "volume_entry",
          `The volume ${volume} of ${name} can't be copied: ${refused.message} (${refused.path})`,
          { volume, path: refused.path },
        );
      }
    }

    if (running && spec.source !== null && spec.source.type !== "image" && spec.mailbox === null) {
      warn("rebuilt", `${name} is built again on the other server, from what runs now.`);
    }
    if (running && hasPendingChanges(deps, target, record)) {
      warn("pending_changes", `${name} has saved changes that were never deployed. They will be in force.`);
    }
    const domains = listDomainRows(db, target);
    const named = domains.filter(
      ({ middlewares, certificateResolver }) => middlewares.length > 0 || certificateResolver !== null,
    );
    for (const { host } of named) {
      warn(
        "proxy_settings",
        `${host} uses settings of this server's proxy, which the other one has to know.`,
        {
          host,
        },
      );
    }

    const secured = domains.filter(
      ({ https, host, wildcard }) => https && brought.some((one) => certificateCovers(one, host, wildcard)),
    );
    for (const host of new Set(secured.map((domain) => domain.host))) {
      warn(
        "imported_certificate",
        `The certificate imported for ${host} stays on this server. Import it on the other one too, before ${host} leads there.`,
        { host },
      );
    }

    const destinations = new Map<string, SurveyedService["destinations"][number]>();
    for (const { storageProviderId } of listConfigs(db, project, name)) {
      const row = storageProviderId === null ? undefined : findProviderRow(db, storageProviderId);
      if (row !== undefined) {
        destinations.set(row.id, { id: row.id, name: row.name });
      }
    }
    services.push({
      name,
      type: record.type,
      running,
      volumes,
      exported,
      dataBytes,
      addresses: domains.map(({ host, path, wildcard }) => ({ host, path, wildcard })),
      ports: portsOf(record),
      github: spec.source?.type === "github",
      destinations: [...destinations.values()],
    });
  }
  const needed = Math.ceil(exports) + SPACE_MARGIN_BYTES;
  // Nobody can ask one that is down how much it holds. Without the room that any export is refused for, it is
  // said here, and not once the sites are stopped.
  const free = services.some(({ exported }) => exported)
    ? await freeBytes(deps.config.dataDir).catch(() => null)
    : null;
  if (free !== null && free < needed) {
    blockers.push({
      code: "disk_here",
      service: null,
      message: `The server it leaves has ${humanSize(free)} free, and exporting its databases takes ${humanSize(needed)}.`,
      params: { needed: String(needed), free: String(free) },
    });
  }
  return {
    architecture: await emulatorsOf(deps).own(),
    purpose: readProtection(db).purpose,
    blockers,
    warnings,
    services,
  };
}

/** How long a registry is waited for. A plan is read by somebody, and says what it could not find out. */
const REGISTRY_TIMEOUT_MS = 10_000;

/** Which processors the images of some services are published for. Those built from code are left out. */
export async function readPlatforms(
  deps: AppDeps,
  { project, services }: { project: string; services: string[] },
  { signal }: MoveContext,
): Promise<PublishedImages> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(REGISTRY_TIMEOUT_MS)]);
  const found = await Promise.all(
    services.map(async (service) => {
      const record = findService(deps.db, project, service);
      const source = record?.spec.source ?? null;
      if (source?.type !== "image") {
        return [];
      }
      const asked = record?.deployed?.digest ?? source.image;
      const platforms = await deps.docker
        .publishedPlatforms(asked, {
          registryAuth: registryAuthFor(deps, { projectName: project }, source, asked),
          signal: limit,
        })
        .catch(() => null);
      signal.throwIfAborted();
      return [{ service, platforms }];
    }),
  );
  return { images: found.flat() };
}

/** Refuses while anything of the project is under way here. Nothing new starts by then: it is held. */
export async function assertQuiet(deps: AppDeps, { project }: About): Promise<Record<string, never>> {
  const busy = underWay(deps.db, project);
  if (busy !== null) {
    throw conflict(
      "move_busy",
      `Something is under way in ${project} (${busy}). Try again once it has ended.`,
      undefined,
      { project, action: busy },
    );
  }
  return {};
}

/** Everything the other server needs to make these services its own, their secrets opened for it. */
export async function packProject(
  deps: AppDeps,
  { project, services }: AboutServices,
): Promise<PackedProject> {
  const { db } = deps;
  const packed: PackedProject["services"] = [];
  const stays = (service: string) => !services.some(({ name }) => name === service);
  const installs = new Set<string>();
  for (const { id, name, running } of services) {
    const target = targetOf({ project, service: name });
    const record = requireMoving(deps, project, { id, name });
    const { spec, deployed } = record;
    const volumes: PackedProject["services"][number]["volumes"] = [];
    for (const volume of volumesOf(record)) {
      if (await exists(volumeDirectory(deps, target, volume))) {
        volumes.push({ name: volume, bytes: 0 });
      }
    }
    if (spec.template !== null) {
      installs.add(spec.template.installId);
    }
    const settings = {
      ...spec,
      // Each has an address and a password of its own here, and is one click away over there.
      database: spec.database === null ? null : { ...spec.database, companions: {} },
    };
    packed.push({
      id,
      name,
      type: record.type,
      createdAt: record.createdAt,
      running,
      version: {
        image: deployed?.image ?? null,
        digest: deployed?.digest ?? null,
        commit: deployed?.commit ?? null,
      },
      spec: openSecrets(deps, rememberDatabases(deps, project, settings, stays)),
      domains: listDomainRows(db, target),
      backups: listConfigs(db, project, name),
      exceptions: listExceptions(db, target),
      tests:
        db
          .select()
          .from(siteTestSettings)
          .where(and(eq(siteTestSettings.projectName, project), eq(siteTestSettings.serviceName, name)))
          .get() ?? null,
      checked:
        db
          .select()
          .from(checkedDeploySettings)
          .where(
            and(eq(checkedDeploySettings.projectName, project), eq(checkedDeploySettings.serviceName, name)),
          )
          .get() ?? null,
      fileSources: listFileSources(db, target).map((row) =>
        openSecrets(deps, { ...row, createdAt: row.createdAt.toISOString() }),
      ),
      volumes,
      database: spec.database !== null,
      exported:
        isDatabaseRecord(record) &&
        backupOpsFor(record.spec.database.engine) !== null &&
        (running || (await databaseStateOf(deps, record)) === "down"),
      uploaded: spec.source?.type === "upload" && (await exists(uploadedArchive(deps, target))),
    });
  }
  return {
    services: packed,
    installs: db
      .select()
      .from(templateInstalls)
      .where(eq(templateInstalls.projectName, project))
      .all()
      .filter(({ id }) => installs.has(id)),
  };
}

/** The row of a service that moves. One made since under the same name is not it. */
function requireMoving(
  deps: Pick<AppDeps, "db">,
  project: string,
  { id, name }: { id: string; name: string },
): ServiceRecord {
  const record = findService(deps.db, project, name);
  if (record === undefined || record.id !== id) {
    throw new Error(`${project}/${name} is not on this server any more.`);
  }
  return record;
}

/** Whether Docker is to run anything for a service, whatever its settings say it should. */
const hasTasks = async (deps: AppDeps, target: ServiceTarget): Promise<boolean> =>
  ((await inspectOwnedService(deps, target))?.spec.Mode?.Replicated?.Replicas ?? 0) > 0;

export async function stopServices(
  deps: AppDeps,
  { move, project, services }: AboutServices,
  ctx: MoveContext,
): Promise<Record<string, never>> {
  for (const entry of services) {
    requireMoving(deps, project, entry);
  }
  await allTogether(services, ctx, async ({ name, running }, own) => {
    const target = targetOf({ project, service: name });
    if (running && (await hasTasks(deps, target))) {
      own.log(`${name}: stopping`);
      await runStop(deps, target, asAction(own, move));
    }
  });
  return {};
}

/** How often Docker is asked for something in a row. */
const ATTEMPTS = 3;

/**
 * Has Docker do something to a service, and asks again for what it refused: two changes at once get in each
 * other's way, and it can be short of something for a moment. One it did, and after which the service doesn't
 * come up, is no better for being asked again. What was not possible goes to where it belongs.
 */
async function insist(
  deps: AppDeps,
  { name, steady }: { name: string; steady: boolean },
  ctx: MoveContext,
  { isDone, work }: { isDone: () => Promise<boolean>; work: () => Promise<void> },
): Promise<StartedAgain> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      if (!(await isDone())) {
        await work();
      }
      return { failed: [], waiting: [] };
    } catch (error) {
      ctx.signal.throwIfAborted();
      const reason = error instanceof Error ? error.message : String(error);
      // A rule of this server's says the same however often it is asked.
      if (error instanceof AppError || (await isDone().catch(() => false))) {
        if (!steady) {
          ctx.log(`${name} did not run as it should before either: ${reason}`);
        }
        return { failed: steady ? [`${name}: ${reason}`] : [], waiting: [] };
      }
      if (attempt === ATTEMPTS) {
        return { failed: [], waiting: [{ service: name, reason }] };
      }
      await sleep(deps.rollout.pollMs, undefined, { signal: ctx.signal });
    }
  }
}

const together = (parts: readonly StartedAgain[]): StartedAgain => ({
  failed: parts.flatMap(({ failed }) => failed),
  waiting: parts.flatMap(({ waiting }) => waiting),
});

/**
 * Starts what ran before and doesn't any more: databases first, and last what did not run as it should, which
 * the others would only wait for.
 */
async function startAgain(
  deps: AppDeps,
  { move, project, services }: AboutServices,
  ctx: MoveContext,
): Promise<StartedAgain> {
  const known = new Map(services.filter(({ running }) => running).map((entry) => [entry.id, entry]));
  const waiting = listServiceRecords(deps.db, project)
    .sort(byDependency)
    .flatMap(({ id }) => known.get(id ?? "") ?? [])
    .sort((a, b) => Number(b.steady) - Number(a.steady));
  const parts: StartedAgain[] = [];
  for (const entry of waiting) {
    const target = targetOf({ project, service: entry.name });
    const start = {
      isDone: () => hasTasks(deps, target),
      work: async () => {
        ctx.log(`${entry.name}: starting again`);
        await runStart(deps, target, asAction(ctx, move));
      },
    };
    parts.push(await insist(deps, entry, ctx, start));
  }
  return together(parts);
}

/** Puts these services back to work where they were, within reach of what they work with. */
export async function resumeServices(
  deps: AppDeps,
  about: AboutServices,
  ctx: MoveContext,
): Promise<StartedAgain> {
  // The exports go first: room may be the very thing that Docker is short of.
  await clearWorkFolder(deps, about.move).catch(() => {});
  const parts: StartedAgain[] = [];
  for (const entry of about.services) {
    if (findService(deps.db, about.project, entry.name)?.id === entry.id) {
      const target = targetOf({ project: about.project, service: entry.name });
      // A database that is down runs while it is exported, and may have been left at that.
      const isLeftUp = async () => !entry.running && (await hasTasks(deps, target));
      const back = {
        isDone: async () => !(await isShutOff(deps, target)) && !(await isLeftUp()),
        work: async () => {
          if (await isLeftUp()) {
            await runStop(deps, target, asAction(ctx, about.move));
          }
          await letBackIn(deps, target, ctx);
        },
      };
      parts.push(await insist(deps, entry, ctx, back));
    }
  }
  parts.push(await startAgain(deps, about, ctx));
  await clearWorkFolder(deps, about.move);
  return together(parts);
}

/** Starts apps again that were only stopped for what they call: it is within their reach by now. */
export const wakeServices = (deps: AppDeps, about: AboutServices, ctx: MoveContext): Promise<StartedAgain> =>
  startAgain(deps, about, ctx);

/**
 * Notes, for the services that stay, what the databases that leave are to them: an address and a password
 * they take from the panel, which only ever looks for a database on their own server.
 */
function noteDatabases(deps: AppDeps, project: string, leaving: ReadonlySet<string>): void {
  const isLeaving = (service: string) => leaving.has(service);
  for (const { name, spec } of listServiceRecords(deps.db, project)) {
    if (
      !isLeaving(name) &&
      Object.values(spec.references.databases).some(({ service }) => isLeaving(service))
    ) {
      const noted = rememberDatabases(deps, project, spec, isLeaving);
      saveServiceSpec(deps.db, project, name, noted, new Date(deps.now()));
    }
  }
}

/**
 * Lets go of services that run on the other server by now. Their volumes stay here, kept like those of a
 * destroyed service, until somebody deletes them.
 */
export async function releaseServices(
  deps: AppDeps,
  { move, project, services }: AboutServices,
  ctx: MoveContext,
): Promise<Record<string, never>> {
  const left = services.filter(({ id, name }) => findService(deps.db, project, name)?.id === id);
  noteDatabases(deps, project, new Set(left.map(({ name }) => name)));
  for (const { name } of left) {
    ctx.log(`${name}: removing what is left of it here`);
    await removeServiceEverywhere(deps, targetOf({ project, service: name }), (line) => ctx.log(line), {
      leaving: { removeRoutes: () => removeRoutes(deps, project, name) },
    });
  }
  await clearWorkFolder(deps, move);
  return {};
}

/**
 * The routes that led to a service here. On the panel's server its file may already hold the ones that
 * pass its visitors on to the other, under the same name, and what was exempted for it still applies.
 */
export async function removeRoutes(deps: AppDeps, project: string, service: string): Promise<void> {
  if (deps.config.link !== null) {
    await deps.proxy.removeService(project, service);
    return;
  }
  await deps.proxy.discardWhen(serviceFileName(project, service), (config) => !isRelayConfig(config));
}
