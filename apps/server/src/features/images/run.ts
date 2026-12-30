import { SHORT_COMMIT_CHARS } from "@opsifier/contract";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import type { NodeRow } from "../nodes/repo";
import type { BuildRegistryAccount } from "../service-tabs/source/build/environment";
import { basesOf } from "./build";
import { noteBuilder } from "./builders";
import { endLimits } from "./causes";
import { withCode } from "./code";
import { accountOf, withRegistry } from "./destinations";
import { buildServer } from "./link";
import { assertGivable, give, type Place, placesOf, rememberNames, whileNaming, wishesOf } from "./names";
import { RegistryError } from "./oci/client";
import { argumentsOf, builderOrderOf, contentKeyOf, secretsOf, targetsOf } from "./plan";
import { failure } from "./problems";
import {
  type BuilderRow,
  type BuildRow,
  findBuildById,
  findBuilt,
  findDestination,
  findImageById,
  type ImageRow,
  pruneBuilds,
  updateBuild,
  updateImageRow,
} from "./repo";
import { openRepository } from "./source";
import type { BuildOrder } from "./wire";

/** Where a build goes, once its turn has come. */
export interface Placement {
  builder: BuilderRow;
  /** Null for the panel's own server. */
  node: NodeRow | null;
}

/**
 * The accounts a build has, one for each registry it speaks to: where the image goes first, then where its
 * base images are, then the mirror. Docker knows a registry by its address alone.
 */
function accountsOf(deps: AppDeps, image: ImageRow, builder: BuilderRow): BuildRegistryAccount[] {
  const accounts = new Map<string, BuildRegistryAccount>();
  const ids = [
    ...image.targets.map(({ destinationId }) => destinationId),
    ...image.reads,
    ...(builder.mirrorId === null ? [] : [builder.mirrorId]),
  ];
  for (const id of ids) {
    const row = findDestination(deps.db, id);
    if (row !== undefined && !accounts.has(row.address)) {
      accounts.set(row.address, accountOf(deps, row));
    }
  }
  return [...accounts.values()];
}

function orderOf(
  deps: AppDeps,
  image: ImageRow,
  build: BuildRow,
  builder: BuilderRow,
  secrets: BuildOrder["secrets"],
): BuildOrder {
  return {
    project: image.projectName,
    ref: { kind: build.refKind, name: build.refName },
    commit: build.commit,
    dockerfile: build.dockerfile,
    context: build.context,
    stage: build.stage,
    arguments: argumentsOf(deps, image, build.ruleId),
    secrets,
    platform: build.platform,
    fresh: build.fresh,
    targets: targetsOf(deps, image).map(({ destination, repository }) => ({
      address: destination.address,
      repository,
    })),
    accounts: accountsOf(deps, image, builder),
    builder: builderOrderOf(deps, builder),
  };
}

/** The build that made this very image already, as long as every registry still has it. */
async function alreadyBuilt(
  deps: AppDeps,
  build: BuildRow,
  places: readonly Place[],
  contentKey: string,
): Promise<{ number: number; digest: string } | null> {
  const before = build.fresh ? undefined : findBuilt(deps.db, build.imageId, build.commit, contentKey);
  if (before === undefined || before.digest === null) {
    return null;
  }
  const { digest } = before;
  const there = await Promise.all(
    places.map(({ session, repository }) => session.resolve(repository, digest)),
  );
  return there.every((found) => found === digest)
    ? { number: before.reusedBuild ?? before.number, digest }
    : null;
}

/** What a server downloads of the image. Only for people to read, so a registry that won't tell stops nothing. */
async function sizeOf(places: readonly Place[], digest: string, platform: string): Promise<number | null> {
  const [place] = places;
  try {
    const manifest = await place?.session.read(place.repository, digest);
    return place === undefined || manifest == null
      ? null
      : await place.session.sizeOf(place.repository, manifest, platform);
  } catch (error) {
    if (error instanceof RegistryError) {
      return null;
    }
    throw error;
  }
}

/**
 * One build from its turn to its names: the same image is never built twice, what could not be named in the
 * end is not built at all, and the names are given once the image is in every registry.
 */
export async function runBuild(
  deps: AppDeps,
  id: string,
  { builder, node }: Placement,
  ctx: ActionContext,
): Promise<void> {
  const build = findBuildById(deps.db, id);
  const image = build === undefined ? undefined : findImageById(deps.db, build.imageId);
  if (build === undefined || image === undefined) {
    throw failure("image_gone", "This image was deleted before it was built.");
  }
  const targets = targetsOf(deps, image);
  if (targets.length === 0) {
    throw failure("no_destination", "This image has nowhere to go: choose a registry in its settings.");
  }
  const { given, withheld } = secretsOf(deps, image, build.refKind);
  const order = orderOf(deps, image, build, builder, given);
  const contentKey = contentKeyOf(deps, image.source, build, order);
  updateBuild(deps.db, id, { contentKey });

  ctx.phase("image-check");
  const places = placesOf(deps, targets, ctx.signal);
  const reused = await withRegistry(async () => {
    const before = await alreadyBuilt(deps, build, places, contentKey);
    await assertGivable(places, wishesOf(deps, build), before?.digest ?? null);
    return before;
  });

  let digest: string;
  if (reused === null) {
    ctx.phase("image-build");
    if (node !== null) {
      ctx.log(`Building on ${node.name}`);
    }
    if (withheld.length > 0) {
      ctx.log(`Kept for the builds of Git tags, so not given to this one: ${withheld.join(", ")}`);
    }
    const server = buildServer(deps, node);
    const { accounts, platform } = order;
    await server.check({ builder: order.builder, platform, accounts, registries: [] }, ctx);
    const code = { name: build.refName, commit: build.commit };
    const built = await withCode(deps, openRepository(deps, image), code, ctx, async (tree) => {
      updateImageRow(deps.db, image.id, { bases: await basesOf(tree, order) });
      // Only what a server was really put to work for counts: the rest cost it nothing.
      updateBuild(deps.db, id, { attempts: build.attempts + 1 });
      return server.build(order, tree, ctx);
    });
    noteBuilder(deps, builder.id, built.builder);
    endLimits(deps, image.id, builder.id);
    digest = built.digest;
  } else {
    digest = reused.digest;
    // One that was held back on its way to its names finds its own image.
    const which = reused.number === build.number ? "This build" : `Build ${reused.number}`;
    ctx.log(
      `${which} already made this image from ${build.commit.slice(0, SHORT_COMMIT_CHARS)}: only its names are given`,
    );
  }
  // From here on it is there, whatever becomes of its names: doing it again only gives those that are missing.
  updateBuild(deps.db, id, {
    digest,
    reusedBuild: reused === null || reused.number === build.number ? null : reused.number,
  });
  ctx.commit();
  ctx.phase("image-names");

  const problem = await withRegistry(() =>
    whileNaming(deps, image.id, ctx.signal, async () => {
      const given = await give(places, wishesOf(deps, build), digest, (line) => ctx.log(line));
      updateBuild(deps.db, id, { names: given.names });
      rememberNames(deps, image.id, given.names, {
        build: build.number,
        rank: build.rank,
        digest,
        actorEmail: null,
      });
      return given.problem;
    }),
  );
  updateBuild(deps.db, id, { sizeBytes: await sizeOf(places, digest, build.platform) });
  pruneBuilds(deps.db, image.id);
  if (problem !== null) {
    throw problem;
  }
}
