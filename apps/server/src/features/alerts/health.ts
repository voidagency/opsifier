import { backupActionTypes, type Certificate } from "@opsifier/contract";
import { and, inArray, isNotNull, isNull } from "drizzle-orm";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { actions, customDomains } from "../../core/db/schema";
import { type ComposeContainerInfo, type TaskInfo, type TaskState, withinDeadline } from "../../core/docker";
import type { LinkHealth } from "../../core/link/protocol";
import { listEnabledConfigs } from "../backups/repo";
import { listCertificates } from "../certificates/service";
import { containerState } from "../compose/status";
import { certificateCovers, hasBegun } from "../domains/service";
import { listStalled, REGISTRY_CLEANUP_ACTION } from "../registry/cleanup/settings";
import { listCopies } from "../registry/copies/health";
import { SURVEY_ACTION_TYPE } from "../security-watch/survey";
import { type DiskReading, type DockerDiskReading, readDockerDisk, readPanelDisk } from "../server/disk";
import { proxyStatus } from "../server/proxy";
import { panelHosts } from "../server/settings";
import { dueSince, isBeingRestored } from "../server-backup/service";
import { relayedRoutes, routesByService } from "../service-tabs/domains/repo";
import { PAGES_ACTION_TYPE } from "../service-tabs/site-tests/service";
import { SCAN_ACTION_TYPE } from "../service-tabs/vulnerabilities/service";
import { qualifiedName } from "../services/compile";
import { listActiveServiceActions, listServiceRecords, type ServiceRecord } from "../services/repo";
import { type LiveState, readLiveState, statusOf } from "../services/status";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** A container of a service that stopped this often, this lately, keeps stopping, until it holds for a while. */
const RESTARTS = { count: 3, withinMs: 15 * MINUTE_MS, holdsMs: 5 * MINUTE_MS };
/** A program that ends well ends all the same: a service is there to go on running. */
const ENDED: ReadonlySet<TaskState> = new Set<TaskState>(["failed", "rejected", "orphaned", "complete"]);
/** Docker's own words for a container that started less than a minute ago. */
const JUST_STARTED = /^Up (Less than a second|\d+ seconds?)\b/;

/** Work that leaves a service as it runs, however long it takes. Any other may stop it for a while. */
const HARMLESS: ReadonlySet<string> = new Set([
  backupActionTypes.database,
  backupActionTypes.server,
  SCAN_ACTION_TYPE,
  PAGES_ACTION_TYPE,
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

/**
 * How long ago a service last stopped, when one of its places has had to be filled again and again since
 * the service last changed. Null when none has.
 */
function stoppedAgo(tasks: readonly TaskInfo[], changedAt: number, now: number): number | null {
  const ends = new Map<number | null, number[]>();
  for (const task of tasks) {
    const at = Date.parse(task.updatedAt);
    if (ENDED.has(task.state) && at >= changedAt && now - at < RESTARTS.withinMs) {
      ends.set(task.slot, [...(ends.get(task.slot) ?? []), at]);
    }
  }
  const last = Math.max(...[...ends.values()].filter((times) => times.length >= RESTARTS.count).flat());
  return now - last < RESTARTS.holdsMs ? Math.max(0, now - last) : null;
}

function swarmTrouble(live: NonNullable<LiveState>, name: string, now: number): Partial<Trouble> | null {
  const service = live.services.get(name);
  const ago =
    service === undefined ? null : stoppedAgo(live.tasks.get(name) ?? [], Date.parse(service.updatedAt), now);
  return ago === null ? null : { state: "restarting", stoppedAgoMs: ago };
}

/** What Docker said of the last task that did not go on: the last by its creation, the one date that holds. */
function lastError(tasks: readonly TaskInfo[]): string | null {
  const [newest] = tasks
    .filter((task) => (task.error ?? "") !== "")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return newest?.error ?? null;
}

const saidOf = (container: ComposeContainerInfo): string => `${container.child}: ${container.status}`;

/** What is wrong with one service. Null when it simply runs. */
function troubleOf(live: NonNullable<LiveState>, record: ServiceRecord, now: number): Trouble | null {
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
    const trouble = status !== "running" ? {} : swarmTrouble(live, name, now);
    return trouble === null
      ? null
      : { state: "down", ...replicas, said: lastError(live.tasks.get(name) ?? []), ...trouble };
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
function readServices(deps: AppDeps, live: NonNullable<LiveState>): ServiceHealth[] {
  const projects = busyProjects(deps.db);
  const services = busyServices(deps);
  const all = isBeingRestored(deps);
  return listServiceRecords(deps.db).flatMap((record): ServiceHealth[] => {
    const { projectName, name } = record;
    const trouble = troubleOf(live, record, deps.now());
    if (trouble === null) {
      return [];
    }
    const busy = all || projects.has(projectName) || services.has(`${projectName}/${name}`);
    return [{ projectName, name, ...trouble, ...(busy ? { state: "busy" as const } : {}) }];
  });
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
}

/**
 * Whether they are one disk, from two readings taken together. Neither is exact on a disk in use, and two
 * disks of the same size are told apart by what is on them.
 */
function isSameDisk(one: DiskReading, other: DiskReading): boolean {
  const near = (a: number, b: number) => Math.abs(a - b) <= other.totalBytes / 100;
  return near(one.totalBytes, other.totalBytes) && near(one.usedBytes, other.usedBytes);
}

async function readSeparateDisk(deps: AppDeps): Promise<DockerDiskReading | null> {
  const docker = await answerTo(deps, "measure its disk", () => readDockerDisk(deps));
  const own = await readPanelDisk(deps);
  return docker !== null && own !== null && isSameDisk(docker, own) ? null : docker;
}

const slowReadings = new WeakMap<AppDeps, Slow>();

async function readSlowly(deps: AppDeps): Promise<Slow> {
  const known = slowReadings.get(deps);
  if (known !== undefined && deps.now() - known.at < SLOW_EVERY_MS) {
    return known;
  }
  const [certificates, docker] = await Promise.all([readCertificates(deps), readSeparateDisk(deps)]);
  const slow = { at: deps.now(), certificates, docker };
  slowReadings.set(deps, slow);
  return slow;
}

/** The disks this server fills. */
async function readDisks(deps: AppDeps, docker: Slow["docker"]): Promise<LinkHealth["disks"]> {
  const own = await readPanelDisk(deps);
  return [
    ...(own === null ? [] : [{ path: deps.config.dataDir, ...own }]),
    ...(docker === null ? [] : [docker]),
  ].map(({ path, usedBytes, totalBytes }) => ({ path, usedBytes, totalBytes }));
}

/** What needs somebody on this server at this moment, whoever is going to tell them. */
export async function readHealth(deps: AppDeps): Promise<LinkHealth> {
  const [live, proxy, slow] = await Promise.all([
    answerTo(deps, "list what runs", () => readLiveState(deps)),
    answerTo(deps, "read the proxy's state", () => proxyStatus(deps)),
    readSlowly(deps),
  ]);
  const serverBackup = dueSince(deps);
  return {
    services: live === null ? null : readServices(deps, live),
    proxy: proxy === null || proxy === "unknown" ? null : proxy === "running",
    certificates: slow.certificates,
    disks: await readDisks(deps, slow.docker),
    lateBackups: readLateBackups(deps),
    lateServerBackup:
      serverBackup !== null && deps.now() - serverBackup > LATE_BACKUP_MS
        ? new Date(serverBackup).toISOString()
        : null,
    stalledCleanups: listStalled(deps),
    registryCopies: listCopies(deps),
  };
}
