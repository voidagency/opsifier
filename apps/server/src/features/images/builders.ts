import { existsSync } from "node:fs";
import {
  type ImageBuilder,
  type ImageProblem,
  imageBuilderActionType,
  MAIN_NODE,
  type saveImageBuilderRequest,
} from "@opsifier/contract";
import type { z } from "zod";
import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import type { ImageBuilderState } from "../../core/db/schema";
import { badRequest, conflict, notFound } from "../../core/errors";
import { assertSameVersion } from "../nodes/exchange";
import { nodesOf } from "../nodes/manager";
import { findNode, type NodeRow } from "../nodes/repo";
import { requireNode } from "../nodes/service";
import { trackWork } from "../nodes/work";
import { builderOf } from "./builder";
import { buildServer } from "./link";
import { builderOrderOf, mirrorAccountOf } from "./plan";
import { problemOf } from "./problems";
import {
  type BuilderRow,
  deleteBuilder,
  deleteTrouble,
  findBuilder,
  findDestination,
  findTrouble,
  type ImageRow,
  listBuilders,
  listImages,
  listOpenBuilds,
  saveBuilder,
  updateBuilder,
  updateImageRow,
} from "./repo";
import { endTrouble } from "./troubles";
import type { PreparedBuilder } from "./wire";

const NOT_STARTED: ImageBuilderState = {
  status: "idle",
  problem: null,
  engine: null,
  platforms: [],
  preparedAt: null,
};

/** The node a builder is on. Null for the panel's own server. */
export const nodeOfBuilder = (deps: Pick<AppDeps, "db">, { nodeId }: BuilderRow): NodeRow | null =>
  nodeId === null ? null : (findNode(deps.db, nodeId) ?? null);

export const serverOfBuilder = (deps: Pick<AppDeps, "db">, builder: BuilderRow): string =>
  nodeOfBuilder(deps, builder)?.name ?? MAIN_NODE;

/**
 * Where an image is built: the server it names, or whichever builds those that name none. Nowhere once the
 * server it named is gone: it never goes to one that nobody chose for it.
 */
export const builderFor = (
  builders: readonly BuilderRow[],
  image: Pick<ImageRow, "builderId" | "lostServer">,
): BuilderRow | null =>
  image.lostServer !== null
    ? null
    : (builders.find(({ id }) => id === image.builderId) ??
      builders.find(({ isDefault }) => isDefault) ??
      null);

/**
 * Which server builds the images that name none once the one that does is gone: the panel's own when it
 * builds, or else the one that was allowed to first.
 */
function heirOf(builders: readonly BuilderRow[], gone: BuilderRow): BuilderRow | null {
  const others = gone.isDefault ? builders.filter(({ id }) => id !== gone.id) : [];
  return others.find(({ nodeId }) => nodeId === null) ?? others[0] ?? null;
}

/**
 * A node that builds is about to be removed. The images that name it wait for somebody to choose another
 * server, and those that name none go to the heir, as whoever removes it was told.
 */
export function letGo(tx: DbHandle, node: NodeRow): void {
  const builders = listBuilders(tx);
  const gone = builders.find(({ nodeId }) => nodeId === node.id);
  if (gone === undefined) {
    return;
  }
  for (const image of listImages(tx)) {
    if (image.builderId === gone.id) {
      updateImageRow(tx, image.id, { lostServer: node.name });
    }
  }
  const heir = heirOf(builders, gone);
  // First: one server at most is the default.
  deleteBuilder(tx, gone.id);
  deleteTrouble(tx, "server", gone.id);
  if (heir !== null) {
    updateBuilder(tx, heir.id, { isDefault: true });
  }
}

/** Why an image is built nowhere, for whoever wants it built or wonders what it waits for. */
export const serverGone = (server: string): ImageProblem => ({
  code: "server_gone",
  message: `This image was built on ${server}, which is no longer one of the panel's servers. Choose another one in its settings.`,
  params: { server },
});

/**
 * How long a node has to stay before it is given a build again. One that was cut off is often cut off once
 * more within seconds: a machine that wakes up starts again whatever ran there.
 */
export const STEADY_MS = 30_000;

/** When each node was last seen to go, or to come back. */
const stirred = new WeakMap<AppDeps, Map<string, number>>();
const stirredIn = (deps: AppDeps): Map<string, number> => {
  const known = stirred.get(deps) ?? new Map<string, number>();
  stirred.set(deps, known);
  return known;
};

/** A node did not answer a build. Its link can take a while to be seen cut. */
export const noteAway = (deps: AppDeps, nodeId: string): void => {
  stirredIn(deps).set(nodeId, deps.now());
};

/** The link to a node is there. The first one since the panel started is no return. */
export const noteBack = (deps: AppDeps, nodeId: string): void => {
  const known = stirredIn(deps);
  known.set(nodeId, known.has(nodeId) ? deps.now() : Number.NEGATIVE_INFINITY);
};

/** Why a builder's server can't be asked anything, and since when. Null when it can. */
export function whyAway(deps: AppDeps, node: NodeRow | null): { problem: ImageProblem; since: Date } | null {
  if (node === null) {
    return null;
  }
  const server = node.name;
  const { since } = nodesOf(deps).stateOf(node);
  const last = stirredIn(deps).get(node.id) ?? Number.NEGATIVE_INFINITY;
  const unsteady = deps.now() - last < STEADY_MS;
  if (nodesOf(deps).find(node.id)?.connectedNow !== true || unsteady) {
    return {
      problem: { code: "server_unreachable", message: `${server} can't be reached.`, params: { server } },
      since: unsteady ? new Date(last) : since,
    };
  }
  if (node.version === null || node.version === deps.config.version) {
    return null;
  }
  const { version } = node;
  const panel = deps.config.version;
  return {
    problem: {
      code: "server_outdated",
      message: `${server} runs version ${version}, and this panel ${panel}. Update it to build there.`,
      params: { server, version, panel },
    },
    since,
  };
}

function describe(deps: Pick<AppDeps, "db">, row: BuilderRow): ImageBuilder {
  const mirror = row.mirrorId === null ? undefined : findDestination(deps.db, row.mirrorId);
  const builders = listBuilders(deps.db);
  const open = listOpenBuilds(deps.db);
  const heir = heirOf(builders, row);
  return {
    server: serverOfBuilder(deps, row),
    isDefault: row.isDefault,
    cpus: row.cpus,
    memoryMb: row.memoryMb,
    atOnce: row.atOnce,
    cacheGb: row.cacheGb,
    mirror: mirror === undefined ? null : { id: mirror.id, name: mirror.name, address: mirror.address },
    ...row.state,
    // What its last build found missing there says more than that it once started.
    problem: row.state.problem ?? findTrouble(deps.db, "server", row.id)?.problem ?? null,
    images: listImages(deps.db).filter(({ builderId }) => builderId === row.id).length,
    running: open.filter(({ build }) => build.status === "running" && build.builderId === row.id).length,
    waiting: open.filter(
      ({ build, image }) => build.status === "waiting" && builderFor(builders, image)?.id === row.id,
    ).length,
    heir: heir === null ? null : serverOfBuilder(deps, heir),
  };
}

/** The panel's own server first, then the nodes by name. */
export const describeBuilders = (deps: Pick<AppDeps, "db">): ImageBuilder[] =>
  listBuilders(deps.db)
    .map((row) => describe(deps, row))
    .sort((one, other) =>
      one.server === MAIN_NODE ? -1 : other.server === MAIN_NODE ? 1 : one.server < other.server ? -1 : 1,
    );

/** Keeps what a server said of its builder the last time it had one started. */
export function noteBuilder(deps: Pick<AppDeps, "db" | "now">, id: string, prepared: PreparedBuilder): void {
  const row = findBuilder(deps.db, id);
  if (row === undefined) {
    return;
  }
  const same =
    row.state.status === "ready" &&
    row.state.engine === prepared.engine &&
    JSON.stringify(row.state.platforms) === JSON.stringify(prepared.platforms);
  if (!same) {
    updateBuilder(deps.db, id, {
      state: {
        status: "ready",
        problem: null,
        engine: prepared.engine,
        platforms: prepared.platforms,
        preparedAt: new Date(deps.now()).toISOString(),
      },
    });
  }
}

function requireBuilder(deps: Pick<AppDeps, "db">, server: string): BuilderRow {
  const id = server === MAIN_NODE ? MAIN_NODE : requireNode(deps, server).id;
  const row = findBuilder(deps.db, id);
  if (row === undefined) {
    throw notFound("This server does not build images.");
  }
  return row;
}

/** One at a time on each server: starting its builder again and taking it away can't cross. */
const laneOf = (id: string) => `image-builder:${id}`;

/**
 * Lets a server build, or changes what its builder may take, and starts it at once: whoever allows it sees
 * then and there whether it works, and how each processor's programs run on it.
 */
export function allowBuilder(
  deps: AppDeps,
  server: string,
  request: z.output<typeof saveImageBuilderRequest>,
): ActionRow {
  const node = server === MAIN_NODE ? null : requireNode(deps, server);
  if (node !== null) {
    assertSameVersion(deps, node);
  }
  const { cpus, memoryMb, atOnce, cacheGb, mirror, isDefault } = request;
  if (mirror !== null && findDestination(deps.db, mirror) === undefined) {
    throw badRequest("no_such_destination", "This registry is not one of the panel's.", {
      mirror: "Choose one of the registries",
    });
  }
  const id = node?.id ?? MAIN_NODE;
  const input = {
    type: imageBuilderActionType,
    title: `Start the image builder of ${server === MAIN_NODE ? "the panel's server" : server}`,
    lane: laneOf(id),
  };
  // Nothing is kept of a change that could not be carried out now.
  deps.actions.assertCanEnqueue(input);
  const before = findBuilder(deps.db, id);
  const others = listBuilders(deps.db).filter((row) => row.id !== id);
  const now = new Date(deps.now());
  saveBuilder(deps.db, {
    id,
    nodeId: node?.id ?? null,
    // One has to: the first, or the one that was and has nobody to give its place to.
    isDefault: isDefault || !others.some((row) => row.isDefault),
    cpus,
    memoryMb,
    atOnce,
    cacheGb,
    mirrorId: mirror,
    state: { ...(before?.state ?? NOT_STARTED), status: "preparing", problem: null },
    createdAt: now,
    updatedAt: now,
  });
  return deps.actions.enqueue({
    ...input,
    run: async (ctx) => {
      const row = findBuilder(deps.db, id);
      if (row === undefined) {
        return;
      }
      ctx.phase("image-builder");
      try {
        const prepared = await buildServer(deps, nodeOfBuilder(deps, row)).prepare(
          { builder: builderOrderOf(deps, row), accounts: mirrorAccountOf(deps, row) },
          ctx,
        );
        noteBuilder(deps, id, prepared);
        // Whatever else may be missing, the next build says so.
        endTrouble(deps, "server", id);
      } catch (error) {
        const cancelled = ctx.signal.aborted;
        updateBuilder(deps.db, id, {
          state: {
            ...NOT_STARTED,
            status: cancelled ? "idle" : "failed",
            problem: cancelled ? null : problemOf(error),
          },
        });
        throw error;
      }
    },
  });
}

/** Takes the builder away from a server, with the cache it kept there. */
export function dismissBuilder(deps: AppDeps, server: string): ActionRow {
  const row = requireBuilder(deps, server);
  const refuse = () => {
    const images = listImages(deps.db).filter(({ builderId }) => builderId === row.id);
    const [first] = images;
    if (first !== undefined) {
      throw conflict(
        "builder_in_use",
        images.length === 1
          ? `${first.projectName}/${first.name} is built on this server. Have it built elsewhere first.`
          : `${images.length} images are built on this server, such as ${first.projectName}/${first.name}. Have them built elsewhere first.`,
        undefined,
        { count: images.length, image: `${first.projectName}/${first.name}` },
      );
    }
    if (row.isDefault && listBuilders(deps.db).length > 1) {
      throw conflict(
        "builder_is_default",
        "This server builds the images that name none. Choose another one for them first.",
      );
    }
    if (
      listOpenBuilds(deps.db).some(({ build }) => build.builderId === row.id && build.status === "running")
    ) {
      throw conflict("builder_busy", "This server is building an image. Wait for it to finish or cancel it.");
    }
  };
  refuse();
  return deps.actions.enqueue({
    type: imageBuilderActionType,
    title: `Take the image builder away from ${server === MAIN_NODE ? "the panel's server" : server}`,
    lane: laneOf(row.id),
    run: async (ctx) => {
      refuse();
      await buildServer(deps, nodeOfBuilder(deps, row)).remove(ctx);
      deleteBuilder(deps.db, row.id);
      endTrouble(deps, "server", row.id);
    },
  });
}

/**
 * A builder nobody asks for goes, with its cache: that of a server which was a node until it left its panel,
 * or one that a restart kept from being taken away.
 */
export async function dropStrayBuilder(deps: AppDeps): Promise<void> {
  const builder = builderOf(deps);
  if (findBuilder(deps.db, MAIN_NODE) !== undefined || !existsSync(builder.folder)) {
    return;
  }
  const { controller, done } = trackWork(deps);
  try {
    await builder.remove({ signal: controller.signal, log: (line) => deps.logger.info(line) });
  } catch (error) {
    deps.logger.warn({ err: error }, "An image builder nobody uses is still on this server");
  } finally {
    done();
  }
}

/** After a restart, nobody is starting a builder any more, whatever its row says. */
export function settleBuilders(deps: Pick<AppDeps, "db">): void {
  for (const { id, state } of listBuilders(deps.db)) {
    if (state.status === "preparing") {
      updateBuilder(deps.db, id, { state: { ...state, status: "idle" } });
    }
  }
}
