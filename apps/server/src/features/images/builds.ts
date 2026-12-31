import {
  type BuiltRefKind,
  type giveImageTagRequest,
  type ImageBuildTrigger,
  imageTagActionType,
  SHORT_COMMIT_CHARS,
  type startImageBuildRequest,
} from "@opsifier/contract";
import { nanoid } from "nanoid";
import type { z } from "zod";
import type { ActionRow } from "../../core/actions";
import { type ActionSource, currentSource } from "../../core/actions/source";
import type { AppDeps } from "../../core/context";
import { badRequest, conflict, notFound } from "../../core/errors";
import { buildRefusals } from "../pipeline/barrier";
import { type Check, forReal } from "../requests/dry-run";
import type { GitRemote } from "../service-tabs/source/build/git";
import { builderFor, serverGone, serverOfBuilder } from "./builders";
import { withRegistry } from "./destinations";
import { type Followed, whereFollowed } from "./followed";
import { assertGivable, give, placesOf, rememberNames, type Wish, whileNaming } from "./names";
import { argumentsOf, contentKeyOf, isVersion, type Plan, planBuild, secretsOf, targetsOf } from "./plan";
import { failure } from "./problems";
import { queueOf, TURNED_OFF } from "./queue";
import { readFor } from "./reading";
import {
  type BuildRow,
  findBuild,
  findBuilt,
  findImageById,
  findKnownRef,
  findTag,
  type ImageRow,
  insertBuild,
  lastBuildNumber,
  listBuilders,
  listOpenBuilds,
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
  /** A delivery pipeline asks for it, and nobody else so far. */
  pipeline?: boolean;
}

const sameNames = (one: BuildRow["names"], other: BuildRow["names"]): boolean =>
  one.map(({ name }) => name).join("\n") === other.map(({ name }) => name).join("\n");

/** A commit nobody chose a name for has one that no other build gives. */
const isOwnName = ({ ref, chosen }: Pick<NewRequest, "ref" | "chosen">): boolean =>
  ref.kind === "commit" && !chosen;

/**
 * Puts a build in line, in the name of whoever asks for it now, or of the panel itself. Asked for twice
 * before its turn, it is built once.
 */
export function requestBuild(deps: AppDeps, image: ImageRow, request: NewRequest): BuildRow {
  const {
    ref,
    commit,
    plan,
    chosen,
    trigger,
    fresh = false,
    replace = false,
    rank,
    pipeline = false,
  } = request;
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
      (isOwnName(request) || sameNames(build.names, plan.names)),
  );
  if (already !== undefined) {
    // From now on somebody else wants it too, whatever becomes of the pipelines.
    return already.pipeline && !pipeline
      ? (updateBuild(deps.db, already.id, { pipeline: false }) ?? already)
      : already;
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
    pipeline,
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

type Asked = Omit<z.output<typeof startImageBuildRequest>, "requestKey" | "dryRun">;

/** The commit to build, and where one that was asked for by itself is followed. */
interface Found {
  commit: string;
  followed: Followed | null;
}

async function findCommit(
  deps: AppDeps,
  image: ImageRow,
  { ref: { kind, name }, names }: Asked,
  check: Check,
): Promise<Found> {
  check(() => assertBuildable(deps, image));
  /** One that is only tried out leaves nothing behind, not even that the repository could not be read. */
  const reading = { kept: check === forReal };
  if (kind === "commit") {
    return {
      commit: name,
      followed: names === undefined ? await whereFollowed(deps, image, name, reading) : null,
    };
  }
  const read = (remote: GitRemote) => readCommit(deps, remote, { kind, name });
  return { commit: await readFor(deps, [image], read, reading), followed: null };
}

/** What the settings of now make of it. A name of its own holds for as long as no other build takes its number. */
function planFound(
  deps: AppDeps,
  image: ImageRow,
  { ref, names, fresh, replace }: Asked,
  { commit, followed }: Found,
): { image: ImageRow; request: NewRequest } {
  const { name } = ref;
  // The repository took its time to answer.
  const now = findImageById(deps.db, image.id);
  if (now === undefined) {
    throw notFound("No such image.");
  }
  if (repositoryOf(now.source) !== repositoryOf(image.source)) {
    throw conflict("source_changed", "The repository of this image has just changed. Try again.");
  }
  const plan = planBuild(deps, now, {
    ref,
    commit,
    chosen: names ?? null,
    ...(followed === null
      ? {}
      : { own: { ruleId: followed.ruleId, number: lastBuildNumber(deps.db, now.id) + 1 } }),
  });
  if (plan === null) {
    throw badRequest(
      "no_names",
      `No rule of this image gives ${name} a name. Choose one.`,
      { names: "Choose a name" },
      { ref: name },
    );
  }
  const request: NewRequest = {
    ref,
    commit,
    plan,
    chosen: names !== undefined,
    trigger: "manual",
    fresh,
    replace,
  };
  return { image: now, request };
}

/**
 * Builds a branch, a tag or a commit now, under the names of the rules or under those somebody chose. A commit
 * with neither is built as the branch or the tag it was found at, and named after itself.
 */
export async function startBuild(
  deps: AppDeps,
  image: ImageRow,
  asked: Asked,
  { pipeline }: { pipeline: boolean },
): Promise<BuildRow> {
  const found = await findCommit(deps, image, asked, forReal);
  const { image: now, request } = planFound(deps, image, asked, found);
  const { ref, commit, chosen } = request;
  const [refusal] = pipeline ? buildRefusals(deps, now.projectName) : [];
  if (refusal !== undefined) {
    // Pipelines were turned off while the repository was read.
    throw refusal;
  }
  if (ref.kind !== "commit" && !chosen) {
    noteAsked(deps, now, { kind: ref.kind, name: ref.name }, commit);
  }
  return requestBuild(deps, now, { ...request, pipeline });
}

/** The build whose image the same code would be given again, as far as this panel knows. */
function sameImage(
  deps: AppDeps,
  image: ImageRow,
  { ref, commit, plan, fresh }: NewRequest,
): BuildRow | null {
  if (fresh === true) {
    return null;
  }
  const { given } = secretsOf(deps, image, ref.kind);
  const contentKey = contentKeyOf(
    deps,
    image.source,
    { ...plan, refKind: ref.kind },
    { arguments: argumentsOf(deps, image, plan.ruleId), secrets: given },
  );
  return findBuilt(deps.db, image.id, commit, contentKey) ?? null;
}

/** What a build would do, in the words of whoever reads it before it is asked for. */
export async function describeBuild(
  deps: AppDeps,
  asked: { image: ImageRow } & Asked,
  check: Check,
): Promise<string[]> {
  const found = await findCommit(deps, asked.image, asked, check);
  const { image, request } = planFound(deps, asked.image, asked, found);
  const { commit, plan, ref } = request;
  const at = found.followed ?? (ref.kind === "commit" ? null : { kind: ref.kind, name: ref.name });
  const builder = builderFor(listBuilders(deps.db), image);
  const same = sameImage(deps, image, request);
  const names = plan.names.map(({ name }) => name).join(", ");
  return [
    `Read ${repositoryOf(image.source)} at ${commit.slice(0, SHORT_COMMIT_CHARS)}${at === null ? "" : `, where the ${at.kind} ${at.name} leads or led`}`,
    same === null
      ? `Build ${plan.dockerfile} for ${plan.platform}${builder === null ? "" : ` on the server ${serverOfBuilder(deps, builder)}`}`
      : `Use the image that build ${same.reusedBuild ?? same.number} made of it, as long as every registry still has it`,
    ...plan.repositories.map((repository) => `Give it the name ${names} in ${repository}`),
  ];
}

/** Lets go of what only delivery pipelines wait for, everywhere or in one project, once they are turned off. */
export function dropPipelineBuilds(deps: AppDeps, projectName?: string): void {
  for (const { build, image } of listOpenBuilds(deps.db)) {
    if (
      build.pipeline &&
      build.status === "waiting" &&
      (projectName === undefined || image.projectName === projectName)
    ) {
      queueOf(deps).drop(build, ...TURNED_OFF);
    }
  }
}

/** Whether a build gave its image a version, which nothing may take back from it. */
const gaveVersion = ({ refKind, chosen, names }: BuildRow): boolean =>
  (refKind === "tag" || chosen) &&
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
    own: { ruleId: build.ruleId, number: lastBuildNumber(deps.db, image.id) + 1 },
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
      own: { ruleId: build.ruleId, number: build.number },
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
