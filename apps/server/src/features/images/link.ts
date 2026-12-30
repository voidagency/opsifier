import { rm } from "node:fs/promises";
import { Readable } from "node:stream";
import type { ReadableStream as WebStream } from "node:stream/web";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";
import type { ApiApp, AppDeps } from "../../core/context";
import { AppError } from "../../core/errors";
import { LINK_PREFIX } from "../../core/link/protocol";
import type { NodeRow } from "../nodes/repo";
import { askNode, panelOnly, streamWork, trackWork, type WorkContext } from "../nodes/work";
import { treeBytes } from "../service-tabs/source/build/archive";
import { performBuild } from "./build";
import { builderOf } from "./builder";
import { assertRoomFor, receiveCode, sendCode, withSentCode } from "./code";
import { checkServer } from "./needs";
import { asFailure } from "./problems";
import {
  type BuildOrder,
  type BuiltImage,
  builtImage,
  type CheckOrder,
  checkOrder,
  type PreparedBuilder,
  type PrepareOrder,
  preparedBuilder,
  prepareOrder,
  removeOrder,
  roomOrder,
  sentOrder,
} from "./wire";

export const IMAGE_LINK_PREFIX = `${LINK_PREFIX}/images`;
const pathOf = (operation: string) => `${IMAGE_LINK_PREFIX}/${operation}`;
const CODE_PATH = pathOf("code");

/** An order holds a build's arguments and secrets, which are files at times. */
const MAX_ORDER_BYTES = 16 * 1024 * 1024;

const invalid = () => new AppError(400, "validation_failed", "This engine can't read what its panel sent.");

/** On a node: builds for its panel, which keeps the trace and gives the names. */
export function registerImageEngine(app: ApiApp, deps: AppDeps): void {
  app.use(`${IMAGE_LINK_PREFIX}/*`, panelOnly);
  const answer = <T>(
    operation: string,
    schema: z.ZodType<T>,
    run: (order: T, ctx: WorkContext) => Promise<unknown>,
  ) => {
    app.post(pathOf(operation), bodyLimit({ maxSize: MAX_ORDER_BYTES }), async (c) => {
      const order = schema.safeParse(await c.req.json().catch(() => undefined));
      if (!order.success) {
        throw invalid();
      }
      const stream = streamWork(deps, {
        what: `images/${operation}`,
        run: (ctx) =>
          run(order.data, ctx).catch((error: unknown) => {
            throw asFailure(error);
          }),
      });
      return c.body(stream, 200, { "Content-Type": "application/x-ndjson" });
    });
  };
  answer("check", checkOrder, (order, ctx) => checkServer(deps, order, ctx));
  answer("room", roomOrder, ({ bytes }, ctx) => assertRoomFor(deps, bytes, ctx));
  answer("build", sentOrder, ({ code, ...order }, ctx) =>
    withSentCode(deps, code, (tree) => performBuild(deps, order, tree, ctx)),
  );
  answer("prepare", prepareOrder, ({ builder, accounts }, ctx) =>
    builderOf(deps).prepare(builder, accounts, ctx),
  );
  answer("remove", removeOrder, (_order, ctx) => builderOf(deps).remove(ctx));

  // As large as a repository, and counted as it is unpacked.
  app.put(CODE_PATH, async (c) => {
    const { body } = c.req.raw;
    if (body === null) {
      throw invalid();
    }
    const { controller, done } = trackWork(deps);
    try {
      return c.json({
        id: await receiveCode(deps, Readable.fromWeb(body as WebStream), controller.signal),
      });
    } catch (error) {
      throw asFailure(error);
    } finally {
      done();
    }
  });
}

/** A server that builds, asked the same way wherever it is. */
export interface BuildServer {
  /** Throws what it lacks to build. */
  check(order: CheckOrder, ctx: WorkContext): Promise<PreparedBuilder>;
  /** From the files in `tree`, a folder of the panel's own server that may be gone before this ends. */
  build(order: BuildOrder, tree: string, ctx: WorkContext): Promise<BuiltImage>;
  prepare(order: PrepareOrder, ctx: WorkContext): Promise<PreparedBuilder>;
  remove(ctx: WorkContext): Promise<void>;
}

/** Null for the panel's own server. */
export function buildServer(deps: AppDeps, node: NodeRow | null): BuildServer {
  if (node === null) {
    const builder = builderOf(deps);
    return {
      check: (order, ctx) => checkServer(deps, order, ctx),
      build: (order, tree, ctx) => performBuild(deps, order, tree, ctx),
      prepare: (order, ctx) => builder.prepare(order.builder, order.accounts, ctx),
      remove: (ctx) => builder.remove(ctx),
    };
  }
  const ask = <T>(operation: string, input: unknown, read: (value: unknown) => T, ctx: WorkContext) =>
    askNode(deps, node, { path: pathOf(operation), input, read }, ctx);
  return {
    check: (order, ctx) => ask("check", order, (value) => preparedBuilder.parse(value), ctx),
    build: async (order, tree, ctx) => {
      // Asked first: a server that stops reading what it is sent closes the connection, and its reason is lost.
      await ask("room", { bytes: await treeBytes(tree) }, () => undefined, ctx);
      ctx.log(`Sending the code to ${node.name}`);
      const code = await sendCode(deps, node, CODE_PATH, tree, ctx);
      // It is there now, and a build can take long.
      await rm(tree, { recursive: true, force: true });
      return ask("build", { ...order, code }, (value) => builtImage.parse(value), ctx);
    },
    prepare: (order, ctx) => ask("prepare", order, (value) => preparedBuilder.parse(value), ctx),
    remove: (ctx) => ask("remove", {}, () => undefined, ctx),
  };
}
