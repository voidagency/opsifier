import {
  isProtectedPurpose,
  MAIN_NODE,
  type MoveBlocker,
  type MoveProjectFields,
  type MoveWarning,
  type ProjectMovePlan,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { MovingService } from "../../core/db/schema";
import { badRequest, conflict, notFound } from "../../core/errors";
import { directVisitorsOf } from "../direct-visitors/visitors";
import { findNodeService, listNodeServices } from "../nodes/directory";
import { assertSameVersion, bringUpToDate } from "../nodes/exchange";
import { nodesOf } from "../nodes/manager";
import { assertTakesNew } from "../nodes/panel-server";
import { findNode, type NodeRow } from "../nodes/repo";
import { requireNode } from "../nodes/service";
import { nodePortOf, readProject } from "../private-network/plan";
import { isNetworked, mainPort } from "../private-network/repo";
import { type Processor, processorName, processorOf } from "../processors/kinds";
import { closedNetworkRefusal } from "../projects/closed-network";
import { findService, listServiceRecords } from "../services/repo";
import { requireProject } from "../services/service";
import { siteRelaysOf } from "../site-relay/panel";
import {
  listRelayNodes,
  listSiteRelays,
  type RelayWay,
  routeKey,
  type SiteRelayRow,
} from "../site-relay/repo";
import { bystandersOf, type Call, findCalls, roundTripTo, usersOf } from "./connections";
import type { MoveContext } from "./context";
import { projectMoving } from "./hold";
import { findOpenMove, type ServerId } from "./repo";
import { type Side, sideOf } from "./side";
import type { PublishedImages, SurveyedService } from "./wire";

/** What goes where. */
export interface Way {
  from: ServerId;
  to: ServerId;
  /** The one service that goes. Null for everything the project has there. */
  service: string | null;
  /** Whether what goes may count on the private network to reach what stays, and the other way round. */
  privateNetwork: boolean;
}

export type AskedMove = Omit<MoveProjectFields, "confirm">;

const nameOf = (node: NodeRow | null): string => node?.name ?? MAIN_NODE;

const rowOf = (deps: Pick<AppDeps, "db">, id: ServerId): NodeRow | null =>
  id === null ? null : (findNode(deps.db, id) ?? null);

/** The servers that hold something of a project. */
function holdersOf(deps: Pick<AppDeps, "db">, project: string): ServerId[] {
  const nodes = new Set(listNodeServices(deps.db, { project }).map(({ nodeId }) => nodeId));
  return [...(listServiceRecords(deps.db, project).length > 0 ? [null] : []), ...nodes];
}

/** The server a service is on. */
function serverOf(deps: Pick<AppDeps, "db">, project: string, name: string): ServerId {
  if (findService(deps.db, project, name) !== undefined) {
    return null;
  }
  const row = findNodeService(deps.db, project, name);
  // One that is still being created there is nobody's to move.
  if (row === undefined || row.serviceId === null) {
    throw notFound("This service does not exist.");
  }
  return row.nodeId;
}

const invalid = (fields: Record<string, string>) =>
  badRequest("validation_failed", "Some fields need attention.", fields);

/**
 * Reads which servers were meant. A service is on one, and a project on one server only leaves no doubt
 * about where it is either.
 */
export function chooseWay(deps: Pick<AppDeps, "db">, project: string, asked: AskedMove): Way {
  const { closedNetwork } = requireProject(deps, project);
  const idOf = (name: string): ServerId => (name === MAIN_NODE ? null : requireNode(deps, name).id);
  const { service = null, privateNetwork } = asked;
  const to = idOf(asked.to);
  if (service !== null) {
    const from = serverOf(deps, project, service);
    if (asked.from !== undefined && idOf(asked.from) !== from) {
      throw invalid({ from: "The service is not on this server" });
    }
    if (from === to) {
      throw invalid({ to: "The service is on this server already" });
    }
    if (closedNetwork) {
      throw closedNetworkRefusal(
        project,
        "its services only reach each other on one server. Move the whole project instead.",
      );
    }
    return { from, to, service, privateNetwork };
  }
  const holders = holdersOf(deps, project);
  const from = asked.from === undefined ? holders.filter((id) => id !== to) : [idOf(asked.from)];
  const [first] = from;
  if (first === undefined || !holders.includes(first)) {
    throw conflict(
      "nothing_to_move",
      `${project} has nothing to move there from another server.`,
      undefined,
      {
        project,
      },
    );
  }
  if (from.length > 1) {
    throw invalid({ from: "This project is on several servers: say which one it leaves" });
  }
  if (first === to) {
    throw invalid({ to: "The project is on this server already" });
  }
  return { from: first, to, service, privateNetwork };
}

/** The two servers, once both can be worked with: linked, in step with this panel and open to new things. */
export async function reachBoth(
  deps: AppDeps,
  { from, to }: Pick<Way, "from" | "to">,
): Promise<{ from: Side; to: Side }> {
  assertTakesNew(deps, rowOf(deps, to));
  for (const node of [rowOf(deps, from), rowOf(deps, to)]) {
    if (node !== null) {
      const remote = nodesOf(deps).reach(node);
      assertSameVersion(deps, node);
      await bringUpToDate(deps, node, remote);
    }
  }
  const sides = { from: sideOf(deps, from), to: sideOf(deps, to) };
  if (sides.from === null || sides.to === null) {
    throw conflict("node_removed", "One of the two servers was removed meanwhile.");
  }
  return { from: sides.from, to: sides.to };
}

type Address = SurveyedService["addresses"][number];

const hostOf = ({ host, wildcard }: Pick<Address, "host" | "wildcard">): string =>
  `${wildcard ? "*." : ""}${host}`;

const shown = (address: Address): string => `${hostOf(address)}${address.path === "/" ? "" : address.path}`;

type Tell = (
  code: MoveWarning["code"],
  service: string | null,
  message: string,
  params?: Record<string, string>,
) => void;

export interface PlannedMove {
  plan: ProjectMovePlan;
  services: Omit<MovingService, "id">[];
  /** Between what moves and what stays. */
  calls: Call[];
  /** The servers that the one it goes to has to have met on the private network before anything stops. */
  meets: ServerId[];
}

/** What a move would do and what stands in its way, as the servers see it now. Changes nothing. */
export async function planMove(
  deps: AppDeps,
  project: string,
  way: Way,
  ctx: MoveContext,
): Promise<PlannedMove> {
  const { db } = deps;
  if (findOpenMove(db, project) !== undefined) {
    throw projectMoving(project);
  }
  const [source, target] = [rowOf(deps, way.from), rowOf(deps, way.to)];
  const { from, to } = await reachBoth(deps, way);
  const survey = await from.run("survey", { project, service: way.service ?? undefined }, ctx);
  if (way.service !== null && survey.services.length === 0 && survey.blockers.length === 0) {
    // Removed there a moment ago.
    throw notFound("This service does not exist.");
  }
  const reception = await to.run("inspect", { project, services: survey.services }, ctx);

  const blockers: MoveBlocker[] = [...survey.blockers, ...reception.blockers];
  const warnings: MoveWarning[] = [...survey.warnings, ...reception.warnings];
  const about: Tell = (code, service, message, params = {}) =>
    warnings.push({ code, service, message, params });

  const relays = new Map(listSiteRelays(db).map((row) => [routeKey(row), row]));
  const addresses = survey.services.flatMap((service) =>
    service.addresses.map((address) => ({
      service: service.name,
      address,
      relay: relays.get(routeKey(address)),
    })),
  );
  if (target !== null && passesOn(way, addresses)) {
    const visitors = await wayOfVisitors(deps, target);
    if (visitors === null) {
      blockers.push({
        code: "relay",
        service: null,
        message: `This panel's server can't pass visitors on to ${target.name}: its proxy does not answer, neither on port 443 nor through the panel's link.`,
        params: { node: target.name },
      });
    } else if (visitors === "link") {
      about(
        "relay_link",
        null,
        `Port 443 of ${target.name} does not answer this panel's server, so visitors go through the panel's link. They wait a little longer for each page, and a few seconds when the panel restarts.`,
        { node: target.name },
      );
    }
  }
  if (source !== null) {
    const sent = new Set(await directVisitorsOf(deps).sentAmong(source, () => true));
    for (const { service, address, relay } of addresses) {
      if (sent.has(hostOf(address))) {
        about(
          "name_returns",
          service,
          `${hostOf(address)} leads straight to ${source.name}. It leads to this panel's server again before anything stops: the move takes about ten minutes more, with the site up.`,
          { address: hostOf(address), server: source.name },
        );
      } else if (relay === undefined || relay.direct) {
        about(
          "name_leads_away",
          service,
          `${shown(address)} leads to ${source.name}. Point it to the other server.`,
          {
            address: shown(address),
            server: source.name,
          },
        );
      }
    }
  }
  for (const { name, ports } of survey.services) {
    for (const { port } of ports) {
      about("port", name, `Port ${port} opens on the other server instead of this one.`, {
        port: String(port),
      });
    }
  }
  const [here, there] = [survey, reception].map(({ architecture }) => processorOf(architecture));
  if (here != null && there != null && here !== there && survey.services.length > 0) {
    const running = survey.services.filter((service) => service.running).map(({ name }) => name);
    const { images } =
      running.length === 0
        ? { images: [] }
        : await from.run("published", { project, services: running }, ctx);
    tellProcessors(here, there, images, about);
  }
  if (isProtectedPurpose(survey.purpose) !== isProtectedPurpose(reception.purpose)) {
    about("purpose", null, "The two servers have different purposes, so different people get in.", {
      from: survey.purpose ?? "",
      to: reception.purpose ?? "",
    });
  }

  const services = survey.services.map(({ name, type, running, volumes, dataBytes }) => ({
    name,
    type,
    running,
    volumeBytes: volumes.reduce((sum, { bytes }) => sum + bytes, dataBytes),
  }));
  const moving = new Set(services.map(({ name }) => name));
  const { calls, unasked } = await findCalls(deps, project, { from: way.from, moving }, ctx);
  for (const server of unasked) {
    const name = nameOf(rowOf(deps, server));
    about("not_asked", null, `${name} can't be asked whether something there uses what moves.`, {
      server: name,
    });
  }
  const { network, meets } = planNetwork(deps, project, way, { moving, calls }, about);
  if (network.needed && !network.enabled && !way.privateNetwork) {
    blockers.push({
      code: "private_network",
      service: way.service,
      message:
        "What moves and what stays call each other, which takes the private network once they are apart.",
      params: {},
    });
  }
  await tellApart(deps, way, { moving, calls }, about);
  return {
    plan: {
      from: nameOf(source),
      to: nameOf(target),
      service: way.service,
      services,
      restarts: usersOf(calls, moving).map(({ name, server }) => ({
        service: name,
        server: nameOf(rowOf(deps, server)),
      })),
      privateNetwork: network,
      volumeBytes: services.reduce((sum, { volumeBytes }) => sum + volumeBytes, 0),
      freeBytes: reception.freeBytes,
      blockers,
      warnings,
    },
    services: services.map(({ name, running }) => ({ name, running })),
    calls,
    meets,
  };
}

/**
 * What another processor changes. Nothing is refused for it: what is built from code is built again for the
 * new one, an image made for both is fetched for it, and one that is not gets an emulator there.
 */
function tellProcessors(
  here: Processor,
  there: Processor,
  images: PublishedImages["images"],
  about: Tell,
): void {
  const [from, to] = [processorName(here), processorName(there)];
  const processors = { oldProcessor: from, newProcessor: to };
  about(
    "processor",
    null,
    `The processor changes, from ${from} to ${to}. What is built from code is built again for the new one.`,
    processors,
  );
  for (const { service, platforms } of images) {
    const madeFor = platforms?.map(processorOf) ?? [];
    if (madeFor.includes(there)) {
      continue;
    }
    if (madeFor.includes(here)) {
      about(
        "emulated",
        service,
        `The image of ${service} is only made for ${from}. The move gives the other server an emulator, through which it runs more slowly.`,
        processors,
      );
    } else {
      about(
        "processor_unknown",
        service,
        `Whether the image of ${service} is made for ${to} could not be found out. If it isn't, the move gives the other server an emulator, through which it runs more slowly.`,
        processors,
      );
    }
  }
}

interface Connected {
  moving: ReadonlySet<string>;
  calls: readonly Call[];
}

/** The two servers of a call once everything is where it goes. Null when they are on the same one. */
function endsAfter({ to }: Way, moving: ReadonlySet<string>, { caller, called }: Call): ServerId[] | null {
  const ends = [caller, called].map(({ name, server }) => (moving.has(name) ? to : server));
  return ends[0] === ends[1] ? null : ends;
}

/** What two servers need to meet: one of them that lets the other in. */
export function doorsBetween(
  deps: Pick<AppDeps, "db">,
  from: ServerId,
  to: ServerId,
): { message: string; params: Record<string, string> } {
  const [one, other] = [from, to].map((server) => {
    const row = rowOf(deps, server);
    return { name: nameOf(row), port: String(row === null ? mainPort(deps.db) : nodePortOf(row)) };
  }) as [{ name: string; port: string }, { name: string; port: string }];
  return {
    message: `UDP port ${other.port} of ${other.name}, or ${one.port} of ${one.name}, has to be open to the other server.`,
    params: { from: one.name, fromPort: one.port, to: other.name, toPort: other.port },
  };
}

/**
 * What a move takes of the private network. A service that leaves others behind turns it on, whether or not
 * one of them was seen to call another: an address can be written where nobody can read it, in an image.
 */
function planNetwork(
  deps: AppDeps,
  project: string,
  way: Way,
  { moving, calls }: Connected,
  about: Tell,
): { network: ProjectMovePlan["privateNetwork"]; meets: ServerId[] } {
  const enabled = isNetworked(deps.db, project);
  const apart = calls.flatMap((call) => endsAfter(way, moving, call) ?? []);
  const leavesOthers = readProject(deps.db, project).services.some(
    ({ name, server }) => server === way.from && !moving.has(name),
  );
  const turnsOn = !enabled && way.privateNetwork && way.service !== null && leavesOthers;
  if (turnsOn) {
    const doors = doorsBetween(deps, way.from, way.to);
    about(
      "private_network",
      null,
      `The private network of ${project} is turned on. ${doors.message}`,
      doors.params,
    );
  }
  const meets = new Set(enabled || turnsOn ? apart : []);
  if (turnsOn || (enabled && way.privateNetwork && leavesOthers)) {
    meets.add(way.from);
  }
  meets.delete(way.to);
  return { network: { enabled, needed: apart.length > 0, turnsOn }, meets: [...meets] };
}

/** Says what becomes of services that were on one server and are on two from then on. */
async function tellApart(deps: AppDeps, way: Way, { moving, calls }: Connected, about: Tell): Promise<void> {
  const parted = calls.filter(
    (call) => call.caller.server === call.called.server && endsAfter(way, moving, call) !== null,
  );
  const node = way.from === null ? way.to : way.to === null ? way.from : null;
  const milliseconds = parted.length === 0 || node === null ? null : await roundTripTo(deps, node);
  const pairs = new Set<string>();
  for (const { caller, called, refers } of parted) {
    const pair = [caller.name, called.name].sort().join(" ");
    if (!pairs.has(pair)) {
      pairs.add(pair);
      about(
        "apart",
        caller.name,
        `${caller.name} and ${called.name} are on two servers from then on: ${milliseconds === null ? "each call takes the time to get there" : `each call takes about ${milliseconds} ms more`}.`,
        { other: called.name, ...(milliseconds === null ? {} : { milliseconds: String(milliseconds) }) },
      );
    }
    if (refers) {
      about(
        "reference",
        caller.name,
        `${caller.name} takes the password of ${called.name} from the panel, and keeps today's from then on. Give it the new one if it is changed.`,
        { database: called.name },
      );
    }
  }
  for (const { name, kind } of bystandersOf(calls, moving)) {
    about(
      "not_restarted",
      name,
      `${name} uses what moves, and is not started again. Restart it if it does not find it by itself.`,
      { kind: kind ?? "" },
    );
  }
}

/** Whether visitors come through this server today, and so have to be passed on from now on. */
const passesOn = ({ from }: Way, addresses: ReadonlyArray<{ relay: SiteRelayRow | undefined }>): boolean =>
  from === null ? addresses.length > 0 : addresses.some(({ relay }) => relay !== undefined);

async function wayOfVisitors(deps: AppDeps, node: NodeRow): Promise<RelayWay | null> {
  const reached = listRelayNodes(deps.db).find(({ id }) => id === node.id);
  return reached === undefined ? null : siteRelaysOf(deps).wayNow(reached);
}
