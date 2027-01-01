import { mkdir } from "node:fs/promises";
import { type DuplicateDataMode, duplicateActionType } from "@opsifier/contract";
import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { AppError, conflict } from "../../core/errors";
import { findAction } from "../actions/repo";
import { backupOpsFor } from "../backups/engines";
import { volumeDirectory } from "../backups/run";
import { hasRunningTask } from "../backups/service";
import { keepsVolumes, type Mention } from "../compose/inspect";
import { currentContent, inspectStackFile } from "../compose/service";
import { isDatabaseRecord, pickVolumeName } from "../databases/service";
import type { WorkContext } from "../nodes/work";
import { assertCapacityForNewEphemeral } from "../project-expiry/capacity";
import { mentionsOf } from "../projects/isolation";
import { findProject } from "../projects/repo";
import { newStoredRegistry } from "../registry/service";
import { assertFits } from "../sandboxes/fit";
import { copyCheckedSettings } from "../service-tabs/checked-deploys/repo";
import { type DomainRow, mainDomain } from "../service-tabs/domains/repo";
import { assignDefaultDomain, type DomainTreatment, listDomainRows } from "../service-tabs/domains/service";
import { saveSchedule } from "../service-tabs/scripts/repo";
import { nextRunOf } from "../service-tabs/scripts/schedule";
import { copyTestSettings } from "../service-tabs/site-tests/repo";
import { formerNames } from "../services/compile/names";
import { enqueueDeploy } from "../services/lifecycle";
import { assertNameFreeInDocker } from "../services/ownership";
import { reachesServer } from "../services/reach";
import { insertService, listServiceRecords, type ServiceRecord } from "../services/repo";
import {
  assertAddressFree,
  assertHoldsNothing,
  assertNameFits,
  requireProject,
  type ServiceTarget,
  serviceDir,
} from "../services/service";
import { indexActiveActions, readLiveState, summarize } from "../services/status";
import { assertSettled, copyDatabase, copyUploadedArchive, copyVolume } from "./copy";
import { type GivenText, holdsData, namingAddresses, outsideDatabase, outsideStorage } from "./outside";
import { copiedSpec, databasePorts, holdToSandbox, type OwnParts, publishesPorts } from "./spec";
import type {
  AskedData,
  AskedDeployment,
  AskedPlan,
  AskedServices,
  PlannedPart,
  PlannedService,
  Triable,
} from "./wire";

/**
 * What one server does of a copy, for the services of the project that it runs. A copy stays where its
 * original is: the panel has each server make its own part, whether that is this one or a node.
 */

/** A source that was never deployed, or that was stopped, stays that way in the copy. */
const IDLE = new Set(["undeployed", "stopped"]);

/** What is found in a Compose file that takes a path of the server. */
const HOST_PATHS: ReadonlySet<string> = new Set(["host_path", "data_directory"]);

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

/** Names of variables, or paths, for one line of a log. A Compose file can hold anything in place of one. */
function listed(names: readonly string[]): string {
  const shown = names.slice(0, 8).map((name) => name.replace(/\p{Cc}+/gu, " ").slice(0, 80));
  return [...shown, ...(names.length > shown.length ? [`${names.length - shown.length} more`] : [])].join(
    ", ",
  );
}

/** What a service is given, and its copy too. */
interface Given {
  /** What it is told to connect to. */
  mentions: readonly Mention[];
  /** The folders of the server, and the volumes that a stack takes by a name others can have. */
  shared: readonly string[];
  /** The ports of the server that lead to a database it runs. Its copy publishes none. */
  ports: readonly number[];
}

/** The Compose file of a stack. Null for anything else, and for one that has none yet. */
const stackOf = async (deps: AppDeps, { projectName, name, spec }: ServiceRecord): Promise<string | null> =>
  spec.compose === null ? null : currentContent(deps, targetOf(projectName, name), spec.compose);

async function givenTo(deps: AppDeps, record: ServiceRecord): Promise<Given> {
  const { projectName, name, spec } = record;
  const target = targetOf(projectName, name);
  const stack = await stackOf(deps, record);
  const { issues } = stack === null ? { issues: [] } : inspectStackFile(deps, target, stack);
  return {
    mentions: await mentionsOf(deps, target, record),
    shared: [
      ...spec.mounts.flatMap((mount) => (mount.type === "bind" ? [mount.hostPath] : [])),
      ...issues.flatMap(({ code, service, detail }) => {
        if (detail !== null && code === "external_resource") {
          return [service === null ? `the volume ${detail}` : detail];
        }
        return detail !== null && HOST_PATHS.has(code) && /^[/~$]/.test(detail) ? [detail] : [];
      }),
    ].filter(holdsData),
    ports: databasePorts(spec, stack),
  };
}

/** What tells a service of a database that is not one of its project's, whose own are reached by these ports too. */
function toldOfDatabase(
  { spec }: ServiceRecord,
  mentions: readonly Mention[],
  published: readonly number[],
): string | null {
  const texts: GivenText[] = [
    ...spec.mounts.flatMap((mount) =>
      mount.type === "file" ? [{ label: mount.mountPath, text: mount.content }] : [],
    ),
    // One that waits for somebody to run it does nothing by itself.
    ...spec.scripts.flatMap(({ name, script, schedule, runAfterDeploy }) =>
      schedule !== null || runAfterDeploy ? [{ label: `its script ${name}`, text: script }] : [],
    ),
  ];
  return outsideDatabase(mentions, texts, published);
}

/**
 * What would have a service of a copy of `source` work in data that is not the copy's once it is started: the
 * variable or the text that says where it is, or the folder that it is in. Null when nothing does.
 */
export async function leadsOutside(
  deps: AppDeps,
  record: ServiceRecord,
  source: string,
): Promise<string | null> {
  const published: number[] = [];
  for (const other of listServiceRecords(deps.db, source)) {
    published.push(...databasePorts(other.spec, await stackOf(deps, other)));
  }
  if (isDatabaseRecord(record)) {
    return null;
  }
  const { mentions, shared } = await givenTo(deps, record);
  return shared[0] ?? toldOfDatabase(record, mentions, published);
}

/** Whether a service of a copy of `source` would work in data that is not the copy's once it is started. */
export const worksOutside = async (deps: AppDeps, record: ServiceRecord, source: string): Promise<boolean> =>
  (await leadsOutside(deps, record, source)) !== null;

/** A service of the project, and what it is given on this server. */
interface LookedAt {
  record: ServiceRecord;
  given: Given;
  /** What tells it of a database that is not one of the project's. Null for one that nothing tells. */
  outside: string | null;
}

async function lookAtAll(deps: AppDeps, project: string): Promise<LookedAt[]> {
  const all: Array<Omit<LookedAt, "outside">> = [];
  for (const record of listServiceRecords(deps.db, project)) {
    all.push({ record, given: await givenTo(deps, record) });
  }
  // The ports of this server that lead to a database of the project.
  const published = all.flatMap(({ given }) => given.ports);
  return all.map(({ record, given }) => ({
    record,
    given,
    outside: isDatabaseRecord(record) ? null : toldOfDatabase(record, given.mentions, published),
  }));
}

/** Whether the copy of a service would work in data that is not the copy's. A database writes where it is told to. */
const worksElsewhere = ({ record, given: { shared }, outside }: LookedAt): boolean =>
  shared.length > 0 || (!isDatabaseRecord(record) && outside !== null);

const toLooked = (looked: LookedAt) => ({
  name: looked.record.name,
  type: looked.record.type,
  reachesServer: reachesServer(looked.record),
  outside: worksElsewhere(looked),
});

/** Refuses a project that no sandbox can be made of, as this server has it. Read only. */
export async function assertSandboxFit(deps: AppDeps, project: string): Promise<void> {
  assertFits(deps, project, (await lookAtAll(deps, project)).map(toLooked));
}

/** Which services of a project run, as far as this server has them. */
async function runningOf(
  deps: AppDeps,
  records: readonly ServiceRecord[],
): Promise<(record: ServiceRecord) => boolean> {
  const live = await readLiveState(deps);
  const active = indexActiveActions(deps);
  const running = new Set(records.filter((one) => !IDLE.has(summarize(deps, one, live, active).status)));
  return (record) => running.has(record);
}

/**
 * What the copy of a service would work in, or have a hold on, that is not the copy's. A database of the panel's is
 * given its own volume and nothing else, whatever its settings say.
 */
function touchedBy({ record, given: { shared }, outside }: LookedAt): string | null {
  if (isDatabaseRecord(record)) {
    return null;
  }
  if (shared.length > 0) {
    return `it works in ${listed(shared)}, which its copy would share`;
  }
  if (reachesServer(record)) {
    return "it runs with access to the server, and so would its copy";
  }
  return outside === null
    ? null
    : `${listed([outside])} gives it the address of a database that is not in the project`;
}

/** What the copy of a service would start without, though the service has it. */
function lackedBy(stack: string | null, { spec }: ServiceRecord): string | null {
  if (spec.registry !== null) {
    return "its images are not copied, so its copy would start empty";
  }
  return stack !== null && keepsVolumes(stack)
    ? "the volumes of a Compose stack are not copied, so its copy would start empty"
    : null;
}

/** Says of each service here what somebody has to know who would try something on a copy of it. Read only. */
export async function lookForTrial(deps: AppDeps, project: string): Promise<Triable[]> {
  const all = await lookAtAll(deps, project);
  const isRunning = await runningOf(
    deps,
    all.map(({ record }) => record),
  );
  return Promise.all(
    all.map(async (looked) => ({
      name: looked.record.name,
      runs: isRunning(looked.record),
      touches: touchedBy(looked),
      lacks: lackedBy(await stackOf(deps, looked.record), looked.record),
    })),
  );
}

interface Around extends Pick<LookedAt, "given" | "outside"> {
  data: DuplicateDataMode;
  running: boolean;
  /** The addresses the project has on this server. */
  addresses: ReadonlySet<string>;
}

/** What the copy of one service takes, and what it leaves out. */
function planService(record: ServiceRecord, around: Around): PlannedService {
  const { data, running, outside, addresses } = around;
  const { mentions, shared, ports } = around.given;
  const { spec, projectName } = record;
  const isDatabase = isDatabaseRecord(record);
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
  // By their names alone: what a variable holds is never written anywhere.
  const named = namingAddresses(mentions, addresses);
  if (named.length > 0) {
    notes.push(
      `${record.name}: ${listed(named)} ${named.length === 1 ? "names" : "name"} an address of ${projectName}, and goes on doing so in the copy, which has addresses of its own`,
    );
  }
  const storage = outsideStorage(mentions);
  if (storage.length > 0) {
    notes.push(
      `${record.name}: ${listed(storage)} ${storage.length === 1 ? "says" : "say"} where files are kept out of the project. The copy keeps them there too, and what it deletes is gone for ${projectName}`,
    );
  }
  // Its data has to go in, so a database of the panel's is started whatever it shares.
  if (shared.length > 0) {
    notes.push(
      `${record.name}: its copy ${isDatabase ? "writes" : "would write"} in ${listed(shared)} too${isDatabase ? "" : ", so it is not started by itself"}`,
    );
  }
  if (outside !== null) {
    notes.push(
      `${record.name}: ${listed([outside])} gives the address of a database, which is not one of the copy's. It would work in the data of ${projectName}, so it is not started by itself`,
    );
  }
  return {
    name: record.name,
    volumes,
    isDatabase,
    database,
    upload: spec.source?.type === "upload",
    deploy: running,
    reachesServer: reachesServer(record),
    outside: !isDatabase && (outside !== null || shared.length > 0),
    published: ports.length > 0,
    formerNames: formerNames([...spec.copyOf, { project: record.projectName, service: record.name }]),
    notes,
  };
}

/**
 * Says what this server would copy, after checking everything here that could stand in the way: the copy's
 * names, on this server and in its Docker, and that each database to read is running. Read only.
 */
export async function planPart(
  deps: AppDeps,
  { project, copy, data, ephemeral, onlyWithRoom, sandbox }: AskedPlan,
): Promise<PlannedPart> {
  // A node can have kept a project its panel knows nothing of. Nothing of the copy goes in with it.
  if (findProject(deps.db, copy) !== undefined) {
    throw conflict("project_exists", "A project with this name already exists.");
  }
  const all = await lookAtAll(deps, project);
  if (sandbox) {
    assertFits(deps, project, all.map(toLooked));
  }
  if (ephemeral || onlyWithRoom) {
    assertCapacityForNewEphemeral(deps, { always: onlyWithRoom });
  }
  const records = all.map(({ record }) => record);
  for (const record of records) {
    assertNameFits(copy, record.name);
    assertAddressFree(deps, targetOf(copy, record.name));
  }
  for (const { name, spec } of records) {
    const target = targetOf(copy, name);
    await assertNameFreeInDocker(deps, target);
    // What an earlier project of the copy's name left there would be mixed with the data, or taken for it.
    for (const mount of data === "copy" ? spec.mounts : []) {
      if (mount.type === "volume") {
        await assertHoldsNothing(volumeDirectory(deps, target, mount.name));
      }
    }
  }
  for (const record of data === "copy" ? records : []) {
    if (!isDatabaseRecord(record) || backupOpsFor(record.spec.database.engine) === null) {
      continue;
    }
    const target = targetOf(record.projectName, record.name);
    if (!(await hasRunningTask(deps, target))) {
      throw databaseNotRunning(record.name);
    }
    assertSettled(deps, target);
  }
  const isRunning = await runningOf(deps, records);
  const addresses = new Set(
    records.flatMap((record) =>
      listDomainRows(deps.db, targetOf(project, record.name)).flatMap(({ host, wildcard }) =>
        wildcard ? [] : [host.toLowerCase()],
      ),
    ),
  );
  return {
    services: all.map(({ record, given, outside }) =>
      planService(record, {
        data,
        running: isRunning(record),
        given,
        outside,
        addresses,
      }),
    ),
  };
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

/** Dependencies first: a database comes before anything that connects to it. */
const byDependency = (a: ServiceRecord, b: ServiceRecord): number =>
  Number(!isDatabaseRecord(a)) - Number(!isDatabaseRecord(b));

/** Writes the services of the copy that go on this server, a domain for each that had one, and schedules. */
export async function writePart(
  deps: AppDeps,
  { project, copy, services, unattended, sandbox }: AskedServices,
): Promise<void> {
  requireProject(deps, copy);
  const records = listServiceRecords(deps.db, project)
    .filter(({ name }) => services.includes(name))
    .sort(byDependency);
  const gone = services.find((name) => !records.some((record) => record.name === name));
  if (gone !== undefined) {
    throw new Error(`${gone} is not in ${project} any more.`);
  }
  const made: Array<{ record: ServiceRecord; own: OwnParts }> = [];
  for (const record of records) {
    made.push({
      record,
      own: {
        databaseVolume: isDatabaseRecord(record) ? await pickVolumeName(deps, copy, record.name) : null,
        registry: record.spec.registry === null ? null : await newStoredRegistry(deps),
      },
    });
  }
  const now = new Date(deps.now());
  deps.db.transaction((tx) => {
    for (const { record, own } of made) {
      const source = targetOf(project, record.name);
      const target = targetOf(copy, record.name);
      const spec = copiedSpec(record, own);
      // A scenario authorizes only the steps in its plan. Never inherit scheduled or deployment jobs.
      if (unattended) {
        spec.stopped = true;
        spec.scripts = [];
      }
      if (sandbox !== null) {
        holdToSandbox(spec, sandbox);
      }
      insertService(tx, copy, record.name, record.type, spec, now);
      // Nobody is there to be told how the pages of a sandbox do after each of its deployments.
      if (!unattended && sandbox === null) {
        copyTestSettings(tx, source, target);
        copyCheckedSettings(tx, source, target);
      }
      const primary = mainDomain(listDomainRows(tx, source));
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
  for (const { name } of records) {
    await mkdir(serviceDir(deps, copy, name), { recursive: true, mode: 0o700 });
  }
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
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    const now = findAction(deps.db, id);
    if (now !== undefined && FINISHED.has(now.status)) {
      settle(now);
    }
  });
}

/** Has an Action end that nobody waits for any more. */
function stop(deps: AppDeps, id: string): void {
  try {
    deps.actions.cancel(id);
  } catch {
    // Over already: nothing to stop.
  }
}

const outcomeOf = (row: ActionRow): string =>
  row.status === "failed" ? (row.error ?? "it failed") : `it ended ${row.status}`;

/**
 * Copies the data of one service. It goes in through an Action of its own on that service, so that nothing
 * else runs on it meanwhile, a deploy started by hand included. It ends with the copy it is a part of.
 */
export async function carryData(
  deps: AppDeps,
  { project, copy, service }: AskedData,
  { signal }: WorkContext,
): Promise<void> {
  const from = targetOf(project, service.name);
  const to = targetOf(copy, service.name);
  const row = deps.actions.enqueue({
    type: duplicateActionType,
    title: `Copy the data of ${project}/${service.name}`,
    projectName: copy,
    serviceName: service.name,
    run: async (ctx) => {
      if (service.upload) {
        await copyUploadedArchive(deps, from, to, ctx);
      }
      for (const volume of service.volumes) {
        await copyVolume(deps, from, to, volume, ctx);
      }
      if (service.database) {
        await copyDatabase(deps, from, to, ctx);
      }
    },
  });
  let finished: ActionRow;
  try {
    finished = await waitForAction(deps, row.id, signal);
  } catch (error) {
    stop(deps, row.id);
    throw error;
  }
  if (finished.status !== "succeeded") {
    throw new Error(
      `${service.name}: its data could not be copied (${outcomeOf(finished)}), so nothing was deployed. Its own Action has the details.`,
    );
  }
}

/** Deploys one service of the copy as anybody would, and waits for it to be up. */
export async function deployCopied(
  deps: AppDeps,
  { copy, service }: AskedDeployment,
  { signal }: WorkContext,
): Promise<void> {
  const row = enqueueDeploy(deps, targetOf(copy, service), undefined);
  const finished = await waitForAction(deps, row.id, signal);
  if (finished.status !== "succeeded") {
    throw new Error(`${service}: its deployment did not succeed (${outcomeOf(finished)}).`);
  }
}
