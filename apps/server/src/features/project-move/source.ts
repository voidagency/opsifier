import { type MoveBlocker, type MoveWarning, moveActionType } from "@opsifier/contract";
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { actions, siteTestSettings, templateInstalls } from "../../core/db/schema";
import { conflict } from "../../core/errors";
import { serviceFileName } from "../../core/proxy";
import { findRefusedEntry } from "../backups/archive";
import { backupOpsFor } from "../backups/engines";
import { listConfigs } from "../backups/repo";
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
import { listExceptions } from "../security-watch/repo";
import { readProtection } from "../server-purpose/repo";
import { listDomainRows } from "../service-tabs/domains/service";
import { uploadedArchive } from "../service-tabs/source/build/pipeline";
import { hasPendingChanges } from "../services/applied";
import { removeServiceEverywhere, runStart, runStop } from "../services/lifecycle";
import { anyTaskReachesServer, reachesServer } from "../services/reach";
import { findService, listServiceRecords, type ServiceRecord } from "../services/repo";
import { indexActiveActions, readLiveState, summarize } from "../services/status";
import { isRelayConfig } from "../site-relay/panel";
import { findProviderRow } from "../storage-providers/repo";
import { listLinkedApps } from "../studio/repo";
import { allTogether, asAction, type MoveContext } from "./context";
import { clearWorkFolder, exists, targetOf } from "./files";
import { openSecrets } from "./secrets";
import type { About, AboutServices, PackedProject, Survey, SurveyedService } from "./wire";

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

const volumesOf = ({ spec }: ServiceRecord): string[] =>
  spec.mounts.flatMap((mount) => (mount.type === "volume" ? [mount.name] : []));

const portsOf = ({ spec }: ServiceRecord): SurveyedService["ports"] => [
  ...spec.ports.map(({ protocol, published }) => ({ protocol, port: published })),
  ...(spec.database === null || spec.database.exposedPort === 0
    ? []
    : [{ protocol: "tcp" as const, port: spec.database.exposedPort }]),
];

/** What a project has on this server, and what of it stands in the way of a move. Changes nothing. */
export async function surveyProject(
  deps: AppDeps,
  { project }: { project: string },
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
  for (const record of listServiceRecords(db, project).sort(byDependency)) {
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
    if (linked.has(name)) {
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
    const running = status === "running";

    let exported = false;
    if (isDatabaseRecord(record)) {
      const exportable = backupOpsFor(record.spec.database.engine) !== null;
      exported = running && exportable;
      if (status === "stopped" && exportable) {
        block("database_stopped", `${name} is stopped, so its data can't be read. Start it first.`);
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
    const dataBytes = exported ? ((await instanceBytes(deps, target, ctx.signal).catch(() => null)) ?? 0) : 0;
    exports += dataBytes * PLAIN_SPACE_RATIO;

    const volumes: SurveyedService["volumes"] = [];
    for (const volume of volumesOf(record)) {
      const directory = volumeDirectory(deps, target, volume);
      if (!(await exists(directory))) {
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

    if (running && spec.source !== null && spec.source.type !== "image") {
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
  const free = exports === 0 ? null : await freeBytes(deps.config.dataDir).catch(() => null);
  if (free !== null && free < needed) {
    blockers.push({
      code: "disk_here",
      service: null,
      message: `The server it leaves has ${humanSize(free)} free, and exporting its databases takes ${humanSize(needed)}.`,
      params: { needed: String(needed), free: String(free) },
    });
  }
  return {
    architecture: process.arch,
    purpose: readProtection(db).purpose,
    blockers,
    warnings,
    services,
  };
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
      spec: openSecrets(deps, {
        ...spec,
        // Each has an address and a password of its own here, and is one click away over there.
        database: spec.database === null ? null : { ...spec.database, companions: {} },
      }),
      domains: listDomainRows(db, target),
      backups: listConfigs(db, project, name),
      exceptions: listExceptions(db, target),
      tests:
        db
          .select()
          .from(siteTestSettings)
          .where(and(eq(siteTestSettings.projectName, project), eq(siteTestSettings.serviceName, name)))
          .get() ?? null,
      volumes,
      database: spec.database !== null,
      exported: running && isDatabaseRecord(record) && backupOpsFor(record.spec.database.engine) !== null,
      uploaded: spec.source?.type === "upload" && (await exists(uploadedArchive(deps, target))),
    });
  }
  return {
    services: packed,
    installs: db.select().from(templateInstalls).where(eq(templateInstalls.projectName, project)).all(),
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

/** Whether Docker runs anything for a service, whatever its settings say it should. */
async function hasTasks(deps: AppDeps, record: ServiceRecord): Promise<boolean> {
  const { status } = summarize(deps, record, await readLiveState(deps), indexActiveActions(deps));
  return status !== "stopped" && status !== "undeployed";
}

export async function stopServices(
  deps: AppDeps,
  { move, project, services }: AboutServices,
  ctx: MoveContext,
): Promise<Record<string, never>> {
  const records = services.map((entry) => ({ entry, record: requireMoving(deps, project, entry) }));
  await allTogether(records, ctx, async ({ entry, record }, own) => {
    if (entry.running && (await hasTasks(deps, record))) {
      own.log(`${entry.name}: stopping`);
      await runStop(deps, targetOf({ project, service: entry.name }), asAction(own, move));
    }
  });
  return {};
}

/**
 * Puts these services back to work where they were, databases first. One that can't start is named at the
 * end: the others are not kept waiting for it.
 */
export async function resumeServices(
  deps: AppDeps,
  { move, project, services }: AboutServices,
  ctx: MoveContext,
): Promise<Record<string, never>> {
  const failed: string[] = [];
  const running = services.filter((entry) => entry.running);
  for (const record of listServiceRecords(deps.db, project).sort(byDependency)) {
    if (!running.some(({ id }) => id === record.id) || (await hasTasks(deps, record))) {
      continue;
    }
    ctx.log(`${record.name}: starting again`);
    try {
      await runStart(deps, targetOf({ project, service: record.name }), asAction(ctx, move));
    } catch (error) {
      failed.push(`${record.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await clearWorkFolder(deps, move);
  if (failed.length > 0) {
    throw new Error(`Not everything could be started again. ${failed.join(" ")}`);
  }
  return {};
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
  for (const { id, name } of services) {
    if (findService(deps.db, project, name)?.id !== id) {
      continue;
    }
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
