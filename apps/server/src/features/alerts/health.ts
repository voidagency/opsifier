import { backupActionTypes, type Certificate } from "@opsifier/contract";
import { and, inArray, isNotNull, isNull } from "drizzle-orm";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { actions, customDomains } from "../../core/db/schema";
import { type ComposeContainerInfo, type TaskInfo, withinDeadline } from "../../core/docker";
import type { LinkHealth } from "../../core/link/protocol";
import { listEnabledConfigs } from "../backups/repo";
import { listCertificates } from "../certificates/service";
import { containerState } from "../compose/status";
import { certificateCovers, hasBegun } from "../domains/service";
import { listStalled, REGISTRY_CLEANUP_ACTION } from "../registry/cleanup/settings";
import { listCopies } from "../registry/copies/health";
import { readRegistryDisks } from "../registry/own-disks";
import { SURVEY_ACTION_TYPE } from "../security-watch/survey";
import { type DiskReading, type DockerDiskReading, readDockerDisk, readPanelDisk } from "../server/disk";
import { readRoomToMake } from "../server/docker-admin";
import { proxyStatus } from "../server/proxy";
import { getDailyCleanup, panelHosts } from "../server/settings";
import { dueSince, isBeingRestored } from "../server-backup/service";
import { relayedRoutes, routesByService } from "../service-tabs/domains/repo";
import { PAGES_ACTION_TYPE, READY_ACTION_TYPE } from "../service-tabs/site-tests/service";
import { SCAN_ACTION_TYPE } from "../service-tabs/vulnerabilities/service";
import { qualifiedName } from "../services/compile";
import { describeEnding, endingOf, lastInTrouble, readable, stoppedAgo } from "../services/endings";
import { serviceRedactor } from "../services/masking";
import { listActiveServiceActions, listServiceRecords, type ServiceRecord } from "../services/repo";
import { type LiveState, readLiveState, statusOf } from "../services/status";
import { WORTH_BYTES } from "./disks";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Docker's own words for a container that started less than a minute ago. */
const JUST_STARTED = /^Up (Less than a second|\d+ seconds?)\b/;

/** Work that leaves a service as it runs, however long it takes. Any other may stop it for a while. */
const HARMLESS: ReadonlySet<string> = new Set([
  backupActionTypes.database,
  backupActionTypes.server,
  SCAN_ACTION_TYPE,
  PAGES_ACTION_TYPE,
  READY_ACTION_TYPE,
  REGISTRY_CLEANUP_ACTION,
  "script.run",
]);
/** The same of work on a whole project: it only reads what is there. */
const ONLY_READS: ReadonlySet<string> = new Set([SURVEY_ACTION_TYPE, "dependencies.audit", "checks.run"]);

/**
 * How long before its end a certificate is worth a word. One that renews itself does so a month ahead, or
 * past two thirds of a shorter life, so by then something has been in its way for a while.
 */
const RENEWED_MS = 14 * DAY_MS;
const RENEWED_LIFE = 1 / 4;
const IMPORTED_MS = 30 * DAY_MS;

/** A backup waits while its service is busy. This late, it is not waiting any more. */
const LATE_BACKUP_MS = 6 * 60 * MINUTE_MS;

/** Reading certificates and starting a helper to measure a disk are too much for every minute. */
const SLOW_EVERY_MS = 10 * MINUTE_MS;

/** From here on a disk fills up, and it is worth knowing what could go. */
const FILLS_UP = 0.7;
const COUNTING = "count what a cleanup would give back";
/** Docker adds up every layer of its images to say so. Whatever it answers, it is left alone for this long. */
const COUNT_AGAIN_MS = 30 * MINUTE_MS;
/** How long the answer holds on a disk that has hardly filled up since. */
const COUNT_HOLDS_MS = 6 * 60 * MINUTE_MS;
const HARDLY = 0.02;
/** What else there is to say of this server doesn't wait any longer for it. */
const COUNT_WAIT_MS = 5000;

/** A Docker that takes a question and says nothing for this long is one that does not answer. */
const ANSWER_MS = 20_000;
/** Questions left without an answer would pile up in it, minute after minute. */
const ASK_AGAIN_MS = 10 * MINUTE_MS;

interface Question {
  answer: Promise<unknown>;
  at: number;
}
const unanswered = new WeakMap<AppDeps, Map<string, Question>>();

/** What Docker says, or null when it does not. */
async function answerTo<T>(deps: AppDeps, what: string, ask: () => Promise<T>): Promise<T | null> {
  const asked = unanswered.get(deps) ?? new Map<string, Question>();
  unanswered.set(deps, asked);
  let question = asked.get(what);
  if (question === undefined || deps.now() - question.at >= ASK_AGAIN_MS) {
    const fresh = { answer: ask(), at: deps.now() };
    const answered = () => {
      if (asked.get(what) === fresh) {
        asked.delete(what);
      }
    };
    fresh.answer.then(answered, answered);
    asked.set(what, fresh);
    question = fresh;
  }
  return withinDeadline(question.answer as Promise<T>, what, ANSWER_MS).catch(() => null);
}

type ServiceHealth = NonNullable<LinkHealth["services"]>[number];
type Trouble = Omit<ServiceHealth, "projectName" | "name">;

/** Projects this server has in hand as a whole: moving, being removed, being put back. */
export function busyProjects(db: DbHandle): Set<string> {
  const rows = db
    .select({ project: actions.projectName, type: actions.type })
    .from(actions)
    .where(
      and(
        inArray(actions.status, ["queued", "running"]),
        isNotNull(actions.projectName),
        isNull(actions.serviceName),
        isNull(actions.node),
      ),
    )
    .all();
  return new Set(
    rows.flatMap(({ project, type }) => (project === null || ONLY_READS.has(type) ? [] : [project])),
  );
}

function busyServices(deps: Pick<AppDeps, "db" | "actions">): Set<string> {
  return new Set(
    listActiveServiceActions(deps.db)
      .filter((action) => !HARMLESS.has(action.type) && deps.actions.current(action).status !== "uncertain")
      .map((action) => `${action.projectName}/${action.serviceName}`),
  );
}

function swarmTrouble(live: NonNullable<LiveState>, name: string, now: number): Partial<Trouble> | null {
  const service = live.services.get(name);
  const ago =
    service === undefined ? null : stoppedAgo(live.tasks.get(name) ?? [], Date.parse(service.updatedAt), now);
  return ago === null ? null : { state: "restarting", stoppedAgoMs: ago };
}

/** Why the last task of a service that did not go on didn't. */
async function lastError(
  deps: AppDeps,
  { projectName, name }: ServiceRecord,
  tasks: readonly TaskInfo[],
  replicas: number,
  isRestarting: boolean,
): Promise<string | null> {
  const last = lastInTrouble(tasks, replicas);
  if (last === undefined) {
    return null;
  }
  const ending = await endingOf(deps, last);
  if (ending.reason === "finished" && !isRestarting) {
    // As every program does when its server restarts. That isn't what keeps this one from being back.
    return null;
  }
  const redactor = serviceRedactor(deps, { projectName, serviceName: name });
  const why = describeEnding(ending)?.why ?? null;
  const said =
    why === null || ending.reason === "error" || ending.reason === "refused"
      ? [last.error && readable(last.error, redactor), why]
      : [why];
  const text = said.filter((one) => one !== null && one !== "").join(". ");
  return text === "" ? null : redactor.apply(text);
}

const saidOf = (container: ComposeContainerInfo): string => `${container.child}: ${container.status}`;

/** What is wrong with one service. Null when it simply runs. */
async function troubleOf(
  deps: AppDeps,
  live: NonNullable<LiveState>,
  record: ServiceRecord,
): Promise<Trouble | null> {
  const now = deps.now();
  const { status, replicas } = statusOf(live, record, now);
  const name = qualifiedName(record.projectName, record.name);
  if (status === "undeployed" && record.applied !== null && !record.spec.stopped) {
    // It ran, nobody stopped it, and Docker no longer knows of it: it was removed behind the panel's back.
    return { state: "down", ...replicas, said: null };
  }
  if (status === "stopped" || status === "undeployed" || status === "unknown") {
    return { state: "off", ...replicas, said: null };
  }
  if (record.spec.compose === null) {
    const restarts = swarmTrouble(live, name, now);
    if (status === "running" && restarts === null) {
      return null;
    }
    const said = await lastError(
      deps,
      record,
      live.tasks.get(name) ?? [],
      replicas.desired,
      restarts !== null,
    );
    return { state: "down", ...replicas, said, ...(status === "running" ? restarts : {}) };
  }
  const containers = live.stacks.get(name) ?? [];
  const facts = { stopped: false, completedChildren: record.spec.compose.completedChildren };
  if (status !== "running") {
    const wrong = containers.find((container) =>
      ["failed", "unhealthy", "stopped", "starting"].includes(containerState(container, facts)),
    );
    return { state: "down", ...replicas, said: wrong === undefined ? null : saidOf(wrong) };
  }
  const young = containers.find(
    (container) => container.state === "running" && JUST_STARTED.test(container.status),
  );
  return young === undefined ? null : { state: "restarting", ...replicas, said: saidOf(young) };
}

/** The services of this server that aren't simply running. */
async function readServices(deps: AppDeps, live: NonNullable<LiveState>): Promise<ServiceHealth[]> {
  const projects = busyProjects(deps.db);
  const services = busyServices(deps);
  const all = isBeingRestored(deps);
  // All at once: Docker can leave each of its answers out, and this server has a deadline to say how it is.
  const found = await Promise.all(
    listServiceRecords(deps.db).map(async (record): Promise<ServiceHealth | null> => {
      const { projectName, name } = record;
      const trouble = await troubleOf(deps, live, record);
      const busy = all || projects.has(projectName) || services.has(`${projectName}/${name}`);
      return trouble && { projectName, name, ...trouble, ...(busy ? { state: "busy" as const } : {}) };
    }),
  );
  return found.filter((one) => one !== null);
}

/** Every name this server answers over HTTPS. */
function secureNames(deps: AppDeps): Array<{ host: string; wildcard: boolean }> {
  const routes = [
    ...[...routesByService(deps.db).values()].flat(),
    ...deps.db.select().from(customDomains).all(),
    // The server that passes a site's visitors on is the one they speak HTTPS with.
    ...relayedRoutes(deps.db).map((route) => ({ ...route, https: true })),
  ];
  const own = deps.config.link === null ? panelHosts(deps) : [];
  return [
    ...routes.filter(({ https }) => https).map(({ host, wildcard }) => ({ host, wildcard })),
    ...own.map((host) => ({ host, wildcard: false })),
  ];
}

const endOf = (certificate: Certificate): number =>
  certificate.notAfter === null ? Number.NEGATIVE_INFINITY : Date.parse(certificate.notAfter);

function warnedBefore(certificate: Certificate): number {
  if (certificate.imported) {
    return IMPORTED_MS;
  }
  const life = certificate.notBefore === null ? 0 : endOf(certificate) - Date.parse(certificate.notBefore);
  return Math.min(RENEWED_MS, life * RENEWED_LIFE);
}

/**
 * The certificates close to their end that something still counts on: the best one there is for a name
 * this server answers. One left from a name that has gone, or that a newer one took over from, is nobody's.
 */
async function readCertificates(deps: AppDeps): Promise<LinkHealth["certificates"]> {
  const held = (await listCertificates(deps)).filter(
    (one) => one.notAfter !== null && hasBegun(one, deps.now()),
  );
  const found = new Map<string, LinkHealth["certificates"][number]>();
  for (const { host, wildcard } of secureNames(deps)) {
    const [best] = held
      .filter((certificate) => certificateCovers(certificate, host, wildcard))
      .sort((a, b) => endOf(b) - endOf(a));
    if (best?.notAfter != null && endOf(best) - deps.now() <= warnedBefore(best)) {
      found.set(best.id, {
        id: best.id,
        domain: best.domain,
        notAfter: best.notAfter,
        imported: best.imported,
      });
    }
  }
  return [...found.values()];
}

function readLateBackups(deps: AppDeps): LinkHealth["lateBackups"] {
  if (isBeingRestored(deps)) {
    return [];
  }
  return listEnabledConfigs(deps.db).flatMap(({ projectName, serviceName, nextRunAt }) =>
    nextRunAt !== null && deps.now() - nextRunAt.getTime() > LATE_BACKUP_MS
      ? [{ projectName, name: serviceName, due: nextRunAt.toISOString() }]
      : [],
  );
}

interface Slow {
  at: number;
  certificates: LinkHealth["certificates"];
  /** Docker's own disk. Null when it is the one the panel's data is on, or could not be measured. */
  docker: DockerDiskReading | null;
  /** Whether it is the one the panel's data is on. */
  shared: boolean;
}

/**
 * Whether they are one disk, from two readings taken together. Neither is exact on a disk in use, and two
 * disks of the same size are told apart by what is on them.
 */
function isSameDisk(one: DiskReading, other: DiskReading): boolean {
  const near = (a: number, b: number) => Math.abs(a - b) <= other.totalBytes / 100;
  return near(one.totalBytes, other.totalBytes) && near(one.usedBytes, other.usedBytes);
}

async function readSeparateDisk(deps: AppDeps): Promise<Pick<Slow, "docker" | "shared">> {
  const docker = await answerTo(deps, "measure its disk", () => readDockerDisk(deps));
  const own = await readPanelDisk(deps);
  const shared = docker !== null && own !== null && isSameDisk(docker, own);
  return { docker: shared ? null : docker, shared };
}

const slowReadings = new WeakMap<AppDeps, Slow>();

async function readSlowly(deps: AppDeps): Promise<Slow> {
  const known = slowReadings.get(deps);
  if (known !== undefined && deps.now() - known.at < SLOW_EVERY_MS) {
    return known;
  }
  const [certificates, disk] = await Promise.all([readCertificates(deps), readSeparateDisk(deps)]);
  const slow = { at: deps.now(), certificates, ...disk };
  slowReadings.set(deps, slow);
  return slow;
}

/** What the daily cleanup would give back, as it was last counted. */
interface Count {
  at: number;
  /** What the disk held then. */
  usedBytes: number;
  /** Null when nobody knows: Docker did not say, or somebody has cleaned up since. */
  bytes: number | null;
}

const counts = new WeakMap<AppDeps, Count>();

/** Whether a disk has lost so much since the count that what was counted must have gone. */
const isCleanedUp = ({ bytes, usedBytes }: Count, usedNow: number): boolean =>
  bytes !== null && bytes >= WORTH_BYTES && usedNow < usedBytes - bytes / 2;

const cleanupOf = ({ bytes }: Count): { cleanupBytes?: number } =>
  bytes === null ? {} : { cleanupBytes: bytes };

/** What the daily cleanup would give back on a disk, unless it is on: then there is nothing to tell anybody. */
async function readCleanup(
  deps: AppDeps,
  { usedBytes, totalBytes }: Pick<DiskReading, "usedBytes" | "totalBytes">,
): Promise<{ cleanupBytes?: number }> {
  const isOn = getDailyCleanup(deps);
  const known = counts.get(deps);
  // Also while the disk has room: what went then would be told of again once it fills up.
  if (known !== undefined && isCleanedUp(known, usedBytes)) {
    known.bytes = null;
  }
  if (isOn || usedBytes < totalBytes * FILLS_UP) {
    return {};
  }
  if (known !== undefined) {
    const holds = known.bytes !== null && usedBytes <= known.usedBytes + totalBytes * HARDLY;
    if (deps.now() - known.at < (holds ? COUNT_HOLDS_MS : COUNT_AGAIN_MS)) {
      return cleanupOf(known);
    }
  }
  // What was known goes on being told for as long as Docker takes to count again.
  const count: Count = { at: deps.now(), usedBytes, bytes: known?.bytes ?? null };
  counts.set(deps, count);
  const counted = withinDeadline(readRoomToMake(deps), COUNTING, COUNT_AGAIN_MS)
    .catch(() => null)
    .then((bytes) => {
      count.bytes = bytes;
    });
  await withinDeadline(counted, COUNTING, COUNT_WAIT_MS).catch(() => undefined);
  return cleanupOf(count);
}

/** The disks this server fills. */
async function readDisks(deps: AppDeps, { docker, shared }: Slow): Promise<LinkHealth["disks"]> {
  const own = await readPanelDisk(deps);
  const disks = [
    ...(own === null ? [] : [{ path: deps.config.dataDir, ...own, hasImages: shared }]),
    ...(docker === null ? [] : [{ ...docker, hasImages: true }]),
  ];
  return Promise.all(
    disks.map(async ({ path, usedBytes, totalBytes, hasImages }) => ({
      path,
      usedBytes,
      totalBytes,
      ...(hasImages ? await readCleanup(deps, { usedBytes, totalBytes }) : {}),
    })),
  );
}

/** What needs somebody on this server at this moment, whoever is going to tell them. */
export async function readHealth(deps: AppDeps): Promise<LinkHealth> {
  // All at once: each can be left without an answer, and this server has a deadline to say how it is.
  const [live, proxy, slow, registries] = await Promise.all([
    answerTo(deps, "list what runs", () => readLiveState(deps)),
    answerTo(deps, "read the proxy's state", () => proxyStatus(deps)),
    readSlowly(deps),
    answerTo(deps, "measure the disks of its registries", () => readRegistryDisks(deps)),
  ]);
  const serverBackup = dueSince(deps);
  return {
    services: live === null ? null : await readServices(deps, live),
    proxy: proxy === null || proxy === "unknown" ? null : proxy === "running",
    certificates: slow.certificates,
    disks: [...(await readDisks(deps, slow)), ...(registries ?? [])],
    lateBackups: readLateBackups(deps),
    lateServerBackup:
      serverBackup !== null && deps.now() - serverBackup > LATE_BACKUP_MS
        ? new Date(serverBackup).toISOString()
        : null,
    stalledCleanups: listStalled(deps),
    registryCopies: listCopies(deps),
  };
}
