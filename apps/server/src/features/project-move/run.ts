import { pipeline as chain, type Readable, Transform } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { and, eq, inArray } from "drizzle-orm";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { domains, type MovingService, nodeServices, siteRelays } from "../../core/db/schema";
import { LINK_PREFIX, type LinkService, linkServices } from "../../core/link/protocol";
import { humanSize } from "../backups/run";
import { bringProject, factsOf, listNodeServices } from "../nodes/directory";
import { nodesOf } from "../nodes/manager";
import { findService, listServiceRecords } from "../services/repo";
import { writeProxyConfig } from "../services/service";
import { siteRelaysOf } from "../site-relay/panel";
import { dropSiteRelaysOf, saveSiteRelay } from "../site-relay/repo";
import type { MoveContext } from "./context";
import { targetOf } from "./files";
import { projectMoving } from "./hold";
import { planMove, reachBoth, type Way } from "./plan";
import { findMove, findOpenMove, insertMove, type MoveRow, type ServerId, updateMove } from "./repo";
import { isAway, type Side, sideOf } from "./side";
import type { MovingFile, PackedProject, PackedService, Probed } from "./wire";

/** Shortened in tests. */
export const moveTiming = {
  /** How often a long copy says how far it is. */
  progressMs: 15_000,
  /** How long the sites have to answer as they did before the move is given up on. */
  answerLimitMs: 5 * 60_000,
  askEveryMs: 5_000,
};
const SERVICES_LIMITS = { maxBytes: 4 * 1024 * 1024, timeoutMs: 30_000 };

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Tells a node what this panel decided up to now: what it holds back, and whose visitors it gets. */
async function tell(deps: AppDeps, server: ServerId): Promise<void> {
  if (server !== null) {
    await nodesOf(deps).find(server)?.sync();
  }
}

/** Takes everything a project has on one server to another, or leaves it where it was. */
export async function moveProject(
  deps: AppDeps,
  { project, way }: { project: string; way: Way },
  ctx: ActionContext,
): Promise<void> {
  const { db } = deps;
  ctx.phase("move-check");
  const { plan, services } = await planMove(deps, project, way, ctx);
  if (plan.blockers.length > 0) {
    throw new Error(`Nothing was moved. ${plan.blockers.map(({ message }) => message).join(" ")}`);
  }
  for (const { message } of plan.warnings) {
    ctx.log(`Note: ${message}`);
  }
  ctx.log(
    `Moving ${services.map(({ name }) => name).join(", ")} from ${plan.from} to ${plan.to}, with ${humanSize(plan.volumeBytes)} of data`,
  );

  const ids = identifiersOf(deps, project, way.from);
  const now = new Date(deps.now());
  const move = db.transaction((tx) => {
    if (findOpenMove(tx, project) !== undefined) {
      throw projectMoving(project);
    }
    if (way.to !== null) {
      bringProject(tx, way.to, project, now);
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
      step: "copy",
      actionId: ctx.id,
      createdAt: now,
      updatedAt: now,
    });
  });

  try {
    const { from, to } = await reachBoth(deps, way);
    await takeOver(deps, move, from, to, ctx);
  } catch (error) {
    // Past the switch there is no going back: they run on the other server by now.
    if (findMove(db, move.id)?.step === "copy") {
      const left = await goBack(deps, move, ctx);
      throw new Error(`${reasonOf(error)} ${left}`, { cause: error });
    }
    throw error;
  }
  await finishMove(deps, move, ctx);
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

/** Everything up to the moment the services count as the other server's. */
async function takeOver(
  deps: AppDeps,
  move: MoveRow,
  from: Side,
  to: Side,
  ctx: ActionContext,
): Promise<void> {
  const about = aboutOf(move);
  const { services } = move;

  ctx.phase("move-prepare");
  await from.run("quiet", about, ctx);
  await to.run("quiet", about, ctx);
  const packed = await from.run("pack", { ...about, services }, ctx);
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
  const { sites: before } = await from.run("probe", { ...about, services }, ctx);
  for (const site of before) {
    ctx.log(`${site.url} answers ${sayStatus(site.status)} on ${from.label}`);
  }

  ctx.phase("move-stop");
  const isDatabase = new Set(packed.services.filter(({ database }) => database).map(({ name }) => name));
  await from.run("stop", { ...about, services: services.filter(({ name }) => !isDatabase.has(name)) }, ctx);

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
  await awaitSites(before, to, { ...about, services }, ctx);

  const arrived = move.toNode === null ? [] : await arrivalsOn(deps, move);
  ctx.signal.throwIfAborted();
  ctx.commit();
  switchOver(deps, move, packed, arrived);
  ctx.log(`${move.projectName} runs on ${to.label} from now on`);
}

const fileOf = (
  about: { move: string; project: string },
  service: Pick<PackedService, "name">,
  kind: MovingFile["kind"],
  name = "",
): MovingFile => ({ ...about, service: service.name, kind, name });

/** Nothing writes to what is copied: apps are stopped by now, and databases stop once they are exported. */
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
    if (!service.database || !running) {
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
    await from.run("stop", { ...about, services: services.filter((entry) => entry.name === name) }, ctx);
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
      : new Error(`${label} could not be copied: ${reasonOf(reason)}`, { cause: error });
  } finally {
    clearInterval(progress);
    counter.destroy();
    bytes.destroy();
  }
}

const sayStatus = (status: number | null): string =>
  status === null ? "something that can't be told" : status === 0 ? "nothing" : `${status}`;

const isWell = ({ status }: Probed): boolean => status !== null && status > 0 && status < 500;

/** Waits until each site that answered before answers here too. One that never does ends the move. */
async function awaitSites(
  before: readonly Probed[],
  to: Side,
  asked: { move: string; project: string; services: MovingService[] },
  ctx: MoveContext,
): Promise<void> {
  const wanted = before.filter(isWell);
  const deadline = performance.now() + moveTiming.answerLimitMs;
  let waiting = wanted;
  while (waiting.length > 0) {
    const names = new Set(waiting.map(({ service }) => service));
    const { sites } = await to.run(
      "probe",
      { ...asked, services: asked.services.filter(({ name }) => names.has(name)) },
      ctx,
    );
    const now = new Map(sites.map((site) => [site.service, site]));
    waiting = waiting.filter(({ service, url }) => {
      const site = now.get(service);
      if (site === undefined || site.status === null) {
        ctx.log(`${url}: could not check what it answers on ${to.label}`);
        return false;
      }
      if (isWell(site)) {
        ctx.log(`${url} answers ${site.status} on ${to.label}`);
        return false;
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
        `${first?.url} answered ${first?.status} before, and ${sayStatus(last?.status ?? 0)} on ${to.label}.`,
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
    updateMove(tx, move.id, { step: "clear" }, now);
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

/** Says how something that is not this server's to decide went. True when that server has to be back first. */
async function tryOn(
  deps: AppDeps,
  server: ServerId,
  ctx: MoveContext,
  work: (side: Side) => Promise<unknown>,
): Promise<{ away: string } | { failed: string } | null> {
  const side = sideOf(deps, server);
  if (side === null) {
    // Removed from this panel meanwhile: what it has is no longer this panel's.
    return null;
  }
  try {
    await tell(deps, server);
    await work(side);
    return null;
  } catch (error) {
    ctx.log(`${side.label}: ${reasonOf(error)}`);
    return isAway(error) ? { away: side.label } : { failed: reasonOf(error) };
  }
}

/**
 * Puts everything back where it was: first what people use, then what was made of it on the other server.
 * What can't be done now, for want of a server to ask, is done as soon as that server is back. Answers in
 * a sentence how that went.
 */
export async function goBack(deps: AppDeps, move: MoveRow, ctx: ActionContext): Promise<string> {
  const { db } = deps;
  const { services, fromNode, toNode } = move;
  const calm = calmly(ctx);
  const asked = { ...aboutOf(move), services };
  ctx.phase("move-undo");
  let left = "Everything runs again where it was.";

  if (findMove(db, move.id)?.step === "copy") {
    ctx.log("Putting everything back where it was");
    const outcome = await tryOn(deps, fromNode, calm, (side) => side.run("resume", asked, calm));
    if (outcome !== null && "away" in outcome) {
      return `${outcome.away} can't be reached: its services are started again there as soon as it is back.`;
    }
    if (outcome !== null) {
      left = outcome.failed;
    }
    updateMove(db, move.id, { step: "discard" }, new Date(deps.now()));
  }

  const outcome = await tryOn(deps, toNode, calm, (side) => side.run("discard", asked, calm));
  if (outcome !== null && "away" in outcome) {
    return `${left} ${outcome.away} can't be reached: the copies on it go as soon as it is back.`;
  }
  if (outcome !== null) {
    return `${left} The copies on the other server could not all be removed: ${outcome.failed}`;
  }
  updateMove(db, move.id, { step: "undone", finishedAt: new Date(deps.now()) }, new Date(deps.now()));
  await catchUp(deps, move, calm);
  return left;
}

/** The routes of what came to this server, which were kept back for as long as it was on its way. */
async function letVisitorsIn(deps: AppDeps, { projectName, services }: MoveRow): Promise<void> {
  for (const { id, name } of services) {
    const record = findService(deps.db, projectName, name);
    if (record?.id === id) {
      await writeProxyConfig(deps, targetOf({ project: projectName, service: name }), record.spec);
    }
  }
}

/**
 * After the switch: the visitors, the schedules, then what the services leave behind. None of it can take
 * the project back, so a server that is away is only waited for.
 */
export async function finishMove(deps: AppDeps, move: MoveRow, ctx: ActionContext): Promise<void> {
  const { db } = deps;
  const { services, fromNode, toNode } = move;
  const calm = calmly(ctx);
  const asked = { ...aboutOf(move), services };
  ctx.commit();
  ctx.phase("move-clear");
  const outcomes = toNode === null ? [await tryOn(deps, null, calm, () => letVisitorsIn(deps, move))] : [];
  await catchUp(deps, move, calm);

  outcomes.push(
    await tryOn(deps, toNode, calm, (side) => side.run("settle", asked, calm)),
    await tryOn(deps, fromNode, calm, (side) => side.run("release", asked, calm)),
  );
  const failed = outcomes.flatMap((outcome) =>
    outcome !== null && "failed" in outcome ? [outcome.failed] : [],
  );
  if (failed.length > 0) {
    throw new Error(
      `${move.projectName} has moved and runs on the other server, but this is still to be done: ${failed.join(" ")}`,
    );
  }
  const away = outcomes.flatMap((outcome) => (outcome !== null && "away" in outcome ? [outcome.away] : []));
  if (away.length > 0) {
    ctx.log(
      `${away.join(" and ")} can't be reached. What is left to do there is done as soon as it is back.`,
    );
    return;
  }
  updateMove(db, move.id, { step: "done", finishedAt: new Date(deps.now()) }, new Date(deps.now()));
  await catchUp(deps, move, calm);
  ctx.log("Its volumes are kept where they were. They can be deleted under Monitor, Storage.");
}

/** Brings the nodes, the visitors' way and this panel's lists in line with where the services are now. */
async function catchUp(deps: AppDeps, { fromNode, toNode }: MoveRow, ctx: MoveContext): Promise<void> {
  const nodes = [fromNode, toNode].filter((id) => id !== null);
  const quietly = (work: Promise<unknown>) =>
    work.catch((error: unknown) => ctx.log(`Not everything is up to date yet: ${reasonOf(error)}`));
  const connected = () => nodes.filter((id) => nodesOf(deps).find(id)?.connectedNow === true);
  await Promise.all(connected().map((id) => quietly(tell(deps, id))));
  await quietly(siteRelaysOf(deps).rewrite());
  await Promise.all(connected().map((id) => quietly(nodesOf(deps).find(id)?.refresh() ?? Promise.resolve())));
}
