import {
  isProtectedPurpose,
  MAIN_NODE,
  type MoveBlocker,
  type MoveWarning,
  type ProjectMovePlan,
  type ProjectMoveQuery,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { MovingService } from "../../core/db/schema";
import { badRequest, conflict } from "../../core/errors";
import { listNodeServices } from "../nodes/directory";
import { assertSameVersion, bringUpToDate } from "../nodes/exchange";
import { nodesOf } from "../nodes/manager";
import { assertTakesNew } from "../nodes/panel-server";
import { findNode, type NodeRow } from "../nodes/repo";
import { requireNode } from "../nodes/service";
import { listServiceRecords } from "../services/repo";
import { requireProject } from "../services/service";
import { siteRelaysOf } from "../site-relay/panel";
import { listRelayNodes, listSiteRelays, routeKey, type SiteRelayRow } from "../site-relay/repo";
import type { MoveContext } from "./context";
import { projectMoving } from "./hold";
import { findOpenMove, type ServerId } from "./repo";
import { type Side, sideOf } from "./side";
import type { SurveyedService } from "./wire";

/** Where a project goes, and from where. */
export interface Way {
  from: ServerId;
  to: ServerId;
}

const nameOf = (node: NodeRow | null): string => node?.name ?? MAIN_NODE;

const rowOf = (deps: Pick<AppDeps, "db">, id: ServerId): NodeRow | null =>
  id === null ? null : (findNode(deps.db, id) ?? null);

/** The servers that hold something of a project. */
function holdersOf(deps: Pick<AppDeps, "db">, project: string): ServerId[] {
  const nodes = new Set(listNodeServices(deps.db, { project }).map(({ nodeId }) => nodeId));
  return [...(listServiceRecords(deps.db, project).length > 0 ? [null] : []), ...nodes];
}

/** Reads which servers were meant. A project on one server only leaves no doubt about where it is. */
export function chooseWay(deps: Pick<AppDeps, "db">, project: string, asked: ProjectMoveQuery): Way {
  requireProject(deps, project);
  const idOf = (name: string): ServerId => (name === MAIN_NODE ? null : requireNode(deps, name).id);
  const to = idOf(asked.to);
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
    throw badRequest("validation_failed", "Some fields need attention.", {
      from: "This project is on several servers: say which one it leaves",
    });
  }
  if (first === to) {
    throw badRequest("validation_failed", "Some fields need attention.", {
      to: "The project is on this server already",
    });
  }
  return { from: first, to };
}

/** The two servers, once both can be worked with: linked, in step with this panel and open to new things. */
export async function reachBoth(deps: AppDeps, { from, to }: Way): Promise<{ from: Side; to: Side }> {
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

const shown = ({ host, path, wildcard }: SurveyedService["addresses"][number]): string =>
  `${wildcard ? "*." : ""}${host}${path === "/" ? "" : path}`;

/** What a move would do and what stands in its way, as both servers see it now. Changes nothing. */
export async function planMove(
  deps: AppDeps,
  project: string,
  way: Way,
  ctx: MoveContext,
): Promise<{ plan: ProjectMovePlan; services: Omit<MovingService, "id">[] }> {
  const { db } = deps;
  if (findOpenMove(db, project) !== undefined) {
    throw projectMoving(project);
  }
  const [source, target] = [rowOf(deps, way.from), rowOf(deps, way.to)];
  const { from, to } = await reachBoth(deps, way);
  const survey = await from.run("survey", { project }, ctx);
  const reception = await to.run("inspect", { project, services: survey.services }, ctx);

  const blockers: MoveBlocker[] = [...survey.blockers, ...reception.blockers];
  const warnings: MoveWarning[] = [...survey.warnings, ...reception.warnings];
  const about = (code: MoveWarning["code"], service: string | null, message: string, params = {}) =>
    warnings.push({ code, service, message, params });

  const relays = new Map(listSiteRelays(db).map((row) => [routeKey(row), row]));
  const addresses = survey.services.flatMap((service) =>
    service.addresses.map((address) => ({
      service: service.name,
      address,
      relay: relays.get(routeKey(address)),
    })),
  );
  if (target !== null && passesOn(way, addresses) && !(await canPassOn(deps, target))) {
    blockers.push({
      code: "relay",
      service: null,
      message: `This panel's server can't pass visitors on to ${target.name}: port 443 there does not answer as that node.`,
      params: { node: target.name },
    });
  }
  if (source !== null) {
    for (const { service, address, relay } of addresses) {
      if (relay === undefined || relay.direct) {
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
  for (const { name, ports, running } of survey.services) {
    for (const { port } of ports) {
      about("port", name, `Port ${port} opens on the other server instead of this one.`, {
        port: String(port),
      });
    }
    if (running && survey.architecture !== reception.architecture) {
      about("processor", name, `${name} was made for another processor, unless its image is made for both.`, {
        from: survey.architecture,
        to: reception.architecture,
      });
    }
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
  return {
    plan: {
      from: nameOf(source),
      to: nameOf(target),
      services,
      volumeBytes: services.reduce((sum, { volumeBytes }) => sum + volumeBytes, 0),
      freeBytes: reception.freeBytes,
      blockers,
      warnings,
    },
    services: services.map(({ name, running }) => ({ name, running })),
  };
}

/** Whether visitors come through this server today, and so have to be passed on from now on. */
const passesOn = ({ from }: Way, addresses: ReadonlyArray<{ relay: SiteRelayRow | undefined }>): boolean =>
  from === null ? addresses.length > 0 : addresses.some(({ relay }) => relay !== undefined);

async function canPassOn(deps: AppDeps, node: NodeRow): Promise<boolean> {
  const reached = listRelayNodes(deps.db).find(({ id }) => id === node.id);
  return reached !== undefined && (await siteRelaysOf(deps).ask(reached)) === "ready";
}
