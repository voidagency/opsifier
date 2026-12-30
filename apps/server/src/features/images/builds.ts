import {
  type BuiltRefKind,
  type giveImageTagRequest,
  type ImageBuildTrigger,
  imageTagActionType,
  type startImageBuildRequest,
} from "@opsifier/contract";
import { nanoid } from "nanoid";
import type { z } from "zod";
import type { ActionRow } from "../../core/actions";
import { type ActionSource, currentSource } from "../../core/actions/source";
import type { AppDeps } from "../../core/context";
import { badRequest, conflict, notFound } from "../../core/errors";
import { builderFor, serverGone } from "./builders";
import { withRegistry } from "./destinations";
import { assertGivable, give, placesOf, rememberNames, type Wish, whileNaming } from "./names";
import { isVersion, type Plan, planBuild, targetsOf } from "./plan";
import { failure } from "./problems";
import { queueOf } from "./queue";
import { readFor } from "./reading";
import {
  type BuildRow,
  findBuild,
  findImageById,
  findKnownRef,
  findTag,
  type ImageRow,
  insertBuild,
  lastBuildNumber,
  listBuilders,
  listOpenBuildsOf,
  noteRefs,
  updateBuild,
} from "./repo";
import { readCommit, repositoryOf, sourceKey } from "./source";

export function requireBuild(deps: Pick<AppDeps, "db">, image: ImageRow, number: number): BuildRow {
  const row = findBuild(deps.db, image.id, number);
  if (row === undefined) {
    throw notFound("This image has no such build.");
  }
  return row;
}

export interface NewRequest {
  ref: { kind: BuiltRefKind; name: string };
  commit: string;
  plan: Plan;
  chosen: boolean;
  trigger: ImageBuildTrigger;
  fresh?: boolean;
  replace?: boolean;
  rank?: number;
}

const sameNames = (one: BuildRow["names"], other: BuildRow["names"]): boolean =>
  one.map(({ name }) => name).join("\n") === other.map(({ name }) => name).join("\n");

/**
 * Puts a build in line, in the name of whoever asks for it now, or of the panel itself. Asked for twice
 * before its turn, it is built once.
 */
export function requestBuild(deps: AppDeps, image: ImageRow, request: NewRequest): BuildRow {
  const { ref, commit, plan, chosen, trigger, fresh = false, replace = false, rank } = request;
  const source: ActionSource = currentSource() ?? { origin: "system" };
  const already = listOpenBuildsOf(deps.db, image.id).find(
    (build) =>
      build.status === "waiting" &&
      build.refKind === ref.kind &&
      build.refName === ref.name &&
      build.commit === commit &&
      build.chosen === chosen &&
      build.fresh === fresh &&
      build.replace === replace &&
      (rank === undefined || build.rank === rank) &&
      sameNames(build.names, plan.names),
  );
  if (already !== undefined) {
    return already;
  }
  const row = insertBuild(deps.db, {
    id: nanoid(),
    imageId: image.id,
    ...(rank === undefined ? {} : { rank }),
    trigger,
    actorEmail: source.actorEmail ?? null,
    origin: source.origin,
    originDetail: source.detail ?? null,
    repository: repositoryOf(image.source),
    refKind: ref.kind,
    refName: ref.name,
    commit,
    ...plan,
    chosen,
    fresh,
    replace,
    requestedAt: new Date(deps.now()),
  });
  queueOf(deps).kick();
  return row;
}

function assertBuildable(deps: AppDeps, image: ImageRow): void {
  if (image.lostServer !== null) {
    const { code, message, params } = serverGone(image.lostServer);
    throw conflict(code, message, undefined, params);
  }
  if (builderFor(listBuilders(deps.db), image) === null) {
    throw conflict(
      "no_build_server",
      "No server of this panel builds images. An administrator can let one, in the settings.",
    );
  }
}

/**
 * The next look at the repository finds this where it was just built from, and has nothing to add. A tag that
 * is known somewhere else was moved: what is done about it is for that look to say.
 */
function noteAsked(
  deps: AppDeps,
  image: ImageRow,
  { kind, name }: { kind: "branch" | "tag"; name: string },
  commit: string,
): void {
  if (
    image.knownRepository === sourceKey(image.source) &&
    (kind === "branch" || findKnownRef(deps.db, image.id, kind, name) === undefined)
  ) {
    noteRefs(deps.db, image.id, [{ kind, name, commit }]);
  }
}

/** Builds a branch, a tag or a commit now, under the names of the rules or under those somebody chose. */
export async function startBuild(
  deps: AppDeps,
  image: ImageRow,
  { ref, names, fresh, replace }: z.output<typeof startImageBuildRequest>,
): Promise<BuildRow> {
  assertBuildable(deps, image);
  const { kind, name } = ref;
  const commit =
    kind === "commit"
      ? name
      : await readFor(deps, [image], (remote) => readCommit(deps, remote, { kind, name }));
  // The repository took its time to answer: these are the settings of now.
  const now = findImageById(deps.db, image.id);
  if (now === undefined) {
    throw notFound("No such image.");
  }
  if (repositoryOf(now.source) !== repositoryOf(image.source)) {
    throw conflict("source_changed", "The repository of this image has just changed. Try again.");
  }
  const plan = planBuild(deps, now, { ref, commit, chosen: names ?? null });
  if (plan === null) {
    throw badRequest(
      "no_names",
      kind === "commit"
        ? "A commit has no name of its own. Choose one for the image."
        : `No rule of this image gives ${name} a name. Choose one.`,
      { names: "Choose a name" },
      { ref: name },
    );
  }
  if (kind !== "commit" && names === undefined) {
    noteAsked(deps, now, { kind, name }, commit);
  }
  return requestBuild(deps, now, {
    ref,
    commit,
    plan,
    chosen: names !== undefined,
    trigger: "manual",
    fresh,
    replace,
  });
}

/** Whether a build gave its image a version, which nothing may take back from it. */
const gaveVersion = ({ refKind, chosen, names }: BuildRow): boolean =>
  (refKind !== "branch" || chosen) &&
  names.some(({ moves, outcomes }) => !moves && Object.values(outcomes).includes("done"));

/**
 * The same code again, with the settings of now. One that failed goes on from where it stopped. One that
 * went well is built anew from the first step. Either way it keeps its place: a name that a newer build has
 * been given since stays there.
 */
export function retryBuild(deps: AppDeps, image: ImageRow, build: BuildRow): BuildRow {
  assertBuildable(deps, image);
  if (build.status === "waiting" || build.status === "running") {
    throw conflict("build_unfinished", "This build has not finished yet.");
  }
  if (build.repository !== repositoryOf(image.source)) {
    throw conflict("source_changed", "This image comes from another repository since this build.");
  }
  const again = build.status === "succeeded";
  if (again && gaveVersion(build)) {
    throw conflict(
      "version_exists",
      "This build gave its image a version, and a version is never given twice. Push another tag.",
    );
  }
  const ref = { kind: build.refKind, name: build.refName };
  const plan = planBuild(deps, image, {
    ref,
    commit: build.commit,
    chosen: build.chosen ? build.names.map(({ name }) => name) : null,
  });
  if (plan === null) {
    throw conflict("rules_changed", "No rule of this image takes this any more.");
  }
  return requestBuild(deps, image, {
    ref,
    commit: build.commit,
    plan,
    chosen: build.chosen,
    trigger: "retry",
    fresh: again || build.fresh,
    replace: build.replace,
    rank: build.rank,
  });
}

/** What waits follows the settings of now: they are what it would be built with. */
export function replanWaiting(deps: AppDeps, image: ImageRow, moved: boolean): void {
  for (const build of listOpenBuildsOf(deps.db, image.id)) {
    if (build.status !== "waiting") {
      continue;
    }
    if (moved) {
      queueOf(deps).drop(build, "source_changed", "This image comes from another repository now.");
      continue;
    }
    const plan = planBuild(deps, image, {
      ref: { kind: build.refKind, name: build.refName },
      commit: build.commit,
      chosen: build.chosen ? build.names.map(({ name }) => name) : null,
    });
    if (plan === null) {
      queueOf(deps).drop(build, "rules_changed", "No rule of this image takes this any more.");
    } else {
      updateBuild(deps.db, build.id, plan);
    }
  }
}

/** Gives the image of a build one more name, everywhere it is. Nothing is built and nothing is sent. */
export function giveTag(
  deps: AppDeps,
  image: ImageRow,
  { name, build: number, replace }: z.output<typeof giveImageTagRequest>,
): ActionRow {
  const { digest } = requireBuild(deps, image, number);
  if (digest === null) {
    throw conflict("build_without_image", "This build made no image.");
  }
  const known = findTag(deps.db, image.id, name);
  const version = isVersion(deps, image, name);
  if (version && known !== undefined && known.digest !== digest) {
    throw conflict(
      "version_exists",
      `${name} is the version build ${known.build} made. A version is never given twice.`,
      { name: "This version already exists" },
      { name },
    );
  }
  const wish: Wish = {
    name,
    moves: !version,
    taken: version || (known === undefined && !replace) ? "refuse" : "take",
    late: false,
  };
  return deps.actions.enqueue({
    type: imageTagActionType,
    title: `Give the name ${name} to build ${number} of ${image.projectName}/${image.name}`,
    projectName: image.projectName,
    lane: `image-tag:${image.id}`,
    run: async (ctx) => {
      const now = findImageById(deps.db, image.id);
      if (now === undefined) {
        throw failure("image_gone", "This image was deleted.");
      }
      await withRegistry(async () => {
        const all = placesOf(deps, targetsOf(deps, now), ctx.signal);
        const holds = await Promise.all(
          all.map(async ({ session, repository }) => (await session.resolve(repository, digest)) === digest),
        );
        const places = all.filter((_, index) => holds[index]);
        for (const { key } of all.filter((_, index) => !holds[index])) {
          ctx.log(`${key} doesn't have this image: nothing changes there`);
        }
        if (places.length === 0) {
          throw failure("image_lost", "No registry of this image has it any more.");
        }
        await whileNaming(deps, image.id, ctx.signal, async () => {
          await assertGivable(places, [wish], digest);
          ctx.commit();
          const { names, problem } = await give(places, [wish], digest, ctx.log);
          rememberNames(deps, image.id, names, {
            build: number,
            // Ahead of every build asked for until now: only a later one gives it to another image.
            rank: lastBuildNumber(deps.db, image.id) + 1,
            digest,
            actorEmail: currentSource()?.actorEmail ?? null,
          });
          if (problem !== null) {
            throw problem;
          }
        });
      });
    },
  });
}
