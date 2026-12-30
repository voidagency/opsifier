import type { Readable } from "node:stream";
import type { AppDeps } from "../../core/context";
import { readText } from "../nodes/client";
import { nodesOf } from "../nodes/manager";
import { findNode, type NodeRow } from "../nodes/repo";
import { ANSWER_MS, askNode, failureOf, overLink } from "../nodes/work";
import type { MoveContext } from "./context";
import { openFile } from "./files";
import { MAX_PACKED_BYTES, MOVE_FILE_PATH, movePath } from "./link";
import { type InputOf, inTurn, type OperationName, type OutputOf, operations, perform } from "./operations";
import type { ServerId } from "./repo";
import { writeFile } from "./target";
import { type MovingFile, type Written, written } from "./wire";

/** A server a move has something to do on, asked the same way whichever it is. */
export interface Side {
  readonly id: ServerId;
  /** How a log calls it. */
  readonly label: string;
  /** Has it know everything decided on this panel up to now: what is held back, and whose visitors it gets. */
  tell(): Promise<void>;
  run<N extends OperationName>(name: N, input: InputOf<N>, ctx: MoveContext): Promise<OutputOf<N>>;
  /** What a file or folder of a service holds, compressed. */
  read(file: MovingFile, ctx: MoveContext): Promise<Readable>;
  write(file: MovingFile, bytes: Readable, ctx: MoveContext): Promise<Written>;
}

function here(deps: AppDeps): Side {
  return {
    id: null,
    label: "this server",
    tell: async () => {},
    run: (name, input, ctx) => perform(deps, name, input, ctx),
    read: async (file, ctx) => openFile(deps, file, ctx.signal),
    write: (file, bytes, ctx) => inTurn(deps, file.project, () => writeFile(deps, file, bytes, ctx)),
  };
}

const queryOf = ({ move, project, service, kind, name }: MovingFile): string =>
  new URLSearchParams({ move, project, service, kind, name }).toString();

function there(deps: AppDeps, node: NodeRow): Side {
  const remote = () => nodesOf(deps).reach(node);
  const linked = <T>(work: () => Promise<T>, signal?: AbortSignal) => overLink(node, work, signal);
  return {
    id: node.id,
    label: node.name,
    tell: () => linked(() => remote().sync()),
    run: <N extends OperationName>(name: N, input: InputOf<N>, ctx: MoveContext) =>
      askNode(
        deps,
        node,
        {
          path: movePath(name),
          input,
          read: (value) => operations[name].output.parse(value) as OutputOf<N>,
          ...(name === "pack" ? { maxLineChars: MAX_PACKED_BYTES } : {}),
        },
        ctx,
      ),
    read: (file, ctx) =>
      linked(async () => {
        const answer = await remote().send({
          path: `${MOVE_FILE_PATH}?${queryOf(file)}`,
          signal: ctx.signal,
          timeoutMs: ANSWER_MS,
        });
        if (answer.statusCode !== 200) {
          throw await failureOf(answer);
        }
        return answer;
      }, ctx.signal),
    write: (file, bytes, ctx) =>
      linked(async () => {
        const answer = await remote().send({
          method: "PUT",
          path: `${MOVE_FILE_PATH}?${queryOf(file)}`,
          headers: { "content-type": "application/gzip" },
          body: bytes,
          signal: ctx.signal,
        });
        if (answer.statusCode !== 200) {
          throw await failureOf(answer);
        }
        return written.parse(JSON.parse(await readText(answer)));
      }, ctx.signal),
  };
}

/** The server of that identifier, or null for a node that was removed meanwhile. */
export function sideOf(deps: AppDeps, id: ServerId): Side | null {
  if (id === null) {
    return here(deps);
  }
  const node = findNode(deps.db, id);
  return node === undefined ? null : there(deps, node);
}
