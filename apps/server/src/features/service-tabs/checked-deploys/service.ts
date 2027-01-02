import {
  type CheckedDeploy,
  type CheckedDeployDetail,
  type CheckedDeployRecord,
  type CheckedDeploySettings,
  type CheckedDeploysDocument,
  type CheckedDeployUnavailable,
  checkedDeployActionType,
  checkedRevertActionType,
  MAX_CHECKED_FRONTS,
} from "@opsifier/contract";
import { type ActionRow, currentSource } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { badRequest, conflict, notFound } from "../../../core/errors";
import type { LinkMade } from "../../../core/link/protocol";
import { holdToRequester, requireHostAccessFor, requireHostAccessNow } from "../../access/guard";
import type { Access } from "../../access/rules";
import { assertNoUnresolvedRestore } from "../../backups/service";
import { isDatabaseRecord } from "../../databases/service";
import { assertProgramMay, assertTakesWhatIsSet, mayChangeNow } from "../../pipeline/barrier";
import { assertCapacityAllows } from "../../project-expiry/capacity";
import { findReleaseRow } from "../../releases/repo";
import { assertMayRunAgain } from "../../releases/rollback";
import { activeNumberOf, hasReleases, refusalError, shareVolumes } from "../../releases/service";
import { type Check, forReal } from "../../requests/dry-run";
import { keyOf } from "../../requests/repo";
import { compileDesired } from "../../services/applied";
import { normalizeImageReference } from "../../services/foreign-images";
import { assertHasReplicas } from "../../services/lifecycle";
import { inspectOwnedService } from "../../services/ownership";
import {
  findService,
  findServiceById,
  listActiveServiceActions,
  listServiceRecords,
  type ServiceRecord,
} from "../../services/repo";
import { requireService, type ServiceTarget } from "../../services/service";
import { followingScripts, mayFollow } from "../scripts/run";
import { findRunFile, type RunFile } from "../site-tests/files";
import { readSettings } from "../site-tests/repo";
import { isDeployed, isLocked, siteOf } from "../site-tests/site";
import { countPages } from "./compare";
import { neighbours, type ProjectDatabase, projectDatabases } from "./databases";
import { newcomersTo, onTheirWay } from "./newcomers";
import { sitesToCheck } from "./pages";
import {
  type CheckedDeployRow,
  findCheckedDeploy,
  insertCheckedDeploy,
  listCheckedDeploys,
  readCheckedSettings,
  writeCheckedSettings,
} from "./repo";
import { canRevert, hasBegun, isActive, isBroken, leftUndone } from "./revertible";
import { CheckedDeployment } from "./run";
import { joinedSince, marked } from "./sharers";
import { whyNotAgain } from "./undo";

export interface Requester {
  access: Access;
  actorEmail: string | undefined;
}

const nameOf = ({ projectName, serviceName }: ServiceTarget): string => `${projectName}/${serviceName}`;

interface OtherSite {
  record: ServiceRecord;
  address: string;
  running: boolean;
}

/** The project's other sites, each with the service that has it. */
const otherSites = (deps: Pick<AppDeps, "db">, { projectName, serviceName }: ServiceTarget): OtherSite[] =>
  listServiceRecords(deps.db, projectName).flatMap((record) => {
    const site = record.name === serviceName ? null : siteOf(deps, { projectName, serviceName: record.name });
    return site === null
      ? []
      : [{ record, address: site.origin, running: isDeployed(record) && !record.spec.stopped }];
  });

/**
 * A box shows the work somebody is in the middle of, and a registry or a mailbox has no page to speak of: they can be chosen
 * to say whether another service is well, and never do so by themselves.
 */
const speaksForOthers = ({ spec }: ServiceRecord): boolean =>
  spec.box === null && spec.registry === null && spec.mailbox === null;

/**
 * The other services whose pages have to hold today: those that were chosen. A service without a site of its own
 * is only seen through the others, as a front is behind its web server, so those that run stand in for as long
 * as none that was chosen does.
 */
export function frontsInForce(deps: Pick<AppDeps, "db">, target: ServiceTarget): string[] {
  const { fronts } = readCheckedSettings(deps.db, target);
  const running = otherSites(deps, target).filter((site) => site.running);
  return siteOf(deps, target) !== null || running.some(({ record }) => fronts.includes(record.name))
    ? fronts
    : running
        .filter(({ record }) => speaksForOthers(record))
        .slice(0, MAX_CHECKED_FRONTS)
        .map(({ record }) => record.name);
}

function whyNot(
  deps: AppDeps,
  target: ServiceTarget,
  record: ServiceRecord,
): CheckedDeployUnavailable | null {
  if (!hasReleases(record) || record.spec.box !== null || record.spec.source === null) {
    return "not_supported";
  }
  if (record.deployed === null) {
    return "not_deployed";
  }
  if (record.spec.stopped) {
    return "stopped";
  }
  const active = activeNumberOf(deps, record);
  if (active === null || record.id === null || findReleaseRow(deps.db, record.id, active) === undefined) {
    return "no_version";
  }
  const sites = sitesToCheck(deps, target, frontsInForce(deps, target));
  if (sites.length === 0) {
    return "no_domain";
  }
  const own = siteOf(deps, target) !== null;
  const locked = own ? isLocked(deps, target) : sites.every((site) => isLocked(deps, site.target));
  return locked ? "locked" : null;
}

const REFUSALS: Record<CheckedDeployUnavailable, { code: string; message: string }> = {
  not_supported: {
    code: "checked_deploy_not_supported",
    message: "Only an app can be deployed with a check: nothing else keeps versions to go back to.",
  },
  not_deployed: {
    code: "service_not_deployed",
    message: "Deploy this service once first: there is nothing yet to compare with, or to go back to.",
  },
  stopped: { code: "service_stopped", message: "Start this service first: its pages have to answer." },
  no_version: {
    code: "no_version",
    message: "No version was kept of what runs now, so there would be no way back. Deploy it once first.",
  },
  no_domain: {
    code: "no_domain",
    message:
      "There is no page to look at: no app or Compose stack that runs in this project has a domain on this server. Give one of them a domain first.",
  },
  locked: {
    code: "site_locked",
    message:
      "Every site of this server is locked: nobody has a password for them yet. Choose what the server is for, or add a user, in its settings.",
  },
};

function toCheckedDeploy(
  deps: Pick<AppDeps, "db">,
  record: ServiceRecord,
  row: CheckedDeployRow,
  found: readonly ProjectDatabase[],
): CheckedDeploy {
  const { views, notes: _notes, internal: _internal, ...known } = row.record;
  return {
    id: row.id,
    status: row.status,
    requestKey: keyOf(deps.db, "action", row.id),
    ...known,
    // One that an earlier version of the panel made says nothing of it.
    stillShown: known.stillShown ?? [],
    databases: known.databases.map((database) => ({
      ...database,
      restored: database.restored && !isBroken(deps, record.projectName, database),
    })),
    pages: countPages(views),
    canRevert: mayRevert(deps, record, row, found),
    actorEmail: row.actorEmail,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

/** The databases a deployment looks after: those the person named, or else those the service is seen to use. */
function lookedAfter(
  settings: CheckedDeploySettings,
  databases: readonly ProjectDatabase[],
): ProjectDatabase[] {
  return databases.filter(({ service, used }) => settings.databases?.includes(service) ?? used);
}

export async function readCheckedDeploys(
  deps: AppDeps,
  target: ServiceTarget,
): Promise<CheckedDeploysDocument> {
  const record = requireService(deps, target);
  const databases = await projectDatabases(deps, target, record);
  const used = frontsInForce(deps, target);
  return {
    unavailable: whyNot(deps, target, record),
    address: siteOf(deps, target)?.origin ?? null,
    paths: readSettings(deps.db, target).paths,
    settings: readCheckedSettings(deps.db, target),
    databases,
    sites: otherSites(deps, target).map(({ record: { name }, address, running }) => ({
      service: name,
      address,
      running,
      used: used.includes(name),
    })),
    scripts: followingScripts(deps, target).map(({ name }) => name),
    takesTag: record.spec.source?.type === "image",
    items: listCheckedDeploys(deps.db, target).map((row) => toCheckedDeploy(deps, record, row, databases)),
  };
}

function requireRow(deps: Pick<AppDeps, "db">, target: ServiceTarget, id: string): CheckedDeployRow {
  const row = findCheckedDeploy(deps.db, target, id);
  if (row === undefined) {
    throw notFound("This deployment does not exist, or is no longer kept.");
  }
  return row;
}

export async function readCheckedDeploy(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
): Promise<CheckedDeployDetail> {
  requireRow(deps, target, id);
  const found = await projectDatabases(deps, target, requireService(deps, target));
  // Read after that wait, all of it at once.
  const record = requireService(deps, target);
  const row = requireRow(deps, target, id);
  const { views, notes } = row.record;
  return { ...toCheckedDeploy(deps, record, row, found), views, notes };
}

export function readCheckedFile(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
  name: string,
): Promise<RunFile> {
  requireService(deps, target);
  return findRunFile(deps, requireRow(deps, target, id).id, name);
}

export function saveCheckedSettings(
  deps: AppDeps,
  target: ServiceTarget,
  settings: CheckedDeploySettings,
  actorEmail: string | undefined,
): CheckedDeploySettings {
  const record = requireService(deps, target);
  if (!hasReleases(record) || record.spec.box !== null) {
    throw conflict(REFUSALS.not_supported.code, REFUSALS.not_supported.message);
  }
  const others = listServiceRecords(deps.db, target.projectName).filter(
    ({ name }) => name !== target.serviceName,
  );
  const isOneOf = (kind: (service: ServiceRecord) => boolean) => (name: string) =>
    others.some((service) => service.name === name && kind(service));
  const stranger = settings.databases?.find((name) => !isOneOf(isDatabaseRecord)(name));
  const nobody = settings.fronts.find((name) => !isOneOf((service) => !isDatabaseRecord(service))(name));
  if (stranger !== undefined || nobody !== undefined) {
    throw badRequest("validation_failed", "Some fields need attention.", {
      ...(stranger === undefined ? {} : { databases: `This project has no database called ${stranger}` }),
      ...(nobody === undefined ? {} : { fronts: `This project has no other service called ${nobody}` }),
    });
  }
  writeCheckedSettings(deps.db, target, settings);
  deps.actions.record({
    type: "service.checked-deploy-settings",
    title: `Change what the checked deployments of ${nameOf(target)} look after`,
    ...target,
    actorEmail,
  });
  return readCheckedSettings(deps.db, target);
}

/** The whole name of the image under another tag. What it was pinned to, if anything, goes with the old one. */
export function withTag(image: string, tag: string): string {
  const [name = image] = image.split("@");
  const colon = name.lastIndexOf(":");
  return `${colon > name.lastIndexOf("/") ? name.slice(0, colon) : name}:${tag}`;
}

/** The same for a name that leads to exactly one image. A service that was held to one by its digest stays so. */
function withExactly(image: string, tag: string, digest: string): string {
  const named = withTag(image, tag);
  return image.includes("@") ? `${named}@${digest}` : named;
}

const isChecked = (type: string): boolean =>
  type === checkedDeployActionType || type === checkedRevertActionType;

/** One at a time: a second one asked for in the meantime would look at a site that is changing. */
function assertNoneUnderWay(deps: Pick<AppDeps, "db">, target: ServiceTarget): void {
  const busy = listActiveServiceActions(deps.db).some(
    ({ type, projectName, serviceName }) =>
      isChecked(type) && projectName === target.projectName && serviceName === target.serviceName,
  );
  if (busy) {
    throw conflict(
      "checked_deploy_running",
      "This service is already being deployed with a check. Wait for its end, or cancel it.",
    );
  }
}

interface Involved {
  databases: ProjectDatabase[];
  /** The other services that work with those it copies. */
  sharers: string[];
  /** Those that never ran, and would come to work with them. */
  newcomers: string[];
  /** The other services whose pages have to hold. */
  fronts: string[];
}

/** Whatever would only come out once there is something to undo, and would then be in the way. */
async function prepare(deps: AppDeps, target: ServiceTarget): Promise<Involved> {
  const record = requireService(deps, target);
  const reason = whyNot(deps, target, record);
  if (reason !== null) {
    throw conflict(REFUSALS[reason].code, REFUSALS[reason].message);
  }
  assertHasReplicas(record.spec);
  const running = await inspectOwnedService(deps, target);
  const { swarmSpec } = compileDesired(deps, target, record, 0);
  if (running !== null && swarmSpec !== null && !shareVolumes(deps, target, swarmSpec, running.spec)) {
    throw conflict(
      "volumes_changed",
      "The volumes of this service were changed since it was deployed, and the version from before could not take them over. Deploy that change by itself first.",
    );
  }
  const refused = followingScripts(deps, target).find((script) => !mayFollow(deps, record, script));
  if (refused !== undefined) {
    throw conflict(
      "script_needs_administrator",
      `This service reaches the server, where a script only follows a deployment when an administrator saved it last. An administrator has to save "${refused.name}" again.`,
      undefined,
      { script: refused.name },
    );
  }
  await assertCanGoBack(deps, target, record);
  const settings = readCheckedSettings(deps.db, target);
  const found = await projectDatabases(deps, target, record);
  const gone = settings.databases?.find((name) => !found.some(({ service }) => service === name));
  if (gone !== undefined) {
    // Somebody counts on its copy. Doing without it is for them to say.
    throw conflict(
      "checked_database_missing",
      `The checked deployments of this service look after ${gone}, which is no longer a database of this project on this server. Choose again what they look after.`,
      undefined,
      { database: gone },
    );
  }
  const databases = lookedAfter(settings, found);
  const copied = copiedOf(databases);
  for (const service of copied) {
    assertCanComeBack(deps, { projectName: target.projectName, serviceName: service });
  }
  return {
    databases,
    sharers: sharersOf(databases),
    newcomers: await newcomersTo(deps, target, copied),
    fronts: stillThere(deps, target, frontsInForce(deps, target)),
  };
}

/**
 * The other services a deployment would take along as things are, whether or not it could go through: what
 * it copies, what works with that, and the sites that say whether it holds.
 */
export async function companionsOf(deps: AppDeps, target: ServiceTarget): Promise<string[]> {
  const record = requireService(deps, target);
  if (whyNot(deps, target, record) !== null) {
    return [];
  }
  const found = await projectDatabases(deps, target, record);
  const databases = lookedAfter(readCheckedSettings(deps.db, target), found);
  return namesIn({
    databases,
    sharers: sharersOf(databases),
    newcomers: await newcomersTo(deps, target, copiedOf(databases)),
    fronts: frontsInForce(deps, target),
  });
}

const copiedOf = (databases: readonly ProjectDatabase[]): string[] =>
  databases.filter(({ copied }) => copied).map(({ service }) => service);

const sharersOf = (databases: readonly ProjectDatabase[]): string[] => [
  ...new Set(databases.filter(({ copied }) => copied).flatMap(({ sharedWith }) => sharedWith)),
];

/** One that is gone can't be held, and is said when its pages are looked for. */
const stillThere = (
  deps: Pick<AppDeps, "db">,
  { projectName }: ServiceTarget,
  names: readonly string[],
): string[] => names.filter((name) => findService(deps.db, projectName, name) !== undefined);

/**
 * All that takes part in it, which nobody else is to touch meanwhile: a front that is deployed at the same
 * time would be judged for what this one did not do, and a worker would write in databases that go back.
 */
const heldFor = ({ projectName, serviceName }: ServiceTarget, names: readonly string[]): ServiceTarget[] =>
  [...new Set(names)]
    .filter((name) => name !== serviceName)
    .map((name) => ({ projectName, serviceName: name }));

const namesIn = ({ databases, sharers, newcomers, fronts }: Involved): string[] => [
  ...copiedOf(databases),
  ...sharers,
  ...newcomers,
  ...fronts,
];

/**
 * The project's other apps and stacks, when the pages of others count: they may ask any of them for what they
 * show, and one that is deployed at that moment would have this one undone. They take no other part in it, so
 * those that a program may not change are not kept from anybody for its sake.
 */
const besideFronts = (
  deps: Pick<AppDeps, "config" | "db">,
  target: ServiceTarget,
  fronts: readonly string[],
): string[] =>
  fronts.length === 0
    ? []
    : neighbours(deps, target.projectName, target.serviceName)
        .map(({ name }) => name)
        .filter((name) => mayChangeNow(deps, { ...target, serviceName: name }));

/** What takes part in it since it was asked for was never held, and may be changing right now. */
function assertHeld(held: readonly ServiceTarget[], target: ServiceTarget, names: readonly string[]): void {
  const stranger = heldFor(target, names).find(
    ({ serviceName }) => !held.some((one) => one.serviceName === serviceName),
  );
  if (stranger !== undefined) {
    throw new Error(
      `${stranger.serviceName} takes part in it since this was asked for. Nothing was changed: ask again.`,
    );
  }
}

/** The version that runs is the way back: it has to be able to run again once another one took its place. */
async function assertCanGoBack(deps: AppDeps, target: ServiceTarget, record: ServiceRecord): Promise<void> {
  const number = activeNumberOf(deps, record);
  const refusal = await whyNotAgain(deps, target, number);
  if (refusal !== null) {
    throw conflict(
      "no_way_back",
      `Version ${number}, which runs now, could not come back once another one took its place. ${refusalError(refusal, number ?? 0).message} An ordinary deployment keeps a new one.`,
    );
  }
}

/** Said before anything starts: a database in such a state could be copied, and never put back. */
function assertCanComeBack(deps: AppDeps, database: ServiceTarget): void {
  assertNoUnresolvedRestore(deps, database);
  assertPasswordSettled(deps, database);
}

function assertPasswordSettled(deps: AppDeps, database: ServiceTarget): void {
  if (requireService(deps, database).spec.database?.rotation != null) {
    throw conflict(
      "rotation_unresolved",
      `A password change on ${database.serviceName} has not been settled yet.`,
    );
  }
}

/** Their data comes back from a dump their own client plays, which takes the rights of a restore. */
async function allowRestores(
  deps: AppDeps,
  databases: readonly ServiceTarget[],
  access: Access,
): Promise<() => Promise<void>> {
  for (const database of databases) {
    await requireHostAccessNow(deps, access, database, requireService(deps, database));
  }
  const stillAllowed = databases.map((database) => holdToRequester(deps, access, database));
  return async () => {
    for (const check of stillAllowed) {
      await check();
    }
  };
}

/** What a deployment is asked for with. */
export interface AskedVersion {
  tag?: string;
  force?: boolean;
  /** Finds what the build it is asked for by made. Looked for again when its turn comes. */
  made?: () => LinkMade;
}

/** The version to put in place, as the service is saved at that moment. */
interface Version {
  /** The tag it was asked for under, whether or not it is the saved one. */
  name: string | null;
  /** Null when it goes with the saved name. */
  image: { asked: string; saved: string } | null;
  digest: string | null;
  made: CheckedDeployRecord["made"];
}

const AS_SAVED: Version = { name: null, image: null, digest: null, made: null };

/** The name a build gave its image where this service gets its own from. It never changes to another image. */
function nameIn({ image, build, names }: LinkMade, target: ServiceTarget, saved: string): string {
  const repository = normalizeImageReference(saved);
  const found = names.find((name) => normalizeImageReference(name.repository) === repository);
  if (found === undefined) {
    throw conflict(
      "other_image",
      `${nameOf(target)} runs ${repository}, and build ${build} of ${image} was not sent there. A person chooses another image for a service, in its Source tab.`,
      { image: "Not the image this service runs" },
      { service: nameOf(target), repository, image, build },
    );
  }
  return found.tag;
}

function versionOf(target: ServiceTarget, record: ServiceRecord, { tag, made: find }: AskedVersion): Version {
  const { source } = record.spec;
  if (source?.type !== "image" || (tag === undefined && find === undefined)) {
    return AS_SAVED;
  }
  const saved = source.image;
  const made = find?.() ?? null;
  const name = made === null ? (tag ?? null) : nameIn(made, target, saved);
  const asked =
    name === null ? saved : made === null ? withTag(saved, name) : withExactly(saved, name, made.digest);
  return {
    name,
    image: asked === saved ? null : { asked, saved },
    digest: made?.digest ?? null,
    made: made === null ? null : { image: made.image, build: made.build, commit: made.commit },
  };
}

const newRecord = (
  deps: AppDeps,
  previousRelease: number | null,
  { name, image, made }: Version,
  known: Pick<CheckedDeployRecord["internal"], "sharers" | "others">,
): CheckedDeployRecord => ({
  reason: null,
  detail: null,
  tag: image === null ? null : name,
  image: null,
  made,
  originDetail: currentSource()?.detail ?? null,
  previousRelease,
  release: null,
  databases: [],
  scripts: [],
  simulated: deps.tools.kind === "fake",
  views: [],
  stillWorse: [],
  stillShown: [],
  notes: [],
  internal: { ...known, replaced: false, stopped: false, paused: [], ahead: {} },
});

/** All that is looked at before a deployment is queued, or told of. */
async function prepareStart(
  deps: AppDeps,
  target: ServiceTarget,
  asked: AskedVersion,
  { access }: Requester,
  check: Check,
) {
  const record = requireService(deps, target);
  const letThrough = (companions: readonly string[] = []) =>
    assertProgramMay(deps, access.principal, target, { companions });
  check(letThrough);
  assertTakesWhatIsSet(access.principal, { tag: asked.tag, force: asked.force });
  if (asked.tag !== undefined || asked.made !== undefined) {
    // Choosing what runs, which in a service that reaches the server is an administrator's.
    requireHostAccessFor(access, record);
    if (record.spec.source !== null && record.spec.source.type !== "image") {
      throw badRequest("validation_failed", "Some fields need attention.", {
        [asked.made === undefined ? "tag" : "image"]:
          "This service is built from its code, and runs no image of a registry",
      });
    }
  }
  const version = versionOf(target, record, asked);
  const involved = await prepare(deps, target);
  check(() => letThrough(namesIn(involved)));
  check(() => assertCapacityAllows(deps, target.projectName));
  const stillAllowed = await allowRestores(deps, heldFor(target, copiedOf(involved.databases)), access);
  check(() => assertNoneUnderWay(deps, target));
  return { record, version, involved, stillAllowed, letThrough };
}

const listed = (names: readonly string[]): string => names.join(", ");

/** What a deployment would do, in the words of whoever reads it before it is asked for. */
export async function describeCheckedDeploy(
  deps: AppDeps,
  target: ServiceTarget,
  asked: AskedVersion,
  requester: Requester,
  check: Check,
): Promise<string[]> {
  const { record, version, involved } = await prepareStart(deps, target, asked, requester, check);
  const { source } = record.spec;
  const saved = source?.type === "image" ? source.image : "what its code gives";
  const copied = copiedOf(involved.databases);
  const sites = sitesToCheck(deps, target, frontsInForce(deps, target));
  return [
    ...sites.map(
      ({ target: { serviceName }, paths }) =>
        `Open ${listed(paths)} of ${serviceName}, on a computer's screen and on a phone's`,
    ),
    ...copied.map((name) => `Copy the database ${name}`),
    `Put ${version.image?.asked ?? saved} in place on ${nameOf(target)}`,
    ...followingScripts(deps, target).map(
      ({ name }) => `Run the script "${name}", which follows a deployment`,
    ),
    "Open the same pages again, and compare",
    `Go back to version ${activeNumberOf(deps, record)}${copied.length === 0 ? "" : `, with ${listed(copied)} as before`}, if a page gets worse or a script fails`,
  ];
}

/** Queues a deployment that looks at the site before and after, and undoes itself when it got worse. */
export async function startCheckedDeploy(
  deps: AppDeps,
  target: ServiceTarget,
  asked: AskedVersion,
  requester: Requester,
): Promise<ActionRow> {
  const { version, involved, stillAllowed, letThrough } = await prepareStart(
    deps,
    target,
    asked,
    requester,
    forReal,
  );
  const { actorEmail } = requester;
  const held = heldFor(target, [...namesIn(involved), ...besideFronts(deps, target, involved.fronts)]);
  return deps.actions.enqueue({
    type: checkedDeployActionType,
    title: `Deploy ${nameOf(target)}${version.name === null ? "" : ` at ${version.name}`} and check it`,
    ...target,
    actorEmail,
    holds: held,
    run: async (ctx) => {
      letThrough();
      await stillAllowed();
      // Again, now that it is its turn: all of this was read before it was queued.
      const now = await prepare(deps, target);
      letThrough(namesIn(now));
      assertHeld(held, target, namesIn({ ...now, newcomers: onTheirWay(deps, target, now.newcomers) }));
      const service = requireService(deps, target);
      const wanted = versionOf(target, service, asked);
      const others = neighbours(deps, target.projectName, target.serviceName)
        .map(({ name }) => name)
        .filter((name) => !now.sharers.includes(name));
      const course = {
        id: ctx.id,
        target,
        record: newRecord(deps, activeNumberOf(deps, service), wanted, {
          sharers: marked(deps, target.projectName, now.sharers),
          others: marked(deps, target.projectName, others),
        }),
        fronts: frontsInForce(deps, target),
        sharers: now.sharers,
        actorEmail,
        finishedAt: null,
      };
      insertCheckedDeploy(deps.db, {
        id: ctx.id,
        ...target,
        status: "running",
        record: course.record,
        actorEmail: actorEmail ?? null,
        startedAt: new Date(deps.now()),
        finishedAt: null,
      });
      await new CheckedDeployment(deps, ctx, course).deploy({
        force: asked.force === true,
        image: wanted.image,
        digest: wanted.digest,
        databases: now.databases.map(({ service: name }) => name),
      });
    },
  });
}

/** Who works with its databases now, whoever did when they were copied. */
function sharersToday(
  { record: { databases } }: CheckedDeployRow,
  found: readonly ProjectDatabase[],
): string[] {
  const copied = new Set(databases.filter(({ backupId }) => backupId !== null).map(({ service }) => service));
  return sharersOf(found.filter(({ service }) => copied.has(service)));
}

/**
 * The other services whose pages it looked at. They say whether its way back worked, whatever is looked after
 * since: only their pages were seen before it.
 */
const comparedWith = ({ record }: CheckedDeployRow, { serviceName }: ServiceTarget): string[] =>
  [...new Set(record.views.map(({ service }) => service))].filter((name) => name !== serviceName);

/** Whether it can be undone without undoing the work of others. One that was begun is finished in any case. */
const mayRevert = (
  deps: Pick<AppDeps, "db">,
  record: ServiceRecord,
  row: CheckedDeployRow,
  found: readonly ProjectDatabase[],
): boolean =>
  canRevert(deps, record, row) &&
  (hasBegun(deps, record.projectName, row.record.databases) ||
    !joinedSince(deps, record.projectName, sharersToday(row, found), row.record.internal));

/** All that its way back touches: what it puts back, what works with it, and what an earlier try stopped. */
function namesInRevert(
  deps: AppDeps,
  target: ServiceTarget,
  row: CheckedDeployRow,
  found: readonly ProjectDatabase[],
): string[] {
  const { databases, internal } = row.record;
  return [
    ...databases.filter(({ backupId }) => backupId !== null).map(({ service }) => service),
    ...sharersToday(row, found),
    ...internal.paused.flatMap((id) => {
      const paused = findServiceById(deps.db, id);
      return paused?.projectName === target.projectName ? [paused.name] : [];
    }),
    ...stillThere(deps, target, comparedWith(row, target)),
  ];
}

const NOT_REVERTIBLE = () =>
  conflict(
    "checked_deploy_not_revertible",
    "This deployment can no longer be undone: something else was deployed since, or what was kept to go back is gone.",
  );

/** All that is looked at before a way back is queued, or told of. */
async function prepareRevert(
  deps: AppDeps,
  target: ServiceTarget,
  { id, confirm }: { id: string; confirm: string },
  { access }: Requester,
  check: Check,
) {
  const record = requireService(deps, target);
  // Going back changes what runs, which in a service that reaches the server is an administrator's.
  requireHostAccessFor(access, record);
  const row = requireRow(deps, target, id);
  const letThrough = (companions: readonly string[], accepted: boolean) =>
    assertProgramMay(deps, access.principal, target, { companions, accepted });
  check(() => letThrough([], false));
  if (confirm !== target.serviceName) {
    throw conflict("confirmation_mismatch", "Type the service's exact name to confirm.", {
      confirm: "Does not match the service's name",
    });
  }
  const { previousRelease, databases } = row.record;
  const found = await projectDatabases(deps, target, record);
  if (previousRelease === null || !mayRevert(deps, record, row, found)) {
    throw NOT_REVERTIBLE();
  }
  if (!isActive(deps, record, previousRelease)) {
    // Left half way, it goes on in any case: forward again, when that version can't follow any more.
    const evenIfItCannot = leftUndone(deps, record, row) !== null;
    await assertMayRunAgain(deps, target, previousRelease, access, { evenIfItCannot });
  }
  // Those that went back already too: they go forward again when the others can't follow.
  const copied = heldFor(
    target,
    databases.filter(({ backupId }) => backupId !== null).map(({ service }) => service),
  ).filter(({ projectName, serviceName }) => findService(deps.db, projectName, serviceName) !== undefined);
  for (const database of copied) {
    assertPasswordSettled(deps, database);
  }
  const copiedNames = copied.map(({ serviceName }) => serviceName);
  const touched = [
    ...namesInRevert(deps, target, row, found),
    ...(await newcomersTo(deps, target, copiedNames)),
  ];
  check(() => letThrough(touched, false));
  const stillAllowed = await allowRestores(deps, copied, access);
  check(() => assertNoneUnderWay(deps, target));
  return { row, previousRelease, copiedNames, touched, stillAllowed, letThrough };
}

interface AskedRevert {
  id: string;
  /** The service's exact name. */
  confirm: string;
}

/** What a way back would do, in the words of whoever reads it before it is asked for. */
export async function describeRevert(
  deps: AppDeps,
  target: ServiceTarget,
  asked: AskedRevert,
  requester: Requester,
  check: Check,
): Promise<string[]> {
  const { row, previousRelease, copiedNames } = await prepareRevert(deps, target, asked, requester, check);
  const image = row.record.image ?? "the version it runs";
  return [
    ...copiedNames.map(
      (name) => `Keep a copy of the database ${name}, then put it back as it was before the deployment`,
    ),
    `Put version ${previousRelease} of ${nameOf(target)} back in place of ${image}`,
    "Open its pages again, and say whether they are as before",
  ];
}

/** Queues the way back of one that was kept: its databases as they were, then the version from before. */
export async function revertCheckedDeploy(
  deps: AppDeps,
  target: ServiceTarget,
  asked: AskedRevert,
  requester: Requester,
): Promise<ActionRow> {
  const { row, copiedNames, touched, stillAllowed, letThrough } = await prepareRevert(
    deps,
    target,
    asked,
    requester,
    forReal,
  );
  const { id } = asked;
  const { actorEmail } = requester;
  const held = heldFor(target, [...touched, ...besideFronts(deps, target, comparedWith(row, target))]);
  return deps.actions.enqueue({
    type: checkedRevertActionType,
    title: `Undo the last deployment of ${nameOf(target)}`,
    ...target,
    actorEmail,
    holds: held,
    run: async (ctx) => {
      // Asking for it is what stops the pipelines of the project: this one goes on.
      letThrough([], true);
      await stillAllowed();
      const newcomers = await newcomersTo(deps, target, copiedNames);
      const now = await projectDatabases(deps, target, requireService(deps, target));
      const current = requireRow(deps, target, id);
      if (!mayRevert(deps, requireService(deps, target), current, now)) {
        throw NOT_REVERTIBLE();
      }
      const names = namesInRevert(deps, target, current, now);
      letThrough([...names, ...newcomers], true);
      assertHeld(held, target, [...names, ...onTheirWay(deps, target, newcomers)]);
      await new CheckedDeployment(deps, ctx, {
        id,
        target,
        record: current.record,
        fronts: comparedWith(current, target),
        sharers: sharersToday(current, now),
        actorEmail,
        finishedAt: current.finishedAt,
      }).revert();
    },
  });
}
