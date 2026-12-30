import type { AppDeps } from "../../../core/context";
import { AppError } from "../../../core/errors";
import { LinkError, LinkRefusal } from "../../nodes/client";
import { listNodeServices } from "../../nodes/directory";
import { hasJoined, nodesOf } from "../../nodes/manager";
import { unreachable } from "../../nodes/remote";
import { findNode, listNodeRows } from "../../nodes/repo";
import { listOpenMoves } from "../../project-move/repo";
import type { ServiceTarget } from "../../services/service";
import { findRegistry, listRegistries, targetOf } from "../record";
import { type InputOf, OPERATIONS, type Operation, type OperationName, type OutputOf } from "./operations";
import { type Pairs, readPairs } from "./pairs";
import { COPIES_PATH, type Survey, type SurveyedRegistry } from "./wire";

/** A server of the panel, by the id of its node. Null for the panel's own. */
export type ServerId = string | null;

/** Has the server of a registry do something, whichever it is. */
export async function callOn<N extends OperationName>(
  deps: AppDeps,
  server: ServerId,
  name: N,
  input: InputOf<N>,
): Promise<OutputOf<N>> {
  const { output, timeoutMs, maxBytes, run } = OPERATIONS[name] as unknown as Operation<
    InputOf<N>,
    OutputOf<N>
  >;
  if (server === null) {
    return run(deps, input);
  }
  const node = findNode(deps.db, server);
  if (node === undefined) {
    throw new LinkError("That server is not one of this panel any more.");
  }
  const path = `${COPIES_PATH}/${name}`;
  return nodesOf(deps)
    .reach(node)
    .client.json(output, { method: "POST", path, body: input, timeoutMs, maxBytes });
}

/** The same for somebody who waits for it: what went wrong on the way is said in words of the panel. */
export async function askOf<N extends OperationName>(
  deps: AppDeps,
  server: ServerId,
  name: N,
  input: InputOf<N>,
): Promise<OutputOf<N>> {
  try {
    return await callOn(deps, server, name, input);
  } catch (error) {
    const node = server === null ? "" : (findNode(deps.db, server)?.name ?? "The other server");
    if (error instanceof LinkError) {
      throw unreachable(node);
    }
    if (error instanceof LinkRefusal) {
      const status = ([400, 403, 404, 409] as const).find((one) => one === error.status) ?? 502;
      const said = `${node} answered: ${error.message}`;
      throw new AppError(status, "node_refused", said, undefined, undefined, { node });
    }
    throw error;
  }
}

/** A registry and the server it is on, as this panel has it listed, whether that server answers or not. */
export interface Listed {
  id: string;
  server: ServerId;
  target: ServiceTarget;
}

/** Null for one that is nowhere any more. */
export function listedAt(deps: Pick<AppDeps, "db">, id: string): Listed | null {
  const record = findRegistry(deps, id);
  if (record !== undefined) {
    return { id, server: null, target: targetOf(record) };
  }
  const row = listNodeServices(deps.db).find(({ serviceId }) => serviceId === id);
  return row === undefined
    ? null
    : { id, server: row.nodeId, target: { projectName: row.projectName, serviceName: row.name } };
}

/** Whether a server can be asked something now. */
export const isReady = (deps: AppDeps, server: ServerId): boolean =>
  server === null || nodesOf(deps).find(server)?.connectedNow === true;

/** What a server said of its registries. `outdated`: it runs a version that knows nothing of copies. */
export interface Asked {
  server: ServerId;
  survey: Survey | "silent" | "outdated";
}

export interface Placed extends SurveyedRegistry {
  server: ServerId;
}

async function ask(deps: AppDeps, server: ServerId, rooms: boolean): Promise<Asked> {
  try {
    return { server, survey: await callOn(deps, server, "survey", { rooms }) };
  } catch (error) {
    if (error instanceof LinkRefusal && (error.status === 404 || error.status < 300)) {
      return { server, survey: "outdated" };
    }
    if (!(error instanceof AppError || error instanceof LinkError)) {
      deps.logger.warn({ err: error, node: server }, "A server did not say which registries it has");
    }
    return { server, survey: "silent" };
  }
}

/** The registries of all the servers of a panel, as they were a moment ago. */
export class Around {
  /** Whether a registry that is not in here is nowhere. */
  readonly isWhole: boolean;
  private readonly byId: ReadonlyMap<string, Placed>;

  constructor(
    readonly servers: readonly Asked[],
    readonly registries: readonly Placed[],
    private readonly pairs: Pairs,
    isMoving: boolean,
  ) {
    this.byId = new Map(registries.map((registry) => [registry.id, registry]));
    this.isWhole = !isMoving && servers.every(({ survey }) => typeof survey !== "string");
  }

  find(id: string): Placed | undefined {
    return this.byId.get(id);
  }

  surveyOf(server: ServerId): Asked["survey"] {
    return this.servers.find((one) => one.server === server)?.survey ?? "silent";
  }

  /** The id of the registry this one is to be a copy of. Null when it is to copy none. */
  originalOf(id: string): string | null {
    return this.pairs.get(id) ?? null;
  }

  copiesOf(original: string): Placed[] {
    return this.registries.filter(({ id }) => this.originalOf(id) === original);
  }
}

/** Asks the servers which registries they have: all of them, or with `known` those said to have one. */
export async function lookAround(
  deps: AppDeps,
  { rooms = false, known = false }: { rooms?: boolean; known?: boolean } = {},
): Promise<Around> {
  const nodes = listNodeRows(deps.db)
    .filter(hasJoined)
    .map(({ id }) => id)
    .filter(
      (nodeId) =>
        !known || listNodeServices(deps.db, { nodeId }).some(({ summary }) => summary.type === "registry"),
    );
  const isOwnWanted = !known || listRegistries(deps).length > 0;
  const servers = await Promise.all(
    [...(isOwnWanted ? [null] : []), ...nodes].map((server) => ask(deps, server, rooms)),
  );

  // What a node calls its registries is what this panel lists it under, and one it does not list is not believed.
  const listed = new Map(listNodeServices(deps.db).map((row) => [row.serviceId, row]));
  // What is on its way to another server is on two of them, and on neither for sure.
  const moving = new Set(listOpenMoves(deps.db).map(({ projectName }) => projectName));
  const registries = servers
    .flatMap(({ server, survey }) =>
      (typeof survey === "string" ? [] : survey.registries).flatMap((registry): Placed[] => {
        if (server === null) {
          return [{ ...registry, server }];
        }
        const row = listed.get(registry.id);
        return row?.nodeId === server
          ? [{ ...registry, project: row.projectName, service: row.name, server }]
          : [];
      }),
    )
    .filter(({ project }) => !moving.has(project));
  return new Around(servers, registries, readPairs(deps.db), moving.size > 0);
}
