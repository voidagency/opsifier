import { bodyLimit } from "hono/body-limit";
import { runAs } from "../../core/actions/source";
import type { ApiApp, AppDeps } from "../../core/context";
import { AppError, notFound } from "../../core/errors";
import { LINK_PREFIX } from "../../core/link/protocol";
import { panelOnly, streamWork } from "../nodes/work";
import { isOperation, operations, perform } from "./operations";
import { orderOf } from "./wire";

const PREFIX = `${LINK_PREFIX}/duplicate`;
export const operationPath = (operation: string): string => `${PREFIX}/run/${operation}`;

/** Names and what is said of them, for as many services as a project holds. */
const MAX_BYTES = 1024 * 1024;

/** On a node: makes its part of a copy for the panel, which has the log and the last word. */
export function registerDuplicateEngine(app: ApiApp, deps: AppDeps): void {
  app.use(`${PREFIX}/*`, panelOnly);

  app.post(operationPath(":operation"), bodyLimit({ maxSize: MAX_BYTES }), async (c) => {
    const name = c.req.param("operation") ?? "";
    if (!isOperation(name)) {
      throw notFound();
    }
    const { input, finishes } = operations[name];
    const order = orderOf(input).safeParse(await c.req.json().catch(() => undefined));
    if (!order.success) {
      throw new AppError(400, "validation_failed", "This engine can't read what its panel sent.");
    }
    const { by, asked } = order.data;
    const stream = streamWork(deps, {
      what: `duplicate/${name}`,
      finishes,
      run: (ctx) => runAs(by, () => perform(deps, name, asked as never, ctx)),
    });
    return c.body(stream, 200, { "Content-Type": "application/x-ndjson" });
  });
}
