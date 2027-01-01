import {
  MAIN_NODE,
  type PrivateLink,
  type PrivateNetworkState,
  type PrivateServer,
  type PrivateServerFields,
  type ProjectNetworkRequest,
  type ProjectNetworkState,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { LINK_PREFIX, type LinkNetworkState, linkNetworkState } from "../../core/link/protocol";
import { type Access, canReachHost } from "../access/rules";
import { nodesOf } from "../nodes/manager";
import { listNodeRows, type NodeRow, updateNodeRow } from "../nodes/repo";
import { requireNode } from "../nodes/service";
import type { ServerId } from "../project-move/repo";
import { closedNetworkRefusal } from "../projects/closed-network";
import { qualifiedName } from "../services/compile/names";
import { requireProject } from "../services/service";
import { getSystemInfo } from "../system/service";
import { privateNetworkOf } from "./network";
import { type NetworkedProject, namesOf, nodePortOf, readProject, spreadProjects } from "./plan";
import { MET_SECONDS } from "./programs";
import { isNetworked, mainPort, saveMainPort, serverAddress, serviceAddress, setNetworked } from "./repo";

/** A server that takes longer than this to say how it goes is shown as one nobody can ask. */
const ANSWER_TIMEOUT_MS = 10_000;

/** By name, the panel's own server first. */
const mainFirst = (a: string, b: string): number =>
  Number(b === MAIN_NODE) - Number(a === MAIN_NODE) || a.localeCompare(b);

interface Reading {
  server: PrivateServer;
  /** How long ago it last made sure of each of the others, by their address. Null when it can't be asked. */
  met: ReadonlyMap<string, number> | null;
}

async function askNode(deps: AppDeps, row: NodeRow): Promise<LinkNetworkState | null> {
  const remote = nodesOf(deps).find(row.id);
  // One without a key runs a version that has no private network, and doesn't know the question either.
  if (remote?.connectedNow !== true || row.networkKey === null) {
    return null;
  }
  try {
    await remote.sync();
    return await remote.client.json(linkNetworkState, {
      path: `${LINK_PREFIX}/network`,
      timeoutMs: ANSWER_TIMEOUT_MS,
    });
  } catch (error) {
    deps.logger.warn({ err: error, node: row.id }, "A node could not say how its private network goes");
    return null;
  }
}

/** The panel's own server when there is no row. */
async function askServer(deps: AppDeps, row: NodeRow | undefined): Promise<Reading> {
  const state =
    row === undefined
      ? await privateNetworkOf(deps)
          .read()
          .catch((error: unknown) => {
            deps.logger.warn({ err: error }, "The private network of this server could not be read");
            return null;
          })
      : await askNode(deps, row);
  return {
    server: {
      server: row?.name ?? MAIN_NODE,
      state: state?.state ?? "unknown",
      problem: state?.problem ?? null,
      port: row === undefined ? mainPort(deps.db) : nodePortOf(row),
      address: row === undefined ? getSystemInfo(deps).serverIp : row.address,
    },
    met: state === null ? null : new Map(state.seen.map(({ address, secondsAgo }) => [address, secondsAgo])),
  };
}

/** Every server of the panel, or some of them, all asked at once. The panel's own comes first. */
async function askServers(deps: AppDeps, among?: readonly ServerId[]): Promise<Map<ServerId, Reading>> {
  const rows = new Map<ServerId, NodeRow>(listNodeRows(deps.db).map((row) => [row.id, row]));
  const asked = [null, ...rows.keys()].filter((id) => among === undefined || among.includes(id));
  return new Map(
    await Promise.all(asked.map(async (id) => [id, await askServer(deps, rows.get(id))] as const)),
  );
}

/** The pairs of servers that share one of these projects, and whether the two meet. */
function linksOf(
  deps: AppDeps,
  projects: readonly NetworkedProject[],
  readings: ReadonlyMap<ServerId, Reading>,
): Array<PrivateLink & { ids: [ServerId, ServerId] }> {
  const pairs = new Map<string, [ServerId, ServerId]>();
  for (const { servers } of projects) {
    for (const [index, a] of servers.entries()) {
      for (const b of servers.slice(index + 1)) {
        pairs.set(`${a ?? ""} ${b ?? ""}`, [a, b]);
      }
    }
  }
  return [...pairs.values()].flatMap(([a, b]) => {
    const [one, other] = [readings.get(a), readings.get(b)];
    if (one === undefined || other === undefined) {
      return [];
    }
    // Either of the two is enough: both ends agree on a key at the same moment.
    const [ofOne, ofOther] = [serverAddress(deps.db, a), serverAddress(deps.db, b)];
    const met = [one.met?.get(ofOther ?? ""), other.met?.get(ofOne ?? "")].filter(
      (seconds): seconds is number => seconds !== undefined,
    );
    const last = met.length === 0 ? null : Math.min(...met);
    return [
      {
        ids: [a, b] as [ServerId, ServerId],
        servers: [one.server.server, other.server.server].sort(mainFirst) as [string, string],
        connected: one.met === null && other.met === null ? null : last !== null && last < MET_SECONDS,
        lastSeenAt: last === null ? null : new Date(deps.now() - last * 1000).toISOString(),
      },
    ];
  });
}

/**
 * The servers of a project that don't meet this one: nothing on them reaches what it runs. A pair that nobody
 * can be asked about isn't among them.
 */
export async function serversApartFrom(
  deps: AppDeps,
  project: string,
  server: ServerId,
): Promise<ServerId[]> {
  const read = readProject(deps.db, project);
  const links = linksOf(deps, [read], await askServers(deps, read.servers));
  return links
    .filter(({ ids, connected }) => ids.includes(server) && connected === false)
    .flatMap(({ ids }) => ids.filter((id) => id !== server));
}

/** Without what is only for those who look after the servers. */
const forCaller = (access: Access, server: PrivateServer): PrivateServer =>
  canReachHost(access)
    ? server
    : {
        ...server,
        address: null,
        problem: server.problem === null ? null : { ...server.problem, detail: null },
      };

export async function privateNetwork(deps: AppDeps, access: Access): Promise<PrivateNetworkState> {
  const readings = await askServers(deps);
  return {
    servers: [...readings.values()].map(({ server }) => forCaller(access, server)),
    links: linksOf(deps, spreadProjects(deps.db), readings).map(({ ids: _, ...link }) => link),
  };
}

/** The port the others look for a server on. It changes on each of them, and nothing goes through meanwhile. */
export async function setServerPort(
  deps: AppDeps,
  name: string,
  { port }: PrivateServerFields,
  access: Access,
): Promise<PrivateNetworkState> {
  const now = new Date(deps.now());
  if (name === MAIN_NODE) {
    saveMainPort(deps.db, port, now);
  } else {
    updateNodeRow(deps.db, requireNode(deps, name).id, { networkPort: port, updatedAt: now });
  }
  deps.actions.record({
    type: "private-network.port",
    title: `Move the private network of ${name === MAIN_NODE ? "this server" : name} to UDP port ${port}`,
    actorEmail: access.principal.user.email,
  });
  return privateNetwork(deps, access);
}

/** Where each service of a project answers, and from which of its servers. */
export async function projectNetwork(
  deps: AppDeps,
  name: string,
  access: Access,
): Promise<ProjectNetworkState> {
  requireProject(deps, name);
  const project = readProject(deps.db, name);
  const enabled = isNetworked(deps.db, name);
  const readings = await askServers(deps, project.servers);
  const links = enabled ? linksOf(deps, [project], readings) : [];
  const nameOf = (id: ServerId): string => readings.get(id)?.server.server ?? "";
  const meet = (a: ServerId, b: ServerId): boolean =>
    links.some(({ ids, connected }) => connected === true && ids.includes(a) && ids.includes(b));
  return {
    enabled,
    servers: [...readings.values()].map(({ server }) => forCaller(access, server)),
    links: links.map(({ ids: _, ...link }) => link),
    endpoints: project.services.flatMap((service) => {
      if (service.endpoint === null || !readings.has(service.server)) {
        return [];
      }
      const host = qualifiedName(name, service.name);
      return [
        {
          service: service.name,
          server: nameOf(service.server),
          host,
          otherHosts: namesOf(project, service).filter((other) => other !== host),
          port: service.endpoint.port,
          reachableFrom: project.servers
            .filter(
              (from) =>
                from === service.server ||
                (meet(from, service.server) && serviceAddress(deps.db, service) !== null),
            )
            .map(nameOf)
            .sort(mainFirst),
        },
      ];
    }),
  };
}

/** Lets the services of a project call each other from one of its servers to another, or stops that. */
export async function setProjectNetwork(
  deps: AppDeps,
  name: string,
  { enabled }: ProjectNetworkRequest,
  access: Access,
): Promise<ProjectNetworkState> {
  const { closedNetwork } = requireProject(deps, name);
  if (enabled && closedNetwork) {
    throw closedNetworkRefusal(name, "its services reach each other on their own server, and nothing else.");
  }
  if (isNetworked(deps.db, name) !== enabled) {
    setNetworked(deps.db, name, enabled, new Date(deps.now()));
    deps.actions.record({
      type: `private-network.${enabled ? "on" : "off"}`,
      title: `${enabled ? "Turn on" : "Turn off"} the private network of ${name}`,
      projectName: name,
      actorEmail: access.principal.user.email,
    });
  }
  return projectNetwork(deps, name, access);
}
