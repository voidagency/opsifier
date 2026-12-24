import type { IncomingMessage } from "node:http";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { AppError } from "../../core/errors";
import { LinkError, readText } from "../nodes/client";
import { nodesOf } from "../nodes/manager";
import { unreachable } from "../nodes/remote";
import { findNode, type NodeRow } from "../nodes/repo";
import type { MoveContext } from "./context";
import { openFile } from "./files";
import { BEAT_MS, MAX_PACKED_BYTES, MOVE_FILE_PATH, movePath } from "./link";
import { type InputOf, inTurn, type OperationName, type OutputOf, operations, perform } from "./operations";
import type { ServerId } from "./repo";
import { writeFile } from "./target";
import { type MovingFile, progressEvent, type Written, written } from "./wire";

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

/** A line of what an operation says. A tool's output can be long, and is cut on the other side already. */
const MAX_LINE_CHARS = 1024 * 1024;
const SILENCE_MS = BEAT_MS * 4;
const ANSWER_MS = 30_000;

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

/** The lines of an answer as they come. One that falls silent for longer than a beat takes was cut off. */
async function* linesOf(answer: IncomingMessage, maxChars: number): AsyncGenerator<string> {
  const decoder = new StringDecoder("utf8");
  let rest = "";
  let timer: NodeJS.Timeout | undefined;
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(() => answer.destroy(new LinkError("It fell silent.")), SILENCE_MS);
  };
  wait();
  try {
    for await (const chunk of answer) {
      wait();
      rest += decoder.write(chunk as Buffer);
      const lines = rest.split("\n");
      rest = lines.pop() ?? "";
      if (rest.length > maxChars) {
        throw new Error("What the other server says is too long.");
      }
      yield* lines;
    }
  } finally {
    clearTimeout(timer);
    answer.destroy();
  }
}

const failureOf = async (answer: IncomingMessage): Promise<Error> => {
  const text = await readText(answer).catch(() => "");
  const said = z
    .object({ error: z.object({ code: z.string(), message: z.string() }) })
    .safeParse(attempt(() => JSON.parse(text)));
  return said.success
    ? new AppError(409, said.data.error.code, said.data.error.message)
    : new Error(`The other server answered ${answer.statusCode}.`);
};

function attempt(read: () => unknown): unknown {
  try {
    return read();
  } catch {
    return undefined;
  }
}

const queryOf = ({ move, project, service, kind, name }: MovingFile): string =>
  new URLSearchParams({ move, project, service, kind, name }).toString();

function there(deps: AppDeps, node: NodeRow): Side {
  const remote = () => nodesOf(deps).reach(node);
  /** A link that goes in the middle of something is said in the same words as one that was not there. */
  const linked = async <T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      signal?.throwIfAborted();
      const { code } = (error ?? {}) as { code?: unknown };
      const cut =
        error instanceof LinkError || code === "ECONNRESET" || code === "ERR_STREAM_PREMATURE_CLOSE";
      throw cut ? unreachable(node.name) : error;
    }
  };
  return {
    id: node.id,
    label: node.name,
    tell: () => linked(() => remote().sync()),
    run: <N extends OperationName>(name: N, input: InputOf<N>, ctx: MoveContext) =>
      linked(async () => {
        const answer = await remote().send({
          method: "POST",
          path: movePath(name),
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
          signal: ctx.signal,
          timeoutMs: ANSWER_MS,
        });
        if (answer.statusCode !== 200) {
          throw await failureOf(answer);
        }
        const { output } = operations[name];
        for await (const line of linesOf(answer, name === "pack" ? MAX_PACKED_BYTES : MAX_LINE_CHARS)) {
          const event = progressEvent.parse(JSON.parse(line));
          if (event.t === "log") {
            ctx.log(event.line);
          } else if (event.t === "done") {
            return output.parse(event.value) as OutputOf<N>;
          } else if (event.t === "failed") {
            throw event.code === undefined
              ? new Error(event.message)
              : new AppError(409, event.code, event.message, undefined, undefined, event.params);
          }
        }
        throw new LinkError("It hung up before it was done.");
      }, ctx.signal),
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

/** Whether something failed for want of a server to ask, rather than for what it answered. */
export const isAway = (error: unknown): boolean =>
  error instanceof LinkError || (error instanceof AppError && error.code === "node_unreachable");
