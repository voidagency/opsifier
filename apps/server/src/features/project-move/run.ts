import { pipeline as chain, type Readable, Transform } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { and, eq, inArray } from "drizzle-orm";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { domains, type MovingService, nodeServices, siteRelays } from "../../core/db/schema";
import { AppError } from "../../core/errors";
import { LINK_PREFIX, type LinkService, linkServices } from "../../core/link/protocol";
import { describeFailure, humanSize } from "../backups/run";
import { directVisitorsOf } from "../direct-visitors/visitors";
import { bringProject, factsOf, listNodeServices } from "../nodes/directory";
import { nodesOf } from "../nodes/manager";
import { findNode } from "../nodes/repo";
import { isAway } from "../nodes/work";
import { privateNetworkOf } from "../private-network/network";
import { readProject } from "../private-network/plan";
import { reachTiming } from "../private-network/reach";
import { isNetworked, serverAddress, setNetworked } from "../private-network/repo";
import { serversApartFrom } from "../private-network/service";
import { qualifiedName } from "../services/compile";
import { listServiceRecords } from "../services/repo";
import { writeProxyConfig } from "../services/service";
import { siteRelaysOf } from "../site-relay/panel";
import { dropSiteRelaysOf, saveSiteRelay } from "../site-relay/repo";
import { type Call, usersOf } from "./connections";
import { allTogether, type MoveContext } from "./context";
import { targetOf } from "./files";
import { projectMoving } from "./hold";
import { doorsBetween, planMove, reachBoth, type Way } from "./plan";
import {
  findMove,
  findOpenMove,
  insertMove,
  isGone,
  isOnItsWay,
  type MoveRow,
  type ServerId,
  serversOf,
  staysThere,
  updateMove,
} from "./repo";
import { type Side, sideOf } from "./side";
import type { MovingFile, PackedProject, PackedService, Probed, StartedAgain } from "./wire";

/** Shortened in tests. */
export const moveTiming = {
  /** How often a long copy says how far it is. */
  progressMs: 15_000,
  /** How long the sites have to answer as they did before the move is given up on. */
  answerLimitMs: 5 * 60_000,
  /** The same once everything is back where it was, before what still doesn't answer is told. */
  backLimitMs: 2 * 60_000,
  /** How long the servers of a project have to meet the one a service went to before those that don't are told. */
  meetLimitMs: 20_000,
  askEveryMs: 5_000,
};
const SERVICES_LIMITS = { maxBytes: 4 * 1024 * 1024, timeoutMs: 30_000 };

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Why a move goes back. What runs on a server that can't be reached goes on running, as is said of one
 * everywhere else, but not what was about to leave it.
 */
const whyItStopped = (error: unknown): string =>
  isAway(error) && error instanceof AppError && error.params?.node !== undefined
    ? `${error.params.node} went away meanwhile.`
    : reasonOf(error);

/**
 * The routes of a project's services on this server, as its move has them by now: one that has arrived gets
 * its visitors, and an app that waits for what it calls lets nobody in.
 */
async function writeRoutes(deps: AppDeps, project: string): Promise<void> {
  for (const { name, spec } of listServiceRecords(deps.db, project)) {
    await writeProxyConfig(deps, targetOf({ project, service: name }), spec);
  }
}

/** What a move works with until everything changes hands. */
interface Journey {
  move: MoveRow;
  from: Side;
  to: Side;
  /** These two, then those that only have apps that stop for it. */
  sides: Side[];
  calls: readonly Call[];
  /** Those that `to` has to have met before anything stops. */
  meets: readonly ServerId[];
  /** Whether something that moves and something that stays can't do without each other. */
  needed: boolean;
  /** What the sites answered before anything stopped, once they were asked. */
  before: Map<Side, Probed[]>;
}

/** Takes what a project has on one server to another, or one service of it, or leaves it where it was. */
export async function moveProject(
  deps: AppDeps,
  { project, way }: { project: string; way: Way },
  ctx: ActionContext,
): Promise<void> {
  const { db } = deps;
  ctx.phase("move-check");
  const { plan, services, calls, meets } = await planMove(deps, project, way, ctx);
  if (plan.blockers.length > 0) {
    throw new Error(`Nothing was moved. ${plan.blockers.map(({ message }) => message).join(" ")}`);
  }
  for (const { message } of plan.warnings) {
    ctx.log(`Note: ${message}`);
  }
  ctx.log(
    `Moving ${services.map(({ name }) => name).join(", ")} from ${plan.from} to ${plan.to}, with ${humanSize(plan.volumeBytes)} of data`,
  );
  if (plan.restarts.length > 0) {
    ctx.log(
      `Stopped meanwhile, for calling what moves: ${plan.restarts.map((app) => app.service).join(", ")}`,
    );
  }

  const ids = identifiersOf(deps, project, way.from);
  const now = new Date(deps.now());
  const { turnsOn } = plan.privateNetwork;
  const move = db.transaction((tx) => {
    if (findOpenMove(tx, project) !== undefined) {
      throw projectMoving(project);
    }
    if (way.to !== null) {
      bringProject(tx, way.to, project, now);
    }
    if (turnsOn) {
      setNetworked(tx, project, true, now);
    }
    return insertMove(tx, {
      id: ctx.id,
      projectName: project,
      fromNode: way.from,
      toNode: way.to,
      services: services.map(({ name, running }): MovingService => {
        const id = ids.get(name);
        if (id === undefined) {
          throw new Error(`${name} is not there any more.`);
        }
        return { id, name, running };
      }),
      service: way.service,
      users: usersOf(calls, new Set(services.map(({ name }) => name))),
      turnedNetworkOn: turnsOn,
      step: "prepare",
      actionId: ctx.id,
      createdAt: now,
      updatedAt: now,
    });
  });

  const before: Journey["before"] = new Map();
  try {
    const { from, to } = await reachBoth(deps, way);
    await bringNamesBack(deps, way, project, new Set(services.map(({ name }) => name)), ctx);
    const others = serversOf(move).filter((id) => id !== way.from && id !== way.to);
    const sides = [from, to, ...others.flatMap((id) => sideOf(deps, id) ?? [])];
    const { needed } = plan.privateNetwork;
    await takeOver(deps, { move, from, to, sides, calls, meets, needed, before }, ctx);
  } catch (error) {
    // Past the switch there is no going back: they run on the other server by now.
    const reached = findMove(db, move.id);
    if (reached !== undefined && isOnItsWay(reached)) {
      const left = await goBack(deps, reached, ctx, before);
      throw new Error(`${whyItStopped(error)} ${left}`, { cause: error });
    }
    throw error;
  }
  await finishMove(deps, move, ctx);
}

/**
 * Visitors who go straight to the server the project leaves would find nothing there, until every resolver
 * forgot the way. They come through this panel's server before anything stops, which follows the move.
 */
async function bringNamesBack(
  deps: AppDeps,
  way: Way,
  project: string,
  moving: ReadonlySet<string>,
  ctx: ActionContext,
): Promise<void> {
  const node = way.from === null ? undefined : findNode(deps.db, way.from);
  if (node === undefined) {
    return;
  }
  const visitors = directVisitorsOf(deps);
  const names = await visitors.sentAmong(node, ({ services }) =>
    services.some((one) => one.project === project && moving.has(one.service)),
  );
  if (names.length > 0) {
    ctx.phase("move-names");
    await visitors.bringBack(node, names, null, ctx);
  }
}

/** The identifiers of a project's services on one server, by their names. */
function identifiersOf(deps: AppDeps, project: string, server: ServerId): Map<string, string> {
  const rows =
    server === null
      ? listServiceRecords(deps.db, project).map(({ id, name }) => ({ id, name }))
      : listNodeServices(deps.db, { project, nodeId: server }).map(({ serviceId, name }) => ({
          id: serviceId,
          name,
        }));
  return new Map(rows.flatMap(({ id, name }) => (id === null ? [] : [[name, id] as const])));
}

const aboutOf = (move: MoveRow) => ({ move: move.id, project: move.projectName });

/**
 * Puts the private network of the project in line with where everything is by now, on some of its servers.
 * Its others get there by themselves: nothing of theirs waits for it.
 */
async function settleNetwork(
  deps: AppDeps,
  move: MoveRow,
  sides: readonly Side[],
  ctx: MoveContext,
): Promise<void> {
  if (!isNetworked(deps.db, move.projectName)) {
    return;
  }
  await allTogether(sides, ctx, async (side, own) => {
    await side.tell();
    try {
      await side.run("network", aboutOf(move), own);
    } catch (error) {
      own.signal.throwIfAborted();
      throw isAway(error)
        ? error
        : new Error(`The private network is not in place on ${side.label}: ${reasonOf(error)}`, {
            cause: error,
          });
    }
  });
}

/** Takes a move one step further, and has the servers it concerns know before anything is done about it. */
async function enter(deps: AppDeps, { move, sides }: Journey, step: MoveRow["step"]): Promise<void> {
  updateMove(deps.db, move.id, { step }, new Date(deps.now()));
  await writeRoutes(deps, move.projectName);
  await Promise.all(sides.map((side) => side.tell()));
}

const isMoving = ({ services }: MoveRow, { id }: { id: string }): boolean =>
  services.some((service) => service.id === id);

/** The apps of a server that stop for what they call, as its operations take them. */
const usersOn = ({ users }: MoveRow, server: ServerId): Array<MovingService & { steady: boolean }> =>
  users
    .filter((user) => user.server === server)
    .map(({ id, name, running }) => ({ id, name, running: true, steady: running }));

/**
 * Makes sure, while everything still runs, that what is about to be apart will find each other: the servers
 * meet, and what moves reaches what it leaves behind from where it is going.
 */
async function meetAhead(deps: AppDeps, journey: Journey, ctx: MoveContext): Promise<void> {
  const { move, to, sides, calls, meets, needed } = journey;
  // One that only has something that what moves calls is no other part of it, and has to let it in too.
  const others = meets.filter((id) => !sides.some((side) => side.id === id));
  const all = [...sides, ...others.flatMap((id) => sideOf(deps, id) ?? [])];
  await settleNetwork(deps, move, all, ctx);
  if (meets.length === 0) {
    return;
  }
  const about = aboutOf(move);
  const without = needed ? "" : " It can also be moved without the private network.";
  const met = all.filter(({ id }) => meets.includes(id));
  const names = met.map(({ label }) => label).join(" and ");
  ctx.log(`Waiting until ${to.label} meets ${names} on the private network`);
  const addressOf = (server: ServerId): string => {
    const address = serverAddress(deps.db, server);
    if (address === null) {
      throw new Error("The private network has no address left to give.");
    }
    return address;
  };
  const byAddress = new Map(meets.map((server) => [addressOf(server), server]));
  const missing: string[] = [];
  // Asked at both ends, since only the one that has something wrong with it can say what.
  await allTogether([to, ...met], ctx, async (side, own) => {
    const addresses = side === to ? [...byAddress.keys()] : [addressOf(to.id)];
    try {
      const answer = await side.run("meet", { ...about, addresses }, own);
      if (side === to) {
        missing.push(...answer.missing);
      }
    } catch (error) {
      own.signal.throwIfAborted();
      throw error instanceof AppError && error.code === "no_wireguard"
        ? new Error(
            `The kernel of ${side.label} has no WireGuard, which the private network is made of. It takes Linux 5.6 or later.${without}`,
            { cause: error },
          )
        : error;
    }
  });
  const [unmet] = missing.flatMap((address) => all.filter(({ id }) => id === byAddress.get(address)));
  if (unmet !== undefined) {
    throw new Error(
      `${to.label} and ${unmet.label} can't meet on the private network. ${doorsBetween(deps, unmet.id, to.id).message}${without}`,
    );
  }

  const left = calls.filter(({ caller, called }) => isMoving(move, caller) && called.server !== to.id);
  const unreached = await reachFrom(to, move, calledIn(left), ctx);
  if (unreached.length > 0) {
    throw new Error(`From ${to.label}, nothing answers under the name of ${unreached.join(" and ")}.`);
  }
  ctx.log(`${to.label} meets ${names} on the private network`);
}

/** A service as it is asked for from another server. */
interface Reachable {
  id: string;
  name: string;
  port: number;
}

/** What is called in these calls, and runs. */
const calledIn = (calls: readonly Call[]): Reachable[] => [
  ...new Map(
    calls.flatMap(({ called: { id, name, port, running } }) =>
      port === null || running !== true ? [] : [[id, { id, name, port }] as const],
    ),
  ).values(),
];

/** Asks from a server for services that others run. Answers those that can't be reached. */
async function reachFrom(
  side: Side,
  move: MoveRow,
  services: Reachable[],
  ctx: MoveContext,
): Promise<string[]> {
  if (services.length === 0) {
    return [];
  }
  return (await side.run("reach", { ...aboutOf(move), services }, ctx)).missing;
}

/** Everything up to the moment the services count as the other server's. */
async function takeOver(deps: AppDeps, journey: Journey, ctx: ActionContext): Promise<void> {
  const { move, from, to, sides, calls } = journey;
  const about = aboutOf(move);
  const { services, users } = move;

  ctx.phase("move-prepare");
  for (const side of sides) {
    await side.tell();
    await side.run("quiet", about, ctx);
  }
  await meetAhead(deps, journey, ctx);
  const packed = await from.run("pack", { ...about, services }, ctx);
  assertAsked(packed, services, from);
  await to.run("receive", { ...about, ...packed }, ctx);
  for (const service of packed.services.filter(({ uploaded }) => uploaded)) {
    await transfer(from, to, fileOf(about, service, "archive"), ctx);
  }
  // Fetched and built ahead, so that the sites are only away for as long as their data travels.
  for (const { name, version, running } of packed.services) {
    if (running) {
      ctx.log(`${name}: getting its image ready on ${to.label}`);
      await to.run("prepare", { ...about, service: name, version }, ctx);
    }
  }
  const askSites = async (side: Side, asked: MovingService[]): Promise<Probed[]> => {
    const { sites } =
      asked.length === 0 ? { sites: [] } : await side.run("probe", { ...about, services: asked }, ctx);
    for (const site of sites) {
      ctx.log(`${site.url} answers ${sayStatus(site.status)} on ${side.label}`);
    }
    return sites;
  };
  const before = await askSites(from, services);
  const usersBefore = new Map<Side, Probed[]>();
  for (const side of sides) {
    const answered = await askSites(side, usersOn(move, side.id));
    usersBefore.set(side, answered);
    journey.before.set(side, side === from ? [...before, ...answered] : answered);
  }

  ctx.phase("move-stop");
  await enter(deps, journey, "copy");
  const isDatabase = new Set(packed.services.filter(({ database }) => database).map(({ name }) => name));
  await allTogether(sides, ctx, async (side, own) => {
    const apps = side === from ? services.filter(({ name }) => !isDatabase.has(name)) : [];
    const stopping = [...usersOn(move, side.id), ...apps];
    if (stopping.length > 0) {
      await side.run("stop", { ...about, services: stopping }, own);
    }
  });
  await settleNetwork(deps, move, sides, ctx);

  ctx.phase("move-copy");
  await copyData(packed, from, to, about, services, ctx);

  ctx.phase("move-start");
  // Databases first, and what doesn't wait for another one at the same time: the sites are away meanwhile.
  for (const database of [true, false]) {
    const together = packed.services.filter((service) => service.database === database);
    if (together.length > 0) {
      await to.run(
        "start",
        {
          ...about,
          services: together.map(({ name, version, running, domains: rows }) => ({
            name,
            version,
            running,
            domains: rows,
          })),
        },
        ctx,
      );
    }
  }
  // One that calls an app which waits for it in turn can't be judged before that one is back.
  const isUser = new Set(users.map(({ id }) => id));
  const inTurn = new Set(
    calls
      .filter(({ caller, called }) => isMoving(move, caller) && isUser.has(called.id))
      .map((call) => call.caller.name),
  );
  const [first, second] = [false, true].map((late) =>
    before.filter(({ service }) => inTurn.has(service) === late),
  );
  await awaitSites(first ?? [], to, `on ${to.label}`, { ...about, services }, ctx);

  if (users.length > 0) {
    ctx.phase("move-join");
    await enter(deps, journey, "join");
    await settleNetwork(deps, move, sides, ctx);
    const where = `with ${services.map(({ name }) => name).join(", ")} on ${to.label}`;
    await allTogether(sides, ctx, async (side, own) => {
      const waiting = usersOn(move, side.id);
      if (waiting.length === 0) {
        return;
      }
      const theirs = calls.filter(({ caller }) => waiting.some(({ id }) => id === caller.id));
      const unreached = side === to ? [] : await reachFrom(side, move, calledIn(theirs), own);
      if (unreached.length > 0) {
        throw new Error(`From ${side.label}, nothing answers under the name of ${unreached.join(" and ")}.`);
      }
      const again = await side.run("wake", { ...about, services: waiting }, own);
      const missing = [...again.failed, ...again.waiting.map(sayWhy)];
      if (missing.length > 0) {
        throw new Error(notAll(missing));
      }
      await awaitSites(usersBefore.get(side) ?? [], side, where, { ...about, services: waiting }, own);
    });
    await awaitSites(second ?? [], to, `on ${to.label}`, { ...about, services }, ctx);
  }

  const arrived = move.toNode === null ? [] : await arrivalsOn(deps, move);
  ctx.signal.throwIfAborted();
  ctx.commit();
  switchOver(deps, move, packed, arrived);
  ctx.log(
    move.service === null
      ? `${move.projectName} runs on ${to.label} from now on`
      : `${move.service} runs on ${to.label} from now on`,
  );
}

/**
 * What a server hands over becomes the other one's own, by the names and the identifiers it says. It is held
 * to those it was asked for: it could name services that the other one has, and have them run something else.
 */
function assertAsked(packed: PackedProject, asked: readonly MovingService[], from: Side): void {
  const namesOf = (services: ReadonlyArray<{ id: string; name: string }>) =>
    services
      .map(({ id, name }) => `${id} ${name}`)
      .sort()
      .join("\n");
  if (namesOf(packed.services) !== namesOf(asked)) {
    throw new Error(`${from.label} did not hand over what it was asked for.`);
  }
}

const fileOf = (
  about: { move: string; project: string },
  service: Pick<PackedService, "name">,
  kind: MovingFile["kind"],
  name = "",
): MovingFile => ({ ...about, service: service.name, kind, name });

/**
 * Nothing writes to what is copied: apps are stopped by now, and databases stop once they are exported. One that
 * was down already only runs for its export.
 */
async function copyData(
  packed: PackedProject,
  from: Side,
  to: Side,
  about: { move: string; project: string },
  services: readonly MovingService[],
  ctx: MoveContext,
): Promise<void> {
  for (const service of packed.services) {
    const { name, version, running } = service;
    for (const volume of service.volumes) {
      if (service.database) {
        continue;
      }
      await transfer(from, to, fileOf(about, service, "volume", volume.name), ctx);
    }
    if (!service.database || (!running && !service.exported)) {
      continue;
    }
    if (service.exported) {
      ctx.log(`${name}: exporting its data`);
      const { bytes } = await from.run("export", { ...about, service: name }, ctx);
      ctx.log(`${name}: exported ${humanSize(bytes)}`);
      const copied = await transfer(from, to, fileOf(about, service, "export"), ctx);
      if (copied !== bytes) {
        throw new Error(`${name}: ${copied} bytes of its export arrived, of ${bytes}.`);
      }
    }
    if (running) {
      await from.run("stop", { ...about, services: services.filter((entry) => entry.name === name) }, ctx);
    }
    if (service.exported) {
      await to.run("load", { ...about, service: name, version }, ctx);
    }
  }
}

class Counter extends Transform {
  bytes = 0;

  override _transform(chunk: Buffer, _encoding: string, done: (error: null, chunk: Buffer) => void): void {
    this.bytes += chunk.length;
    done(null, chunk);
  }
}

/** Sends one file or folder over. Answers how much it holds, as the other server counted it. */
async function transfer(from: Side, to: Side, file: MovingFile, ctx: MoveContext): Promise<number> {
  const what = { volume: `volume ${file.name}`, archive: "uploaded archive", export: "export" }[file.kind];
  const label = `${file.service}: ${what}`;
  const counter = new Counter({ highWaterMark: 1 << 20 });
  let cut: unknown;
  const bytes: Readable = await from.read(file, ctx);
  chain(bytes, counter, (error) => {
    cut = error;
  });
  const progress = setInterval(
    () => ctx.log(`${label}: ${humanSize(counter.bytes)} sent so far, compressed`),
    moveTiming.progressMs,
  );
  progress.unref();
  try {
    const written = await to.write(file, counter, ctx);
    ctx.log(
      `${label}: copied ${humanSize(written.bytes)}${file.kind === "volume" ? ` in ${written.entries} entries` : ""}`,
    );
    return written.bytes;
  } catch (error) {
    ctx.signal.throwIfAborted();
    // What went wrong where it was read says more than what the other end made of it.
    const reason = isAway(error) || cut === undefined ? error : cut;
    throw isAway(reason)
      ? reason
      : new Error(`${label} could not be copied: ${describeFailure(reason)}`, { cause: error });
  } finally {
    clearInterval(progress);
    counter.destroy();
    bytes.destroy();
  }
}

const sayStatus = (status: number | null): string =>
  status === null ? "something that can't be told" : status === 0 ? "nothing" : `${status}`;

const isWell = ({ status }: Probed): boolean => status !== null && status > 0 && status < 500;

/** A page that was there, and is refused or missing now, tells of something that didn't follow. */
const isAsWell = (now: Probed, before: Probed): boolean =>
  isWell(now) && ((now.status ?? 0) < 400 || (before.status ?? 0) >= 400);

/** Waits until each site that answered before does as well now, and fails for one that never does. */
async function awaitSites(
  before: readonly Probed[],
  side: Side,
  where: string,
  asked: { move: string; project: string; services: MovingService[] },
  ctx: MoveContext,
  limitMs = moveTiming.answerLimitMs,
): Promise<void> {
  const deadline = performance.now() + limitMs;
  const said = new Map<string, number>();
  let waiting = before.filter(isWell);
  while (waiting.length > 0) {
    const names = new Set(waiting.map(({ service }) => service));
    const { sites } = await side.run(
      "probe",
      { ...asked, services: asked.services.filter(({ name }) => names.has(name)) },
      ctx,
    );
    const now = new Map(sites.map((site) => [site.service, site]));
    waiting = waiting.filter((was) => {
      const { service, url } = was;
      const site = now.get(service);
      if (site === undefined || site.status === null) {
        ctx.log(`${url}: could not check what it answers ${where}`);
        return false;
      }
      if (isAsWell(site, was)) {
        ctx.log(`${url} answers ${site.status} ${where}`);
        return false;
      }
      if (said.get(service) !== site.status) {
        const seconds = Math.max(0, Math.round((deadline - performance.now()) / 1000));
        ctx.log(
          `${url} answers ${sayStatus(site.status)} ${where} so far. Asking again for up to ${seconds} s`,
        );
        said.set(service, site.status);
      }
      return true;
    });
    if (waiting.length === 0) {
      return;
    }
    if (performance.now() >= deadline) {
      const [first] = waiting;
      const last = first === undefined ? undefined : now.get(first.service);
      throw new Error(
        `${first?.url} answered ${first?.status} before, and ${sayStatus(last?.status ?? 0)} ${where}.`,
      );
    }
    await sleep(moveTiming.askEveryMs, undefined, { signal: ctx.signal });
  }
}

/** The services as the node that has them now describes them, for this panel's directory. */
async function arrivalsOn(deps: AppDeps, move: MoveRow): Promise<LinkService[]> {
  const remote = move.toNode === null ? undefined : nodesOf(deps).find(move.toNode);
  if (remote === undefined) {
    throw new Error("The other server was removed meanwhile.");
  }
  const { services } = await remote.client.json(linkServices, {
    path: `${LINK_PREFIX}/services`,
    ...SERVICES_LIMITS,
  });
  return move.services.map(({ id, name }) => {
    const found = services.find(
      (service) =>
        service.id === id &&
        service.summary.projectName === move.projectName &&
        service.summary.name === name,
    );
    if (found === undefined) {
      throw new Error(`${name} is not on the other server after all.`);
    }
    return found;
  });
}

/**
 * The moment everything changes hands, all at once: requests, visitors and what the services do by
 * themselves go to the other server from here on.
 */
function switchOver(
  deps: AppDeps,
  move: MoveRow,
  packed: PackedProject,
  arrived: readonly LinkService[],
): void {
  const now = new Date(deps.now());
  const { projectName, fromNode, toNode } = move;
  const names = move.services.map(({ name }) => name);
  const ids = move.services.map(({ id }) => id);
  deps.db.transaction((tx) => {
    updateMove(tx, move.id, { step: "clear", users: [] }, now);
    if (fromNode === null) {
      tx.delete(domains)
        .where(and(eq(domains.projectName, projectName), inArray(domains.serviceName, names)))
        .run();
    } else {
      tx.delete(nodeServices)
        .where(
          and(
            eq(nodeServices.nodeId, fromNode),
            eq(nodeServices.projectName, projectName),
            inArray(nodeServices.name, names),
          ),
        )
        .run();
    }
    if (toNode === null) {
      dropSiteRelaysOf(tx, ids);
      return;
    }
    for (const service of arrived) {
      const values = { nodeId: toNode, ...factsOf(service), reservedAt: null, updatedAt: now };
      tx.insert(nodeServices)
        .values({ projectName, name: service.summary.name, ...values })
        .onConflictDoUpdate({ target: [nodeServices.projectName, nodeServices.name], set: values })
        .run();
    }
    if (fromNode === null) {
      passVisitorsOn(tx, packed, now);
    } else {
      tx.update(siteRelays)
        .set({ moved: true, direct: false })
        .where(inArray(siteRelays.serviceId, ids))
        .run();
    }
  });
}

/** Whoever comes to this server for these sites goes on being served: their names still lead here. */
function passVisitorsOn(db: DbHandle, packed: PackedProject, now: Date): void {
  for (const { id, domains: rows } of packed.services) {
    for (const { host, path, wildcard, https, certificateResolver } of rows) {
      saveSiteRelay(db, {
        host,
        path,
        wildcard,
        https,
        serviceId: id,
        certificateResolver,
        moved: true,
        direct: false,
        createdAt: now,
      });
    }
  }
}

/** What has to go on whatever becomes of the Action: a move is never left halfway for having been cancelled. */
const calmly = (ctx: MoveContext): MoveContext => ({ log: ctx.log, signal: new AbortController().signal });

/** How something that is not this server's to decide went, when it did not go through. */
type Outcome = { away: string } | { failed: string } | null;

/** Says what went wrong, and tells a server that has to be back first from one that answered. */
async function tryOn(
  deps: AppDeps,
  server: ServerId,
  ctx: MoveContext,
  work: (side: Side) => Promise<unknown>,
): Promise<Outcome> {
  const side = sideOf(deps, server);
  if (side === null) {
    // Removed from this panel meanwhile: what it has is no longer this panel's.
    return null;
  }
  try {
    await side.tell();
    await work(side);
    return null;
  } catch (error) {
    const away = isAway(error);
    ctx.log(
      away ? `${side.label} can't be reached from here right now` : `${side.label}: ${reasonOf(error)}`,
    );
    return away ? { away: side.label } : { failed: reasonOf(error) };
  }
}

const failuresOf = (outcomes: readonly Outcome[]): string[] =>
  outcomes.flatMap((outcome) => (outcome !== null && "failed" in outcome ? [outcome.failed] : []));

const awayOf = (outcomes: readonly Outcome[]): string[] =>
  outcomes.flatMap((outcome) => (outcome !== null && "away" in outcome ? [outcome.away] : []));

const STARTED_AGAIN = "Everything was started again where it was.";
/** Adds the apps that are still stopped for what moved, and for how long, to what is said of the rest. */
const sayWaiting = (said: string, { users }: MoveRow, until: string): string =>
  users.length === 0
    ? said
    : [
        said.replace(STARTED_AGAIN, "What was moving was started again where it was."),
        ...users.map(({ name }) => `${name} stays stopped ${until}.`),
      ].join(" ");

const NOWHERE_TO_GO = "The server they were leaving is not in this panel any more.";
const notAll = (reasons: readonly string[]): string =>
  `Not everything could be started again. ${reasons.join(" ")}`;
const sayWhy = ({ service, reason }: StartedAgain["waiting"][number]): string => `${service}: ${reason}`;

/** Whether the sites answer again as they did, now that everything is back. Answers in a sentence. */
async function sayHowItRuns(
  move: MoveRow,
  before: ReadonlyMap<Side, readonly Probed[]>,
  ctx: MoveContext,
): Promise<string> {
  const failed: string[] = [];
  await Promise.all(
    [...before].map(async ([side, sites]) => {
      const services = [...(side.id === move.fromNode ? move.services : []), ...usersOn(move, side.id)];
      const asked = { ...aboutOf(move), services };
      try {
        await awaitSites(sites, side, "now that it is back", asked, ctx, moveTiming.backLimitMs);
      } catch (error) {
        failed.push(reasonOf(error));
      }
    }),
  );
  return failed.length === 0 ? "Everything runs again where it was." : [STARTED_AGAIN, ...failed].join(" ");
}

/**
 * Puts everything back where it was: first what people use, then what was made of it on the other server.
 * What can't be done now, for want of a server to ask, is done as soon as that server is back. Answers in
 * a sentence how that went, as far as the sites themselves when it is known what they answered `before`.
 */
export async function goBack(
  deps: AppDeps,
  reached: MoveRow,
  ctx: ActionContext,
  before: ReadonlyMap<Side, readonly Probed[]> = new Map(),
): Promise<string> {
  const { projectName, services, fromNode, toNode } = reached;
  const calm = calmly(ctx);
  const asked = { ...aboutOf(reached), services };
  const isLost = isGone(deps.db, fromNode);
  const change = (changes: Parameters<typeof updateMove>[2]) =>
    updateMove(deps.db, reached.id, changes, new Date(deps.now()));
  /** From here on the services are where they were for everybody, and the network is as it was. */
  const giveBack = (changes: Parameters<typeof updateMove>[2]): MoveRow =>
    deps.db.transaction((tx) => {
      const now = new Date(deps.now());
      if (reached.turnedNetworkOn) {
        setNetworked(tx, projectName, false, now);
      }
      return updateMove(tx, reached.id, { ...changes, step: "discard", turnedNetworkOn: false }, now);
    });

  if (staysThere(deps.db, reached)) {
    return keepThere(deps, reached, ctx);
  }
  ctx.phase("move-undo");
  let move = reached;
  let left = isLost ? NOWHERE_TO_GO : STARTED_AGAIN;
  if (move.step === "prepare") {
    left = "Nothing was stopped.";
    move = giveBack({ users: [] });
  }
  if (move.step === "join") {
    // Some of them may run by now, with what is about to go. They start over with what was there before.
    move = change({ step: "copy" });
    await writeRoutes(deps, projectName);
    await Promise.all(
      [...new Set(move.users.map(({ server }) => server))].map((server) =>
        tryOn(deps, server, calm, (side) =>
          side.run("stop", { ...asked, services: usersOn(move, server) }, calm),
        ),
      ),
    );
    // What answers for it from the other server goes first: it is about to answer for itself again.
    await Promise.all(
      serversOf(move).map((server) =>
        tryOn(deps, server, calm, (side) => settleNetwork(deps, move, [side], calm)),
      ),
    );
  }
  if (move.step === "copy") {
    ctx.log("Putting everything back where it was");
    let again: StartedAgain = { failed: [], waiting: [] };
    const outcome = await tryOn(deps, fromNode, calm, async (side) => {
      again = await side.run("resume", asked, calm);
    });
    if (outcome !== null && "away" in outcome) {
      return `${outcome.away} can't be reached: its services are started again there as soon as it is back.`;
    }
    const missing = [...failuresOf([outcome]), ...again.waiting.map(sayWhy)];
    if (missing.length > 0) {
      // Stopped, or out of reach of everything: nobody would find out from what the panel shows.
      return `${notAll([...again.failed, ...missing])} It is tried again in a moment.`;
    }
    left = again.failed.length > 0 ? notAll(again.failed) : left;
    move = giveBack({});
  }

  const failed: string[] = [];
  // What stays on the other server says nothing of how it runs here.
  const kept: string[] = [];
  const sayAll = (...said: readonly string[]): string => [...said, ...kept].join(" ");
  if (move.step === "discard") {
    // Where the copies are, their names still lead to them.
    move = await wakeUsers(deps, move, (server) => server !== toNode, failed, calm);
    const outcome = await tryOn(deps, toNode, calm, async (side) => {
      const { kept: names } = await side.run("discard", { ...asked, last: isLost }, calm);
      if (names.length > 0) {
        const why = isLost ? "nothing else has it any more" : "something may have been written to it there";
        kept.push(
          `What was copied of ${names.join(", ")} is kept on ${side.label}, as ${why}. Delete it under Monitor, Storage, once nobody needs it.`,
        );
      }
    });
    left = [left, ...failed].join(" ");
    if (outcome !== null) {
      const rest =
        "away" in outcome
          ? `${outcome.away} can't be reached: the copies on it go as soon as it is back.`
          : `The copies on the other server could not all be removed: ${outcome.failed}`;
      return sayWaiting(sayAll(left, rest), move, "until then");
    }
    move = change({ step: "restart" });
  }
  const late: string[] = [];
  move = await wakeUsers(deps, move, () => true, late, calm);
  left = [left, ...late].join(" ");
  if (move.users.length > 0) {
    return sayWaiting(sayAll(left), move, "until the server it is on is back");
  }
  change({ step: "undone", finishedAt: new Date(deps.now()) });
  await catchUp(deps, reached, calm);
  // Somebody who gave it up doesn't wait for its sites, and has them in front of them.
  return sayAll(
    left === STARTED_AGAIN && before.size > 0 && !ctx.signal.aborted
      ? await sayHowItRuns(reached, before, ctx)
      : left,
  );
}

/**
 * The server they were leaving is not in this panel any more, so what has arrived on the other one is all that
 * is left of them here. It stays, whole or not, and they are that server's from now on.
 */
async function keepThere(deps: AppDeps, move: MoveRow, ctx: ActionContext): Promise<string> {
  const { services, toNode } = move;
  const calm = calmly(ctx);
  const names = services.map(({ name }) => name).join(", ");
  let whole = false;
  const outcome = await tryOn(deps, toNode, calm, async (side) => {
    ({ whole } = await side.run("keep", { ...aboutOf(move), services }, calm));
  });
  if (outcome !== null) {
    const why = "away" in outcome ? `${outcome.away} can't be reached.` : outcome.failed;
    return `${NOWHERE_TO_GO} What had arrived of ${names} on the other one is kept there. ${why}`;
  }
  const kept = deps.db.transaction((tx) => {
    if (toNode === null) {
      dropSiteRelaysOf(
        tx,
        services.map(({ id }) => id),
      );
    }
    return updateMove(tx, move.id, { step: "clear" }, new Date(deps.now()));
  });
  await finishMove(deps, kept, ctx);
  return whole
    ? `${NOWHERE_TO_GO} All of their data had arrived, so they stay on the other one: ${names}. Start those that don't run, and look at their domains.`
    : `${NOWHERE_TO_GO} Not everything had arrived. What had is kept on the other one: ${names}. Look at the data and the domains before you start them.`;
}

/** What was moving and runs on another server than this one now, whichever way the move went, and on which. */
function runningElsewhere(
  deps: AppDeps,
  move: MoveRow,
  server: ServerId,
): { services: Reachable[]; servers: ServerId[] } {
  const placed = isNetworked(deps.db, move.projectName)
    ? readProject(deps.db, move.projectName).services.filter(
        (service) =>
          service.server !== server && move.services.some(({ id, running }) => running && id === service.id),
      )
    : [];
  return {
    services: placed.flatMap(({ id, name, endpoint }) => {
      const port = endpoint?.port ?? null;
      return port === null ? [] : [{ id, name, port }];
    }),
    servers: [...new Set(placed.map((service) => service.server))],
  };
}

/**
 * Starts the apps again that were only stopped for what moved, and lets people back in, one server after the
 * other. Each is started once what it calls answers there: many an app gives up when its database doesn't. One
 * that can't start for a reason of its own is said and left as it is; those that Docker would not start are
 * asked for again later, and those of a server that is away wait for it.
 */
async function wakeUsers(
  deps: AppDeps,
  move: MoveRow,
  isTime: (server: ServerId) => boolean,
  failed: string[],
  ctx: MoveContext,
): Promise<MoveRow> {
  let current = move;
  for (const server of new Set(move.users.map((user) => user.server))) {
    if (!isTime(server)) {
      continue;
    }
    await tryOn(deps, server, ctx, async (side) => {
      const { services, servers } = runningElsewhere(deps, current, server);
      // The one that has them let nobody in while they were moving, and has to again.
      const holders = servers.flatMap((id) => sideOf(deps, id) ?? []);
      await settleNetwork(deps, current, [side, ...holders], ctx);
      const unreached = await reachFrom(side, current, services, ctx);
      if (unreached.length > 0) {
        ctx.log(`From ${side.label}, nothing answers under the name of ${unreached.join(" and ")} yet`);
      }
    });
    let again: StartedAgain = { failed: [], waiting: [] };
    const outcome = await tryOn(deps, server, ctx, async (side) => {
      again = await side.run("wake", { ...aboutOf(move), services: usersOn(current, server) }, ctx);
    });
    failed.push(...failuresOf([outcome]), ...again.failed, ...again.waiting.map(sayWhy));
    if (outcome !== null) {
      continue;
    }
    const still = new Set(again.waiting.map(({ service }) => service));
    const users = current.users.filter((user) => user.server !== server || still.has(user.name));
    current = updateMove(deps.db, move.id, { users }, new Date(deps.now()));
    // Being told is enough for a node, and one that goes away right now is told when it is back.
    await tryOn(deps, server, ctx, async () => {
      if (server === null) {
        await writeRoutes(deps, move.projectName);
      }
    });
  }
  return current;
}

/**
 * After the switch: the visitors, the schedules, then what the services leave behind. None of it can take
 * the project back, so a server that is away is only waited for.
 */
export async function finishMove(deps: AppDeps, switched: MoveRow, ctx: ActionContext): Promise<void> {
  const { db } = deps;
  let move = switched;
  const { services, fromNode, toNode } = move;
  const calm = calmly(ctx);
  const asked = { ...aboutOf(move), services };
  ctx.commit();
  ctx.phase("move-clear");
  const outcomes = [await tryOn(deps, null, calm, () => writeRoutes(deps, move.projectName))];
  await catchUp(deps, move, calm);
  // Only when it had to stay there halfway: any other started them before the switch.
  const unstarted: string[] = [];
  move = await wakeUsers(deps, move, () => true, unstarted, calm);
  for (const reason of unstarted) {
    ctx.log(reason);
  }

  outcomes.push(
    await tryOn(deps, toNode, calm, (side) => side.run("settle", asked, calm)),
    await tryOn(deps, fromNode, calm, (side) => side.run("release", asked, calm)),
  );
  const failed = failuresOf(outcomes);
  if (failed.length > 0) {
    throw new Error(
      `${move.service ?? move.projectName} has moved and runs on the other server, but this is still to be done: ${failed.join(" ")}`,
    );
  }
  if (move.users.length > 0) {
    ctx.log(sayWaiting("", move, "until it can be started where it is").trim());
    return;
  }
  const away = awayOf(outcomes);
  if (away.length > 0) {
    ctx.log(
      `${away.join(" and ")} can't be reached. What is left to do there is done as soon as it is back.`,
    );
    return;
  }
  updateMove(db, move.id, { step: "done", finishedAt: new Date(deps.now()) }, new Date(deps.now()));
  await catchUp(deps, move, calm);
  if (!isGone(db, fromNode)) {
    ctx.log("Its volumes are kept where they were. They can be deleted under Monitor, Storage.");
  }
  await tellAddress(deps, move, calm);
}

/** Where the rest of the project finds a service that left it behind, and from where it doesn't. */
async function tellAddress(
  deps: AppDeps,
  { projectName, service, toNode }: MoveRow,
  ctx: MoveContext,
): Promise<void> {
  const { servers, services } = readProject(deps.db, projectName);
  const port = services.find(({ name }) => name === service)?.endpoint?.port ?? null;
  if (service === null || port === null || servers.length < 2 || !isNetworked(deps.db, projectName)) {
    return;
  }
  // Only those that something is known to call it from had to meet before the move.
  const deadline = performance.now() + moveTiming.meetLimitMs;
  let apart = await serversApartFrom(deps, projectName, toNode);
  while (apart.length > 0 && performance.now() < deadline) {
    await sleep(reachTiming.askEveryMs, undefined, { signal: ctx.signal });
    apart = await serversApartFrom(deps, projectName, toNode);
  }
  const address = `${qualifiedName(projectName, service)}:${port}`;
  if (apart.length === 0) {
    ctx.log(`The rest of ${projectName} reaches it at ${address}, from each of its servers`);
    return;
  }
  const names = apart.map((id) => sideOf(deps, id)?.label ?? id).join(" and ");
  ctx.log(`The rest of ${projectName} reaches it at ${address}, but not from ${names} for now`);
  for (const id of apart) {
    ctx.log(doorsBetween(deps, id, toNode).message);
  }
}

/** Brings the nodes, the visitors' way and this panel's lists in line with where the services are now. */
async function catchUp(deps: AppDeps, move: MoveRow, ctx: MoveContext): Promise<void> {
  const known = new Set([...serversOf(move), ...readProject(deps.db, move.projectName).servers]);
  const nodes = [...known].filter((id) => id !== null);
  const quietly = (work: Promise<unknown>) =>
    work.catch((error: unknown) => ctx.log(`Not everything is up to date yet: ${reasonOf(error)}`));
  const connected = () => nodes.filter((id) => nodesOf(deps).find(id)?.connectedNow === true);
  await Promise.all(connected().map((id) => quietly(sideOf(deps, id)?.tell() ?? Promise.resolve())));
  privateNetworkOf(deps).refresh();
  await quietly(siteRelaysOf(deps).rewrite());
  await Promise.all(connected().map((id) => quietly(nodesOf(deps).find(id)?.refresh() ?? Promise.resolve())));
}
