import { mkdir } from "node:fs/promises";
import {
  type DuplicateDataMode,
  type DuplicateProjectFields,
  duplicateActionType,
  type ProjectSummary,
} from "@opsifier/contract";
import type { ActionContext, ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { AppError, conflict } from "../../core/errors";
import { requireHostAccess } from "../access/guard";
import type { Access } from "../access/rules";
import { findAction } from "../actions/repo";
import { backupOpsFor } from "../backups/engines";
import { hasRunningTask } from "../backups/service";
import { isDatabaseRecord, pickVolumeName } from "../databases/service";
import { listNodeServices } from "../nodes/directory";
import { assertTakesNew } from "../nodes/panel-server";
import { deleteProject, findProject, updateProjectEnv } from "../projects/repo";
import { createProject } from "../projects/service";
import { openToCopy, openToSource } from "../registry/projects/copied-project";
import { newStoredRegistry } from "../registry/service";
import { copyCheckedSettings } from "../service-tabs/checked-deploys/repo";
import { type DomainRow, mainDomain } from "../service-tabs/domains/repo";
import { assignDefaultDomain, type DomainTreatment, listDomainRows } from "../service-tabs/domains/service";
import { saveSchedule } from "../service-tabs/scripts/repo";
import { nextRunOf } from "../service-tabs/scripts/schedule";
import { copyTestSettings } from "../service-tabs/site-tests/repo";
import { formerNames, networkNames } from "../services/compile/names";
import { enqueueDeploy } from "../services/lifecycle";
import { assertNameFreeInDocker } from "../services/ownership";
import { reachesServer } from "../services/reach";
import { insertService, listServiceRecords, type ServiceRecord } from "../services/repo";
import {
  assertAddressFree,
  assertNameFits,
  requireProject,
  type ServiceTarget,
  serviceDir,
} from "../services/service";
import { indexActiveActions, readLiveState, summarize } from "../services/status";
import { assertSettled, copyDatabase, copyUploadedArchive, copyVolume } from "./copy";
import { copyMemberships } from "./repo";
import { copiedSpec, type OwnParts, publishesPorts } from "./spec";

/** One service of the copy, and what it takes from the source. */
interface PlannedService {
  name: string;
  /** Volumes whose files are copied. */
  volumes: string[];
  /** Whether the database server's data is exported and loaded into the copy. */
  database: boolean;
  /** Whether it was built from an uploaded archive, which the copy needs too. */
  upload: boolean;
  /** Whether it ran in the source, so that the copy runs too. */
  deploy: boolean;
  /** Notes for the log, about what the copy does not take. */
  notes: string[];
}

interface DuplicatePlan {
  source: string;
  copy: string;
  data: DuplicateDataMode;
  deploy: boolean;
  /** Databases first, since what connects to them comes after. */
  services: PlannedService[];
  /** What the project has on nodes, in words: none of it comes along. */
  leftOut: string[];
  /** What a registry of the panel opens to the copy as it does to the source, in words. */
  opened: string[];
}

/** A source that was never deployed, or that was stopped, stays that way in the copy. */
const IDLE = new Set(["undeployed", "stopped"]);

const targetOf = (projectName: string, serviceName: string): ServiceTarget => ({ projectName, serviceName });

function databaseNotRunning(service: string): AppError {
  return new AppError(
    409,
    "database_not_running",
    `${service} is not running, so its data can't be read. Start it, or copy the configuration only.`,
    undefined,
    undefined,
    { service },
  );
}

/** What the copy of one service takes, and what it leaves out. */
function planService(record: ServiceRecord, data: DuplicateDataMode, running: boolean): PlannedService {
  const { spec } = record;
  const notes: string[] = [];
  if (publishesPorts(spec)) {
    notes.push(`${record.name}: its published ports stay with the source, so the copy publishes none`);
  }
  const copyData = data === "copy";
  // Files read while a registry writes them would not make one, and nothing pulls from the copy yet.
  const volumes =
    copyData && spec.registry === null
      ? spec.mounts.flatMap((mount) => (mount.type === "volume" ? [mount.name] : []))
      : [];
  if (spec.registry !== null) {
    notes.push(
      `${record.name}: its images and its accesses stay with the source, so the copy starts empty and closed. What pulls from the source goes on doing so`,
    );
  }
  let database = false;
  if (isDatabaseRecord(record) && copyData) {
    database = backupOpsFor(record.spec.database.engine) !== null;
    if (!database) {
      notes.push(`${record.name}: this engine has no export, so the copy's server starts empty`);
    }
  }
  if (spec.compose !== null && copyData) {
    notes.push(`${record.name}: the volumes of a Compose stack are not copied, so the copy's start empty`);
  }
  return {
    name: record.name,
    volumes,
    database,
    upload: spec.source?.type === "upload",
    deploy: running,
    notes,
  };
}

/** Dependencies first: a database comes before anything that connects to it. */
const byDependency = (a: ServiceRecord, b: ServiceRecord): number =>
  Number(!isDatabaseRecord(a)) - Number(!isDatabaseRecord(b));

/**
 * The copy's services keep answering to the source's names, and `shop` + `a-b` is also what `shop-a` +
 * `b` is called. Two of them can't share an address, so such a name for the copy is refused.
 */
function assertNamesApart(copy: string, records: readonly ServiceRecord[]): void {
  const taken = records.some((record) => {
    const former = formerNames([
      ...record.spec.copyOf,
      { project: record.projectName, service: record.name },
    ]);
    return records.some(
      (other) =>
        other !== record &&
        [...networkNames(copy, other.name), other.name].some((name) => former.includes(name)),
    );
  });
  if (taken) {
    throw conflict(
      "address_taken",
      "This name can't be used: two services of the copy would answer to the same one.",
      { name: "Two services of the copy would answer to the same name" },
    );
  }
}

/**
 * Checks everything that can be checked before anything is made: the copy's names on this panel and
 * on Docker, and that each database to read is running. Read only.
 */
async function assertCopyPossible(
  deps: AppDeps,
  copy: string,
  records: readonly ServiceRecord[],
  data: DuplicateDataMode,
): Promise<void> {
  for (const record of records) {
    assertNameFits(copy, record.name);
    assertAddressFree(deps, targetOf(copy, record.name));
  }
  assertNamesApart(copy, records);
  for (const record of records) {
    await assertNameFreeInDocker(deps, targetOf(copy, record.name));
  }
  if (data !== "copy") {
    return;
  }
  for (const record of records) {
    if (!isDatabaseRecord(record) || backupOpsFor(record.spec.database.engine) === null) {
      continue;
    }
    const target = targetOf(record.projectName, record.name);
    if (!(await hasRunningTask(deps, target))) {
      throw databaseNotRunning(record.name);
    }
    assertSettled(deps, target);
  }
}

/**
 * The copy's requests are treated as the source's: its middlewares may be what keeps people out, and
 * the certificate of an HTTPS upstream goes on naming the source's host.
 */
const treatmentOf = (domain: DomainRow): DomainTreatment => ({
  destinationProtocol: domain.destinationProtocol,
  destinationPath: domain.destinationPath,
  upstreamServerName:
    domain.upstreamServerName ??
    (domain.destinationProtocol === "https" && !domain.wildcard ? domain.host : null),
  upstreamCa: domain.upstreamCa,
  middlewares: domain.middlewares,
});

/** Writes the copy's rows: its variables, members, services, a domain for each that had one, schedules. */
function writeCopy(
  deps: AppDeps,
  sourceName: string,
  copy: string,
  services: ReadonlyArray<{ record: ServiceRecord; own: OwnParts }>,
  unattended: boolean,
): void {
  const source = requireProject(deps, sourceName);
  const now = new Date(deps.now());
  deps.db.transaction((tx) => {
    updateProjectEnv(tx, copy, source.sealedEnv, source.sealedRetired, now);
    copyMemberships(tx, sourceName, copy, now);
    for (const { record, own } of services) {
      const target = targetOf(copy, record.name);
      const spec = copiedSpec(record, own);
      // A scenario authorizes only the steps in its plan. Never inherit scheduled or deployment jobs.
      if (unattended) {
        spec.stopped = true;
        spec.scripts = [];
      }
      insertService(tx, copy, record.name, record.type, spec, now);
      if (!unattended) {
        copyTestSettings(tx, targetOf(sourceName, record.name), target);
        copyCheckedSettings(tx, targetOf(sourceName, record.name), target);
      }
      const primary = mainDomain(listDomainRows(tx, targetOf(sourceName, record.name)));
      if (primary !== undefined) {
        // Hosts are unique on the server, so the copy gets a default one of its own.
        assignDefaultDomain(deps, tx, target, now, {
          port: primary.port,
          https: primary.https,
          composeService: primary.composeService,
          route: treatmentOf(primary),
        });
      }
      for (const script of spec.scripts) {
        const next = script.schedule === null ? null : nextRunOf(script.schedule, deps.now());
        if (next !== null) {
          saveSchedule(tx, target, script.name, new Date(next));
        }
      }
    }
  });
}

/**
 * Makes a new project with the source's settings and services, then copies their data and deploys
 * them in an Action. Everything that can be refused is refused before the project is made. A source
 * that reaches the server can only be copied by someone allowed to give a service that access. What is open
 * to the source in a registry of the panel is opened to the copy, which could not run without.
 */
export async function duplicateProject(
  deps: AppDeps,
  sourceName: string,
  request: DuplicateProjectFields,
  access: Access | null,
  actorEmail: string | undefined,
): Promise<ActionRow> {
  requireProject(deps, sourceName);
  assertTakesNew(deps, null);
  // Said first: every other check would only find the same name in use.
  if (findProject(deps.db, request.name) !== undefined) {
    throw conflict("project_exists", "A project with this name already exists.", {
      name: "This name is taken",
    });
  }
  const records = listServiceRecords(deps.db, sourceName).sort(byDependency);
  if (records.some(reachesServer)) {
    if (!access) throw conflict("unsafe_copy", "Unattended copies cannot reach the server.");
    requireHostAccess(access);
  }
  await assertCopyPossible(deps, request.name, records, request.data);
  const open = await openToSource(deps, sourceName, access);

  const services: Array<{ record: ServiceRecord; own: OwnParts }> = [];
  for (const record of records) {
    const isDatabase = isDatabaseRecord(record);
    services.push({
      record,
      own: {
        databaseVolume: isDatabase ? await pickVolumeName(deps, request.name, record.name) : null,
        registry: record.spec.registry === null ? null : await newStoredRegistry(deps),
      },
    });
  }
  const live = await readLiveState(deps);
  const active = indexActiveActions(deps);
  const plan: DuplicatePlan = {
    source: sourceName,
    copy: request.name,
    data: request.data,
    deploy: request.deploy,
    services: records.map((record) =>
      planService(record, request.data, !IDLE.has(summarize(deps, record, live, active).status)),
    ),
    leftOut: listNodeServices(deps.db, { project: sourceName }).map(
      ({ name, nodeName }) => `${name} is on ${nodeName}, and is not copied`,
    ),
    opened: [],
  };

  const created: ProjectSummary = await createProject(
    deps,
    { name: request.name, expiry: request.expiry },
    actorEmail,
  );
  try {
    writeCopy(deps, sourceName, created.name, services, access === null);
    for (const record of records) {
      await mkdir(serviceDir(deps, created.name, record.name), { recursive: true, mode: 0o700 });
    }
    plan.opened = await openToCopy(deps, open, created.name, actorEmail);
  } catch (error) {
    deleteProject(deps.db, created.name);
    throw error;
  }

  return deps.actions.enqueue({
    type: duplicateActionType,
    title: `Duplicate ${sourceName} as ${created.name}`,
    projectName: created.name,
    actorEmail,
    run: (ctx) => runDuplicate(deps, plan, actorEmail, ctx),
  });
}

const FINISHED = new Set(["succeeded", "failed", "cancelled", "uncertain"]);

/** Resolves once the Action is over, however it ended. */
function waitForAction(deps: AppDeps, id: string, signal: AbortSignal): Promise<ActionRow> {
  return new Promise((resolve, reject) => {
    const settle = (row: ActionRow) => {
      unsubscribe();
      signal.removeEventListener("abort", abort);
      resolve(row);
    };
    const unsubscribe = deps.actions.onFinished((row) => {
      if (row.id === id) {
        settle(row);
      }
    });
    const abort = () => {
      unsubscribe();
      reject(signal.reason ?? new Error("Cancelled."));
    };
    signal.addEventListener("abort", abort, { once: true });
    const now = findAction(deps.db, id);
    if (now !== undefined && FINISHED.has(now.status)) {
      settle(now);
    }
  });
}

const outcomeOf = (row: ActionRow): string =>
  row.status === "failed" ? (row.error ?? "it failed") : `it ended ${row.status}`;

/**
 * Each service's data goes in through an Action of its own on that service, so that nothing else runs
 * on it meanwhile, a deploy started by hand included. Nothing is deployed until all of it is in.
 */
async function runDuplicate(
  deps: AppDeps,
  plan: DuplicatePlan,
  actorEmail: string | undefined,
  ctx: ActionContext,
): Promise<void> {
  ctx.log(`Copying ${plan.source} into ${plan.copy}`);
  for (const note of [
    ...plan.leftOut,
    ...plan.opened,
    ...plan.services.flatMap((service) => service.notes),
  ]) {
    ctx.log(note);
  }
  if (plan.data === "none") {
    ctx.log("Configuration only: the copy's databases and volumes start empty.");
  }

  const carrying = plan.services.filter(
    (service) => service.upload || service.volumes.length > 0 || service.database,
  );
  // Files first, which are quick, then database servers.
  const ordered = [
    ...carrying.filter((service) => !service.database),
    ...carrying.filter((service) => service.database),
  ];
  for (const service of ordered) {
    ctx.phase(service.database ? "copy-databases" : "copy-volumes");
    const from = targetOf(plan.source, service.name);
    const to = targetOf(plan.copy, service.name);
    const row = deps.actions.enqueue({
      type: duplicateActionType,
      title: `Copy the data of ${plan.source}/${service.name}`,
      projectName: plan.copy,
      serviceName: service.name,
      actorEmail,
      run: async (inner) => {
        if (service.upload) {
          await copyUploadedArchive(deps, from, to, inner);
        }
        for (const volume of service.volumes) {
          await copyVolume(deps, from, to, volume, inner);
        }
        if (service.database) {
          await copyDatabase(deps, from, to, inner);
        }
      },
    });
    const finished = await waitForAction(deps, row.id, ctx.signal);
    if (finished.status !== "succeeded") {
      throw new Error(
        `${service.name}: its data could not be copied (${outcomeOf(finished)}), so nothing was deployed. Its own Action has the details.`,
      );
    }
    ctx.log(`${service.name}: data copied`);
  }

  if (!plan.deploy) {
    ctx.log("The copy is ready. Nothing was deployed, as asked.");
    return;
  }
  ctx.phase("deploy-copy");
  for (const service of plan.services) {
    if (!service.deploy) {
      ctx.log(`${service.name} was not running in ${plan.source}, so it is left as it was`);
      continue;
    }
    ctx.log(`Deploying ${service.name}`);
    const row = enqueueDeploy(deps, targetOf(plan.copy, service.name), actorEmail);
    const finished = await waitForAction(deps, row.id, ctx.signal);
    if (finished.status !== "succeeded") {
      throw new Error(`${service.name}: its deployment did not succeed (${outcomeOf(finished)}).`);
    }
    ctx.log(`${service.name} is up`);
  }
  ctx.log(`${plan.copy} is ready`);
}
