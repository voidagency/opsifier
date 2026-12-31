import { currentSource } from "../../core/actions/source";
import type { AppDeps } from "../../core/context";
import { AppError } from "../../core/errors";
import { nodesOf } from "../nodes/manager";
import { ownServerName } from "../nodes/panel-server";
import type { NodeRow } from "../nodes/repo";
import { askNode, overLink, type WorkContext } from "../nodes/work";
import { operationPath } from "./link";
import { type InputOf, type OperationName, type OutputOf, operations, perform } from "./operations";

/** A server that has a part of the project, asked the same way whichever it is. */
export interface Side {
  /** Null for the panel's own server. */
  readonly node: NodeRow | null;
  /** How a log calls it. */
  readonly label: string;
  run<N extends OperationName>(name: N, input: InputOf<N>, ctx: WorkContext): Promise<OutputOf<N>>;
  /** Has it know everything decided on this panel up to now: the copy, its variables and its people. */
  tell(): Promise<void>;
  /** Has this panel list what the server has by now. */
  read(): Promise<void>;
}

export const here = (deps: AppDeps): Side => ({
  node: null,
  label: ownServerName(deps) ?? "this server",
  run: (name, input, ctx) => perform(deps, name, input, ctx),
  tell: async () => {},
  read: async () => {},
});

/** What a node refuses of itself says nothing of which server that is: these are the ones it matters for. */
const NAMED: Record<string, { code: string; message: (node: string, message: string) => string }> = {
  capacity_exceeded: {
    code: "node_capacity_exceeded",
    message: (node, message) => `A part of this copy would run on ${node}. ${message}`,
  },
  project_exists: {
    code: "node_project_exists",
    message: (node) => `${node} still holds services of another project with this name. Choose another name.`,
  },
};

function naming(error: unknown, node: NodeRow): unknown {
  const named = error instanceof AppError ? NAMED[error.code] : undefined;
  return error instanceof AppError && named !== undefined
    ? new AppError(error.status, named.code, named.message(node.name, error.message), undefined, undefined, {
        ...error.params,
        node: node.name,
      })
    : error;
}

export function there(deps: AppDeps, node: NodeRow): Side {
  const remote = () => nodesOf(deps).reach(node);
  return {
    node,
    label: node.name,
    run: async <N extends OperationName>(name: N, input: InputOf<N>, ctx: WorkContext) => {
      try {
        return await askNode(
          deps,
          node,
          {
            path: operationPath(name),
            input: { by: currentSource() ?? { origin: "system" }, asked: input },
            read: (value) => operations[name].output.parse(value) as OutputOf<N>,
          },
          ctx,
        );
      } catch (error) {
        throw naming(error, node);
      }
    },
    tell: () => overLink(node, () => remote().sync()),
    read: () => overLink(node, () => remote().refresh()),
  };
}
