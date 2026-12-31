import type { IncomingMessage } from "node:http";
import { StringDecoder } from "node:string_decoder";
import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import type { AppDeps, AppEnv } from "../../core/context";
import { AppError } from "../../core/errors";
import { LinkError, readText } from "./client";
import { assertPanel, endStreams } from "./engine";
import { nodesOf } from "./manager";
import { unreachable } from "./remote";
import type { NodeRow } from "./repo";

/**
 * Work a panel has one of its nodes do, that takes a while. What it says comes back line by line, a beat
 * tells that it is still at it, and either end that gives up ends it at the other.
 */

/** A panel that hears nothing for much longer takes the link for cut. */
const BEAT_MS = 10_000;
const SILENCE_MS = BEAT_MS * 4;
/** How long the first word may take. */
export const ANSWER_MS = 30_000;
/** A line of what the work says. A tool's output can be long, and is cut on the other side already. */
const MAX_LINE_CHARS = 1024 * 1024;

/** What an error says beside its code, for whoever has words of their own for it. */
const details = z.record(z.string(), z.union([z.string(), z.number()])).optional();

/** What work says while it lasts, and how it ends. */
export const workEvent = z.discriminatedUnion("t", [
  z.object({ t: z.literal("log"), line: z.string() }),
  z.object({ t: z.literal("beat") }),
  z.object({ t: z.literal("done"), value: z.unknown() }),
  z.object({
    t: z.literal("failed"),
    message: z.string(),
    code: z.string().optional(),
    params: details,
    forbidden: z.boolean().optional(),
  }),
]);
export type WorkEvent = z.infer<typeof workEvent>;

export interface WorkContext {
  readonly signal: AbortSignal;
  log(line: string): void;
}

/** What this server is doing for its panel, for a shutdown to end. */
const running = new WeakMap<AppDeps, Set<AbortController>>();

export function trackWork(deps: AppDeps): { controller: AbortController; done: () => void } {
  const known = running.get(deps) ?? new Set();
  running.set(deps, known);
  const controller = new AbortController();
  known.add(controller);
  return { controller, done: () => known.delete(controller) };
}

const STOPPING = "server_stopping";

/** What was asked of a server that stops in the middle of it. It can be asked again once the server is back. */
export const serverStopping = (): AppError =>
  new AppError(409, STOPPING, "The server stopped, or was started again.");

/** Ends all of it, for a server that stops. */
export function endWork(deps: AppDeps): void {
  for (const controller of running.get(deps) ?? []) {
    controller.abort(serverStopping());
  }
}

/**
 * Has what this server tells its panel end by itself, for a server about to close its connections. The panel
 * then hears that it stops. Cut in the middle of it, it could only tell that the server went away.
 */
export function endAnswers(deps: AppDeps): void {
  endStreams(deps);
  endWork(deps);
}

/** Nobody but the panel this node belongs to. */
export const panelOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  assertPanel(c);
  await next();
};

/**
 * What the other server refused, as an answer to whoever asked here. That they may not ask for it is the same on both
 * servers. The rest is about how things are over there, and so in the way of what was asked here.
 */
const refusedThere = (
  { code, message, params }: { code: string; message: string; params?: z.infer<typeof details> },
  forbidden: boolean,
): AppError => new AppError(forbidden ? 403 : 409, code, message, undefined, undefined, params);

const describe = (error: unknown): Omit<Extract<WorkEvent, { t: "failed" }>, "t"> => ({
  message: error instanceof Error ? error.message : String(error),
  ...(error instanceof AppError ? { code: error.code, params: error.params } : {}),
  ...(error instanceof AppError && error.status === 403 ? { forbidden: true } : {}),
});

export interface StreamedWork {
  /** What the log of this server calls it, should it fail. */
  what: string;
  /** Goes on to its end even when the panel stops waiting. */
  finishes?: boolean;
  run(ctx: WorkContext): Promise<unknown>;
}

/** On a node: does the work and tells it as it goes, as the body of an answer. */
export function streamWork(deps: AppDeps, { what, finishes, run }: StreamedWork): ReadableStream<Uint8Array> {
  const { controller, done } = trackWork(deps);
  const encoder = new TextEncoder();
  let listening = true;
  return new ReadableStream<Uint8Array>({
    start(out) {
      const say = (event: WorkEvent) => {
        if (listening) {
          out.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        }
      };
      say({ t: "beat" });
      const beat = setInterval(() => say({ t: "beat" }), BEAT_MS);
      beat.unref();
      run({ signal: controller.signal, log: (line) => say({ t: "log", line }) })
        .then(
          // Nothing is a value too: left out of what is said, it would read as an end that went wrong.
          (value) => say({ t: "done", value: value ?? null }),
          (error: unknown) => {
            deps.logger.warn({ err: error, work: what }, "Work asked by the panel failed on this server");
            say({ t: "failed", ...describe(error) });
          },
        )
        .finally(() => {
          clearInterval(beat);
          done();
          if (listening) {
            listening = false;
            out.close();
          }
        });
    },
    cancel() {
      listening = false;
      if (finishes !== true) {
        controller.abort(new Error("The panel stopped waiting."));
      }
    },
  });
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

function attempt(read: () => unknown): unknown {
  try {
    return read();
  } catch {
    return undefined;
  }
}

const refusal = z.object({ error: z.object({ code: z.string(), message: z.string(), params: details }) });

/** What a node that refuses says of it. */
export async function failureOf(answer: IncomingMessage): Promise<Error> {
  const text = await readText(answer).catch(() => "");
  const said = refusal.safeParse(attempt(() => JSON.parse(text)));
  if (!said.success) {
    return new Error(`The other server answered ${answer.statusCode}.`);
  }
  return refusedThere(said.data.error, answer.statusCode === 403);
}

/**
 * A link that goes in the middle of something is said in the same words as one that was not there. A server
 * that stops says so itself, and not which one it is.
 */
export async function overLink<T>(node: NodeRow, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await work();
  } catch (error) {
    signal?.throwIfAborted();
    const { code } = (error ?? {}) as { code?: unknown };
    if (error instanceof AppError && code === STOPPING) {
      throw new AppError(409, STOPPING, error.message, undefined, undefined, { node: node.name });
    }
    const cut = error instanceof LinkError || code === "ECONNRESET" || code === "ERR_STREAM_PREMATURE_CLOSE";
    throw cut ? unreachable(node.name) : error;
  }
}

export interface AskedWork<T> {
  path: string;
  input: unknown;
  /** Checks what it ends with, and gives it its type. */
  read(value: unknown): T;
  /** For work whose answer is itself long. */
  maxLineChars?: number;
}

/** On the panel: has a node do the work that {@link streamWork} answers for, and waits for its end. */
export function askNode<T>(deps: AppDeps, node: NodeRow, work: AskedWork<T>, ctx: WorkContext): Promise<T> {
  return overLink(
    node,
    async () => {
      const answer = await nodesOf(deps)
        .reach(node)
        .send({
          method: "POST",
          path: work.path,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(work.input),
          signal: ctx.signal,
          timeoutMs: ANSWER_MS,
        });
      if (answer.statusCode !== 200) {
        throw await failureOf(answer);
      }
      for await (const line of linesOf(answer, work.maxLineChars ?? MAX_LINE_CHARS)) {
        const event = workEvent.parse(JSON.parse(line));
        if (event.t === "log") {
          ctx.log(event.line);
        } else if (event.t === "done") {
          return work.read(event.value);
        } else if (event.t === "failed") {
          const { code, message, params, forbidden } = event;
          throw code === undefined
            ? new Error(message)
            : refusedThere({ code, message, params }, forbidden === true);
        }
      }
      throw new LinkError("It hung up before it was done.");
    },
    ctx.signal,
  );
}

/** Whether something failed for want of a server to ask, rather than for what it answered. */
export const isAway = (error: unknown): boolean =>
  error instanceof LinkError ||
  (error instanceof AppError && (error.code === "node_unreachable" || error.code === STOPPING));
