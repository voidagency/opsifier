import type { AppDeps } from "../../../core/context";
import { AppError, conflict } from "../../../core/errors";
import { LinkError, LinkRefusal } from "../../nodes/client";
import { hasJoined, nodesOf } from "../../nodes/manager";
import { unreachable } from "../../nodes/remote";
import { findNode, listNodeRows } from "../../nodes/repo";
import type { Operation } from "../copies/operations";
import type { ServerId } from "../copies/servers";
import { type InputOf, OPERATIONS, type OperationName, type OutputOf, PROJECTS_PATH } from "./operations";

/** Has a server do something for the projects of its panel: this one, or a node over its link. */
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
  const path = `${PROJECTS_PATH}/${name}`;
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
    const node = server === null ? undefined : findNode(deps.db, server);
    const name = node?.name ?? "The other server";
    if (error instanceof LinkError) {
      throw unreachable(name);
    }
    if (error instanceof LinkRefusal && (error.status === 404 || error.status < 300)) {
      // It was never asked this before, or answers it another way.
      const [version, panel] = [node?.version ?? "?", deps.config.version];
      const message = `${name} runs version ${version}, and this panel ${panel}. Update the node first.`;
      throw conflict("node_outdated", message, undefined, { node: name, version, panel });
    }
    if (error instanceof LinkRefusal) {
      const status = ([400, 403, 409] as const).find((one) => one === error.status) ?? 502;
      const said = `${name} answered: ${error.message}`;
      throw new AppError(status, "node_refused", said, undefined, undefined, { node: name });
    }
    throw error;
  }
}

/** Null for a server that says nothing, or runs a version that doesn't know the question. */
export async function tryOn<N extends OperationName>(
  deps: AppDeps,
  server: ServerId,
  name: N,
  input: InputOf<N>,
): Promise<OutputOf<N> | null> {
  try {
    return await callOn(deps, server, name, input);
  } catch (error) {
    if (!(error instanceof AppError || error instanceof LinkError || error instanceof LinkRefusal)) {
      throw error;
    }
    deps.logger.info({ err: error, node: server, asked: name }, "A server did not answer about registries");
    return null;
  }
}

/** The panel's own server, and its nodes. */
export const allServers = (deps: Pick<AppDeps, "db">): ServerId[] => [
  null,
  ...listNodeRows(deps.db)
    .filter(hasJoined)
    .map(({ id }) => id),
];
