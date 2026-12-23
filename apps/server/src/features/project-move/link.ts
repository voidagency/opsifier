import { Readable } from "node:stream";
import type { ReadableStream as WebStream } from "node:stream/web";
import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ApiApp, AppDeps, AppEnv } from "../../core/context";
import { AppError, notFound } from "../../core/errors";
import { LINK_PREFIX } from "../../core/link/protocol";
import { assertPanel } from "../nodes/engine";
import { openFile } from "./files";
import { inTurn, isOperation, operations, perform } from "./operations";
import { writeFile } from "./target";
import { movingFile, type ProgressEvent } from "./wire";

/** Everything a panel asks for a move goes here, and can be larger than a request usually may. */
export const MOVE_PREFIX = `${LINK_PREFIX}/move`;
export const MOVE_FILE_PATH = `${MOVE_PREFIX}/file`;
export const movePath = (operation: string): string => `${MOVE_PREFIX}/run/${operation}`;

/** What the services of a project are made of, the files typed into their settings included. */
export const MAX_PACKED_BYTES = 64 * 1024 * 1024;

/** Says that it is still at it. A panel that hears nothing for much longer takes the link for cut. */
export const BEAT_MS = 10_000;

const invalid = () => new AppError(400, "validation_failed", "This engine can't read what its panel sent.");

/** What this server is doing for a move, for a shutdown to end. */
const running = new WeakMap<AppDeps, Set<AbortController>>();

function track(deps: AppDeps): { controller: AbortController; done: () => void } {
  const known = running.get(deps) ?? new Set();
  running.set(deps, known);
  const controller = new AbortController();
  known.add(controller);
  return { controller, done: () => known.delete(controller) };
}

export function endMoves(deps: AppDeps): void {
  for (const controller of running.get(deps) ?? []) {
    controller.abort(new Error("The server is shutting down."));
  }
}

const describe = (error: unknown): Omit<Extract<ProgressEvent, { t: "failed" }>, "t"> => ({
  message: error instanceof Error ? error.message : String(error),
  ...(error instanceof AppError ? { code: error.code, params: error.params } : {}),
});

/** On a node: does its part of a move for the panel, which has the log and the last word. */
export function registerMoveEngine(app: ApiApp, deps: AppDeps): void {
  const panelOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
    assertPanel(c);
    await next();
  };
  app.use(`${MOVE_PREFIX}/*`, panelOnly);

  app.post(movePath(":operation"), bodyLimit({ maxSize: MAX_PACKED_BYTES }), async (c) => {
    const name = c.req.param("operation") ?? "";
    if (!isOperation(name)) {
      throw notFound();
    }
    const { input, finishes } = operations[name];
    const asked = input.safeParse(await c.req.json().catch(() => undefined));
    if (!asked.success) {
      throw invalid();
    }
    const { controller, done } = track(deps);
    const encoder = new TextEncoder();
    let listening = true;
    const stream = new ReadableStream<Uint8Array>({
      start(out) {
        const say = (event: ProgressEvent) => {
          if (listening) {
            out.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
          }
        };
        say({ t: "beat" });
        const beat = setInterval(() => say({ t: "beat" }), BEAT_MS);
        beat.unref();
        perform(deps, name, asked.data as never, {
          signal: controller.signal,
          log: (line) => say({ t: "log", line }),
        })
          .then(
            (value) => say({ t: "done", value }),
            (error: unknown) => {
              deps.logger.warn({ err: error, operation: name }, "A part of a move failed on this server");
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
    return c.body(stream, 200, { "Content-Type": "application/x-ndjson" });
  });

  app.get(MOVE_FILE_PATH, (c) => {
    const file = movingFile.safeParse(c.req.query());
    if (!file.success) {
      throw invalid();
    }
    const { controller, done } = track(deps);
    const bytes = openFile(deps, file.data, controller.signal);
    bytes.once("close", done);
    return c.body(Readable.toWeb(bytes) as ReadableStream, 200, { "Content-Type": "application/gzip" });
  });

  app.put(MOVE_FILE_PATH, async (c) => {
    const file = movingFile.safeParse(c.req.query());
    const body = c.req.raw.body;
    if (!file.success || body === null) {
      throw invalid();
    }
    const { controller, done } = track(deps);
    try {
      return c.json(
        await inTurn(deps, file.data.project, () =>
          writeFile(deps, file.data, Readable.fromWeb(body as WebStream), { signal: controller.signal }),
        ),
      );
    } finally {
      done();
    }
  });
}
