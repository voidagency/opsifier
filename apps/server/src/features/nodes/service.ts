import {
  type AddNodeRequest,
  type BringInRequest,
  type GiveCredentialsRequest,
  MAX_NODES,
  type ManagedNode,
  type ManagedNodeList,
  type NodeCommand,
  type RemovedNode,
  type UpdateNodeRequest,
} from "@opsifier/contract";
import { nanoid } from "nanoid";
import { z } from "zod";
import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { AppError, badRequest, conflict } from "../../core/errors";
import { LINK_PREFIX } from "../../core/link/protocol";
import { type Access, canReachHost, canSeeProject } from "../access/rules";
import { assertProgramMayChange } from "../pipeline/barrier";
import { isUnderWay, listOpenMoves, serversOf } from "../project-move/repo";
import { findProject } from "../projects/repo";
import { createProject } from "../projects/service";
import { switchAmong } from "../registry/copies/meanwhile";
import { registryKeeperOf } from "../registry/projects/keeper";
import { registrySwitching } from "../registry/record";
import { sshFingerprint } from "../service-tabs/source/build/ssh-key";
import { siteRelaysOf } from "../site-relay/panel";
import { LinkError } from "./client";
import { joinCommand, leaveCommand } from "./command";
import { credentialsOf, setCredentials } from "./credentials";
import { bringProject, listNodeServices } from "./directory";
import { issueJoin } from "./join";
import { hasJoined, nodesOf } from "./manager";
import { closedTitle, orNone, panelServerOf } from "./panel-server";
import { unreachable } from "./remote";
import {
  blockNode,
  deleteNode,
  findNode,
  findNodeByName,
  insertNode,
  listNodeRows,
  type NodeRow,
  renameNode,
  updateNodeRow,
} from "./repo";
import { nodeUpdates, updateOf } from "./updates";

/** Short, since it names a socket, whose path has little room. */
const NODE_ID_LENGTH = 10;

const noSuchNode = (name: string): AppError =>
  new AppError(404, "node_not_found", `There is no node named ${name}.`, undefined, undefined, {
    node: name,
  });

export function requireNode(deps: Pick<AppDeps, "db">, name: string): NodeRow {
  const row = findNodeByName(deps.db, name);
  if (row === undefined) {
    throw noSuchNode(name);
  }
  return row;
}

function toManagedNode(deps: AppDeps, row: NodeRow, access: Access, services: number): ManagedNode {
  const { status, problem, since } = nodesOf(deps).stateOf(row);
  const usable =
    row.joinUsedAt === null && row.joinExpiresAt !== null && row.joinExpiresAt.getTime() > deps.now();
  return {
    id: row.id,
    name: row.name,
    place: row.place,
    closed: row.closed,
    status,
    since: since.toISOString(),
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    services,
    version: row.version,
    current: row.version === null || row.version === deps.config.version,
    details: canReachHost(access)
      ? {
          problem,
          address: row.address ?? row.candidates[0]?.address ?? null,
          port: row.port ?? row.candidates[0]?.port ?? null,
          hostKeys: row.hostKeys.map((line) => ({
            keyType: line.split(" ", 1)[0] ?? "",
            fingerprint: sshFingerprint(line),
          })),
          system: row.system,
          visitors: siteRelaysOf(deps).visitorsTo(row.id),
          update: updateOf(deps, row),
          strays: [...nodesOf(deps).straysOf(row.id)],
          credentials: credentialsOf(deps, row),
          commandExpiresAt:
            usable && status !== "connected" ? (row.joinExpiresAt?.toISOString() ?? null) : null,
          createdAt: row.createdAt.toISOString(),
        }
      : null,
  };
}

/** An administrator sees them all. Anyone else, those that hold a service they can see. */
export function listNodes(deps: AppDeps, access: Access): ManagedNodeList {
  const counts = new Map<string, number>();
  for (const { nodeId, projectName } of listNodeServices(deps.db)) {
    if (canSeeProject(access, projectName)) {
      counts.set(nodeId, (counts.get(nodeId) ?? 0) + 1);
    }
  }
  return {
    main: panelServerOf(deps, access),
    nodes: listNodeRows(deps.db)
      .filter((row) => canReachHost(access) || counts.has(row.id))
      .map((row) => toManagedNode(deps, row, access, counts.get(row.id) ?? 0)),
  };
}

/** One of those {@link listNodes} gives. One the caller has no part in looks like none at all. */
export function getNode(deps: AppDeps, name: string, access: Access): ManagedNode {
  const found = listNodes(deps, access).nodes.find((node) => node.name === name);
  if (found === undefined) {
    throw noSuchNode(name);
  }
  return found;
}

function assertNameFree(deps: Pick<AppDeps, "db">, name: string): void {
  if (findNodeByName(deps.db, name) !== undefined) {
    throw conflict("node_exists", "Another node has this name.", { name: "This name is taken" });
  }
}

export interface Caller {
  access: Access;
  /** The address they reached this panel on. */
  origin: string;
}

const emailOf = ({ access }: Caller): string => access.principal.user.email;

async function commandFor(deps: AppDeps, id: string, code: string, caller: Caller): Promise<NodeCommand> {
  const command = await joinCommand(deps, caller.origin, code);
  const row = findNode(deps.db, id);
  if (row?.joinExpiresAt == null) {
    throw conflict("node_removed", "This node was just removed.");
  }
  const node = getNode(deps, row.name, caller.access);
  return { node, command, expiresAt: row.joinExpiresAt.toISOString() };
}

/** Takes the name and gives the command that adds the server. Nothing is contacted until it is run. */
export async function addNode(deps: AppDeps, input: AddNodeRequest, caller: Caller): Promise<NodeCommand> {
  assertNameFree(deps, input.name);
  if (listNodeRows(deps.db).length >= MAX_NODES) {
    throw conflict("too_many_nodes", `A panel manages up to ${MAX_NODES} nodes.`, undefined, {
      max: MAX_NODES,
    });
  }
  const now = new Date(deps.now());
  const { code, columns } = issueJoin(deps);
  const row = insertNode(deps.db, {
    id: nanoid(NODE_ID_LENGTH),
    name: input.name,
    place: orNone(input.place ?? ""),
    candidates: input.address === undefined ? [] : [{ address: input.address, port: input.port ?? null }],
    ...columns,
    createdAt: now,
    updatedAt: now,
  });
  deps.actions.record({ type: "node.add", title: `Add the node ${row.name}`, actorEmail: emailOf(caller) });
  return commandFor(deps, row.id, code, caller);
}

/** Another command for a node that never joined, or whose server has to say again who it is. */
export async function renewCommand(deps: AppDeps, name: string, caller: Caller): Promise<NodeCommand> {
  const row = requireNode(deps, name);
  if (nodesOf(deps).find(row.id)?.connectedNow === true) {
    throw conflict("node_connected", `${row.name} is connected: it does not need a command.`, undefined, {
      node: row.name,
    });
  }
  const { code, columns } = issueJoin(deps);
  updateNodeRow(deps.db, row.id, { ...columns, updatedAt: new Date(deps.now()) });
  deps.actions.record({
    type: "node.command",
    title: `Make a new command for the node ${row.name}`,
    actorEmail: emailOf(caller),
  });
  return commandFor(deps, row.id, code, caller);
}

export async function updateNode(
  deps: AppDeps,
  name: string,
  change: UpdateNodeRequest,
  caller: Caller,
): Promise<ManagedNode> {
  const row = requireNode(deps, name);
  const now = new Date(deps.now());
  if (change.name !== undefined && change.name !== row.name) {
    assertNameFree(deps, change.name);
    renameNode(deps.db, row, change.name, now);
  }
  const { address, port, place, closed } = change;
  if (place !== undefined || closed !== undefined) {
    updateNodeRow(deps.db, row.id, {
      place: place === undefined ? row.place : orNone(place),
      closed: closed ?? row.closed,
      updatedAt: now,
    });
  }
  if (address !== undefined || port !== undefined) {
    updateNodeRow(deps.db, row.id, {
      ...(address === undefined && row.address === null
        ? { candidates: row.candidates.map((endpoint) => ({ ...endpoint, port: port ?? endpoint.port })) }
        : { address: address ?? row.address, port: port ?? row.port }),
      blocked: null,
      updatedAt: now,
    });
    await nodesOf(deps).reopen(row.id);
  }
  deps.actions.record({
    type: "node.update",
    title: closedTitle(`the node ${change.name ?? row.name}`, row.closed, closed ?? row.closed),
    actorEmail: emailOf(caller),
  });
  return getNode(deps, change.name ?? row.name, caller.access);
}

/** Somebody looked into what blocked it, or can't wait for the next attempt. */
export function reconnectNode(deps: AppDeps, name: string, caller: Caller): ManagedNode {
  const row = requireNode(deps, name);
  if (!hasJoined(row)) {
    throw conflict("node_waiting", `No server has joined as ${row.name} yet: run its command first.`);
  }
  blockNode(deps.db, row.id, null, new Date(deps.now()));
  nodesOf(deps).find(row.id)?.retry();
  return getNode(deps, row.name, caller.access);
}

/**
 * Takes in what a node runs in these projects, and makes the ones this panel doesn't have. That server is
 * told their variables and their people from then on, so it is never done on the word of the server alone.
 */
export async function bringIn(
  deps: AppDeps,
  name: string,
  request: BringInRequest,
  caller: Caller,
): Promise<ManagedNode> {
  const row = requireNode(deps, name);
  const remote = nodesOf(deps).reach(row);
  const read = () =>
    remote.refresh().catch((error: unknown) => {
      throw error instanceof LinkError ? unreachable(row.name) : error;
    });
  await read();
  const leftOut = new Set(remote.strays.map(({ projectName }) => projectName));
  const asked = [...new Set(request.projects)];
  const unknown = asked.filter((project) => !leftOut.has(project));
  if (unknown.length > 0) {
    throw conflict(
      "nothing_to_bring_in",
      `${row.name} runs nothing of ${unknown.join(", ")} that this panel leaves out.`,
      undefined,
      { node: row.name, projects: unknown.join(", ") },
    );
  }
  for (const project of asked) {
    // What comes in gets the variables and the network of all that is there, on a server that had neither.
    assertProgramMayChange(deps, { projectName: project, serviceName: null });
  }
  for (const project of asked) {
    if (findProject(deps.db, project) === undefined) {
      await createProject(deps, { name: project }, emailOf(caller));
    }
    bringProject(deps.db, row.id, project, new Date(deps.now()));
    deps.actions.record({
      type: "node.bring-in",
      title: `Bring in what the node ${row.name} runs of ${project}`,
      projectName: project,
      actorEmail: emailOf(caller),
    });
  }
  await read();
  return getNode(deps, row.name, caller.access);
}

/**
 * Says what a node holds of this panel's own credentials from now on: all of these, and nothing else. One
 * that is out of reach keeps those taken back until the link is there again.
 */
export function giveCredentials(
  deps: AppDeps,
  name: string,
  request: GiveCredentialsRequest,
  caller: Caller,
): ManagedNode {
  const row = requireNode(deps, name);
  const { github, destinations } = credentialsOf(deps, row);
  if (request.github && github === null) {
    throw conflict("github_not_connected", "This panel has no GitHub account to give.", {
      github: "Connect one first",
    });
  }
  const wanted = new Set(request.destinations);
  if ([...wanted].some((id) => !destinations.some((destination) => destination.id === id))) {
    throw badRequest("validation_failed", "Some fields need attention.", {
      destinations: "This destination does not exist",
    });
  }
  const changes = [
    ...(github === null
      ? []
      : [{ what: `the GitHub account ${github.login}`, before: github.given, after: request.github }]),
    ...destinations.map(({ id, name: what, given }) => ({ what, before: given, after: wanted.has(id) })),
  ];
  const given = changes.filter(({ before, after }) => after && !before);
  const taken = changes.filter(({ before, after }) => before && !after);
  setCredentials(
    deps.db,
    row.id,
    { github: request.github ? (github?.login ?? null) : null, destinations: [...wanted] },
    new Date(deps.now()),
  );
  for (const [said, some] of [
    [`Give the node ${row.name} access to`, given],
    [`Take back from the node ${row.name} its access to`, taken],
  ] as const) {
    if (some.length > 0) {
      deps.actions.record({
        type: "node.credentials",
        title: `${said} ${some.map(({ what }) => what).join(", ")}`,
        actorEmail: emailOf(caller),
      });
    }
  }
  return getNode(deps, row.name, caller.access);
}

/** Has it run the version of this panel now, without waiting for its turn or after an attempt that failed. */
export const bringToVersion = (deps: AppDeps, name: string, caller: Caller): Promise<ActionRow> =>
  nodeUpdates(deps).request(requireNode(deps, name), emailOf(caller));

/**
 * Lets go of a server. Its sites and schedules go on, out of this panel's sight, and so do its backups on
 * its own disk. The server itself takes out the key this panel came with and the credentials it was given,
 * when it can be told.
 */
/**
 * A project on its way from one server to another is seen to its end first, by those that only have apps
 * stopped for it too. A node that can't be reached can go all the same, unless the move is being worked on:
 * otherwise nobody could give up on it.
 */
function assertNothingMoves(deps: Pick<AppDeps, "db">, { id, name }: NodeRow, connected: boolean): void {
  const move = listOpenMoves(deps.db).find(
    (open) => serversOf(open).includes(id) && (connected || isUnderWay(deps.db, open)),
  );
  if (move !== undefined) {
    throw conflict(
      "node_moving",
      `${name} has a part in the move of ${move.projectName}. Remove the node once that is over.`,
      undefined,
      { project: move.projectName, node: name },
    );
  }
}

/** The same goes for a registry on it that is taking the place of another, or giving its own up. */
function assertNothingSwitches(deps: Pick<AppDeps, "db">, { id }: NodeRow, connected: boolean): void {
  const one = switchAmong(deps, ({ server }) => server === id);
  if (one !== undefined && (connected || isUnderWay(deps.db, one))) {
    throw registrySwitching(one.from.project, one.from.service);
  }
}

export async function removeNode(
  deps: AppDeps,
  name: string,
  confirm: string,
  caller: Caller,
): Promise<RemovedNode> {
  const row = requireNode(deps, name);
  if (confirm !== row.name) {
    throw conflict("confirmation_mismatch", "Type the node's exact name to confirm.", {
      confirm: "Does not match the node's name",
    });
  }
  const nodes = nodesOf(deps);
  const remote = nodes.find(row.id);
  assertNothingMoves(deps, row, remote?.connectedNow === true);
  assertNothingSwitches(deps, row, remote?.connectedNow === true);
  let keyRemoved = false;
  if (remote?.connectedNow === true) {
    try {
      await remote.client.json(z.unknown(), {
        method: "POST",
        path: `${LINK_PREFIX}/leave`,
        timeoutMs: nodes.timing.farewellMs,
      });
      keyRemoved = true;
    } catch (error) {
      deps.logger.warn({ err: error, node: row.id }, "A node could not take this panel's key out");
    }
  }
  await nodes.close(row.id);
  deleteNode(deps.db, row, new Date(deps.now()), (tx) => nodes.leaves(tx, row));
  registryKeeperOf(deps).serverLeft();
  deps.actions.record({
    type: "node.remove",
    title: `Remove the node ${row.name}`,
    actorEmail: emailOf(caller),
  });
  return { keyRemoved, leaveCommand: hasJoined(row) ? leaveCommand() : null };
}
