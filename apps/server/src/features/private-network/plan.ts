import { DEFAULT_PRIVATE_PORT } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import type { ServiceEndpoint } from "../../core/db/schema";
import { hostLabel, type LinkNetwork } from "../../core/link/protocol";
import { listNodeServices } from "../nodes/directory";
import { listNodeRows, type NodeRow } from "../nodes/repo";
import { findOpenMove, type MoveRow, type ServerId } from "../project-move/repo";
import { networkNames, qualifiedName } from "../services/compile/names";
import { listServiceRecords } from "../services/repo";
import { getSystemInfo } from "../system/service";
import { endpointOf } from "./endpoint";
import { networkIdentity } from "./identity";
import { mainPort, networkedProjects, serverAddress, serviceAddress } from "./repo";

/** A service of a project, on the server that counts for the others. */
export interface PlacedService {
  id: string;
  name: string;
  server: ServerId;
  /** A server that still has a copy of it under the same names, and so can't have a stand-in as well. */
  copyOn?: ServerId;
  /** Null for one that no name leads to. */
  endpoint: ServiceEndpoint | null;
}

/** A project as its private network sees it. */
export interface NetworkedProject {
  name: string;
  /** Those with a part in it, one that is about to have one included. */
  servers: ServerId[];
  services: PlacedService[];
}

/**
 * Where the others find what is moving. Nowhere while its data is copied: neither of its two servers may
 * be written to by somebody who still thinks it is there.
 */
function placeWhileMoving({ step, fromNode, toNode }: MoveRow): ServerId | undefined {
  switch (step) {
    case "copy":
      return undefined;
    case "join":
    case "clear":
      return toNode;
    default:
      return fromNode;
  }
}

/** The services of a project, wherever they are. */
export function readProject(db: DbHandle, name: string): NetworkedProject {
  const found = new Map<string, PlacedService>();
  for (const record of listServiceRecords(db, name)) {
    if (record.id !== null) {
      found.set(record.id, {
        id: record.id,
        name: record.name,
        server: null,
        endpoint: endpointOf(db, record),
      });
    }
  }
  for (const { serviceId, name: service, nodeId, endpoint } of listNodeServices(db, { project: name })) {
    if (serviceId !== null) {
      found.set(serviceId, { id: serviceId, name: service, server: nodeId, endpoint });
    }
  }
  const servers = new Set([...found.values()].map(({ server }) => server));
  const move = findOpenMove(db, name);
  if (move !== undefined) {
    // Its two servers have to be able to meet before anything of it is stopped.
    servers.add(move.fromNode).add(move.toNode);
    const place = placeWhileMoving(move);
    for (const { id } of move.services) {
      const service = found.get(id);
      if (service !== undefined && place !== undefined) {
        found.set(id, {
          ...service,
          server: place,
          ...(move.step === "discard" ? { copyOn: move.toNode } : {}),
        });
      } else {
        found.delete(id);
      }
    }
  }
  return {
    name,
    servers: [...servers].sort(byName),
    services: [...found.values()].sort((a, b) => byName(a.name, b.name)),
  };
}

/** The panel's own server first. */
const byName = (a: string | null, b: string | null): number => (a ?? "").localeCompare(b ?? "");

/**
 * The names a service goes by on the servers it isn't on: the same as on its own. Those it has for being a
 * copy come from the server it runs on, which could name anything: they never cover what another service of
 * the project is called. When two claim one of those, only this server's own service is taken at its word.
 */
export function namesOf(project: NetworkedProject, service: PlacedService): string[] {
  const own = (name: string) => [...networkNames(project.name, name), name];
  const others = project.services.filter(({ id }) => id !== service.id);
  const taken = new Set(others.flatMap(({ name }) => own(name)));
  for (const { server, endpoint } of others) {
    if (service.server !== null || server === null) {
      for (const former of endpoint?.formerNames ?? []) {
        taken.add(former);
      }
    }
  }
  const former = (service.endpoint?.formerNames ?? []).filter(
    (name) => !taken.has(name) && hostLabel.safeParse(name).success,
  );
  return [...new Set([...own(service.name), ...former])];
}

/** A server the others can meet. */
interface Member {
  key: string;
  address: string;
  endpoint: { host: string; port: number } | null;
}

export const nodePortOf = (row: Pick<NodeRow, "networkPort">): number =>
  row.networkPort ?? DEFAULT_PRIVATE_PORT;

/** Null for a server that has no such network: it runs a version without it, or was never reached since. */
function memberOf(deps: AppDeps, server: ServerId, nodes: ReadonlyMap<string, NodeRow>): Member | null {
  const { db } = deps;
  const row = server === null ? undefined : nodes.get(server);
  const key = server === null ? networkIdentity(deps).publicKey : (row?.networkKey ?? null);
  const address = key === null ? null : serverAddress(db, server);
  if (key === null || address === null) {
    return null;
  }
  const host = row === undefined ? getSystemInfo(deps).serverIp : row.address;
  const port = row === undefined ? mainPort(db) : nodePortOf(row);
  return { key, address, endpoint: host === null ? null : { host, port } };
}

/**
 * Whether another server is known by this key already, the panel's own included. Two that show the same one
 * can't be told apart, and the second would cut the first off from the others.
 */
export const isKeyTaken = (deps: AppDeps, node: string, key: string): boolean =>
  key === networkIdentity(deps).publicKey ||
  listNodeRows(deps.db).some(({ id, networkKey }) => id !== node && networkKey === key);

/** Projects that have something to carry between servers. */
export const spreadProjects = (db: DbHandle): NetworkedProject[] =>
  networkedProjects(db)
    .map((name) => readProject(db, name))
    .filter(({ servers }) => servers.length > 1);

/**
 * The part one server has in the private network, worked out from what this panel holds. A server meets
 * those it shares a project with, and nobody else; on each it reaches the services of the projects they
 * share, and nothing else. Null when it has nothing to say to any other. What no address is left for stays
 * out of it, and the rest goes on: a node is told all it has to know along with this.
 */
export function networkOf(deps: AppDeps, server: ServerId): LinkNetwork | null {
  const { db } = deps;
  const shared = spreadProjects(db).filter(({ servers }) => servers.includes(server));
  const ownAddress = shared.length === 0 ? null : serverAddress(db, server);
  if (ownAddress === null) {
    return null;
  }
  const nodes = new Map(listNodeRows(db).map((row) => [row.id, row]));
  const own = server === null ? undefined : nodes.get(server);
  const members = new Map<ServerId, Member>();
  for (const other of new Set(shared.flatMap(({ servers }) => servers))) {
    const member = other === server ? null : memberOf(deps, other, nodes);
    if (member !== null) {
      members.set(other, member);
    }
  }

  const reached = new Map<ServerId, string[]>();
  const network: LinkNetwork = {
    address: ownAddress,
    port: own === undefined ? mainPort(db) : nodePortOf(own),
    peers: [],
    exports: [],
    standIns: [],
  };
  for (const project of shared) {
    const callers = project.servers.flatMap((other) => members.get(other)?.address ?? []).sort();
    for (const service of project.services) {
      const isOwn = service.server === server;
      const isCalled = isOwn ? callers.length > 0 : members.has(service.server) && service.copyOn !== server;
      const address = service.endpoint === null || !isCalled ? null : serviceAddress(db, service);
      if (address === null) {
        continue;
      }
      if (isOwn) {
        network.exports.push({
          project: project.name,
          host: qualifiedName(project.name, service.name),
          address,
          callers,
        });
      } else {
        reached.set(service.server, [...(reached.get(service.server) ?? []), address]);
        network.standIns.push({
          id: service.id,
          project: project.name,
          service: service.name,
          address,
          names: namesOf(project, service),
        });
      }
    }
  }
  network.peers = [...members].map(([id, member]) => ({
    ...member,
    services: (reached.get(id) ?? []).sort(),
  }));
  return network;
}
