import { Readable } from "node:stream";
import type { ReadableStream as WebStream } from "node:stream/web";
import { bodyLimit } from "hono/body-limit";
import type { ApiApp, AppDeps } from "../../core/context";
import { AppError, notFound } from "../../core/errors";
import { LINK_PREFIX } from "../../core/link/protocol";
import { panelOnly, streamWork, trackWork } from "../nodes/work";
import { openFile } from "./files";
import { inTurn, isOperation, operations, perform } from "./operations";
import { writeFile } from "./target";
import { movingFile } from "./wire";

/** Everything a panel asks for a move goes here, and can be larger than a request usually may. */
export const MOVE_PREFIX = `${LINK_PREFIX}/move`;
export const MOVE_FILE_PATH = `${MOVE_PREFIX}/file`;
export const movePath = (operation: string): string => `${MOVE_PREFIX}/run/${operation}`;

/** What the services of a project are made of, the files typed into their settings included. */
export const MAX_PACKED_BYTES = 64 * 1024 * 1024;

const invalid = () => new AppError(400, "validation_failed", "This engine can't read what its panel sent.");

/** On a node: does its part of a move for the panel, which has the log and the last word. */
export function registerMoveEngine(app: ApiApp, deps: AppDeps): void {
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
    const stream = streamWork(deps, {
      what: `move/${name}`,
      finishes,
      run: (ctx) => perform(deps, name, asked.data as never, ctx),
    });
    return c.body(stream, 200, { "Content-Type": "application/x-ndjson" });
  });

  app.get(MOVE_FILE_PATH, (c) => {
    const file = movingFile.safeParse(c.req.query());
    if (!file.success) {
      throw invalid();
    }
    const { controller, done } = trackWork(deps);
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
    const { controller, done } = trackWork(deps);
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
