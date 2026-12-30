import type { AppDeps } from "../../core/context";
import type { MovingUser } from "../../core/db/schema";
import { nodesOf } from "../nodes/manager";
import { findNode } from "../nodes/repo";
import { isAway } from "../nodes/work";
import { namesOf, type PlacedService, readProject } from "../private-network/plan";
import { isNetworked } from "../private-network/repo";
import type { MoveContext } from "./context";
import type { ServerId } from "./repo";
import { sideOf } from "./side";
import type { AskedUses, UsingService } from "./wire";

/** Answered by every engine without looking anything up. */
const LIGHT_PATH = "/api/v1/health";
const ROUND_TRIPS = 3;
const ROUND_TRIP_LIMIT_MS = 5_000;

/** A service of the project, where it is today. */
export interface Party {
  id: string;
  name: string;
  server: ServerId;
  /** Where it answers. Null when nobody was told. */
  port: number | null;
  /** These are null when its server could not be asked. */
  kind: UsingService["kind"] | null;
  running: boolean | null;
  up: boolean | null;
}

/** A service that calls another one today, when one of the two moves and the other doesn't. */
export interface Call {
  caller: Party;
  called: Party;
  /** Whether it takes the address and the password of the other from the panel. */
  refers: boolean;
}

/** What the services of one server call. Null when it can't be asked, or runs a version that doesn't know. */
async function askUses(
  deps: AppDeps,
  server: ServerId,
  asked: AskedUses,
  ctx: MoveContext,
): Promise<UsingService[] | null> {
  if (server !== null) {
    const isInStep = findNode(deps.db, server)?.version === deps.config.version;
    if (!isInStep || nodesOf(deps).find(server)?.connectedNow !== true) {
      return null;
    }
  }
  try {
    return (await sideOf(deps, server)?.run("uses", asked, ctx))?.services ?? null;
  } catch (error) {
    if (isAway(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * Who calls whom between what moves and what stays, as far as the settings of each say. Only what works
 * today counts: without the private network, a service reaches those of its own server and no other.
 */
export async function findCalls(
  deps: AppDeps,
  project: string,
  { from, moving }: { from: ServerId; moving: ReadonlySet<string> },
  ctx: MoveContext,
): Promise<{ calls: Call[]; unasked: ServerId[] }> {
  const read = readProject(deps.db, project);
  const networked = isNetworked(deps.db, project);
  const services = read.services
    .filter(({ endpoint }) => endpoint !== null)
    .map((service) => ({ name: service.name, names: namesOf(read, service) }));

  const said = new Map<string, UsingService>();
  const unasked: ServerId[] = [];
  await Promise.all(
    (networked ? read.servers : [from]).map(async (server) => {
      const answer = await askUses(deps, server, { project, services }, ctx);
      if (answer === null) {
        unasked.push(server);
      }
      // A node speaks for the services this panel knows it has, and for no other.
      for (const { id, name, ...rest } of answer ?? []) {
        if (
          read.services.some((known) => known.id === id && known.name === name && known.server === server)
        ) {
          said.set(id, { id, name, ...rest });
        }
      }
    }),
  );

  const partyOf = ({ id, name, server, endpoint }: PlacedService): Party => ({
    id,
    name,
    server,
    port: endpoint?.port ?? null,
    kind: said.get(id)?.kind ?? null,
    running: said.get(id)?.running ?? null,
    up: said.get(id)?.up ?? null,
  });
  const calls = read.services.flatMap((caller) => {
    const own = said.get(caller.id);
    return read.services
      .filter(
        (called) =>
          own?.uses.includes(called.name) === true &&
          moving.has(caller.name) !== moving.has(called.name) &&
          (networked || caller.server === called.server),
      )
      .map((called) => ({
        caller: partyOf(caller),
        called: partyOf(called),
        refers: own?.refersTo.includes(called.name) === true,
      }));
  });
  return { calls, unasked };
}

const unique = (parties: readonly Party[]): Party[] => [
  ...new Map(parties.map((party) => [party.id, party])).values(),
];

/**
 * Everything that is to run, stays, and calls what moves. One that isn't all there can write to it as much as
 * any other.
 */
const callersThatStay = (calls: readonly Call[], moving: ReadonlySet<string>): Party[] =>
  unique(calls.map(({ caller }) => caller)).filter(({ name, up }) => !moving.has(name) && up === true);

/** The apps that stop for as long as what they call is on its way. */
export const usersOf = (calls: readonly Call[], moving: ReadonlySet<string>): MovingUser[] =>
  callersThatStay(calls, moving)
    .filter(({ kind }) => kind === "app")
    .map(({ id, name, server, running }) => ({ id, name, server, running: running === true }));

/** Those that go on as they are: a stack or a box is not the panel's to stop, and a database holds data. */
export const bystandersOf = (calls: readonly Call[], moving: ReadonlySet<string>): Party[] =>
  callersThatStay(calls, moving).filter(({ kind }) => kind !== "app");

/** How long it takes to ask a node something and hear back, in milliseconds. Null when it can't be told. */
export async function roundTripTo(deps: AppDeps, node: string): Promise<number | null> {
  const remote = nodesOf(deps).find(node);
  if (remote?.connectedNow !== true) {
    return null;
  }
  let shortest = Number.POSITIVE_INFINITY;
  try {
    for (let turn = 0; turn < ROUND_TRIPS; turn++) {
      const askedAt = performance.now();
      const answer = await remote.send({ path: LIGHT_PATH, timeoutMs: ROUND_TRIP_LIMIT_MS });
      shortest = Math.min(shortest, performance.now() - askedAt);
      // Read to its end, so that the next one goes over the same connection.
      for await (const _ of answer) {
      }
    }
  } catch {
    return null;
  }
  return Math.max(1, Math.round(shortest));
}
