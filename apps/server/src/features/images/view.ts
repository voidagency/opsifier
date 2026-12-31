import type {
  ImageBuild,
  ImageBuildWait,
  ImageEntry,
  ImageProblem,
  ImageTag,
  ImageTrouble,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { type Access, hasProjectLevel } from "../access/rules";
import { keyOf } from "../requests/repo";
import { builderFor, serverOfBuilder } from "./builders";
import { type Standing, standingTroubles } from "./causes";
import { targetsOf } from "./plan";
import { queueOf } from "./queue";
import {
  type BuilderRow,
  type BuildRow,
  findLastBuild,
  type ImageRow,
  listBuilders,
  listOpenBuilds,
  listTags,
  type OpenBuild,
  type ShownTag,
  sizeBefore,
} from "./repo";
import { repositoryOf } from "./source";
import { isFollowed } from "./watch";

/** The names an image is shown with in a list: the last ones given. */
const SHOWN_TAGS = 3;

export const toTag = ({
  name,
  moves,
  build,
  digest,
  actorEmail,
  movedTo,
  updatedAt,
}: ShownTag): ImageTag => ({
  name,
  moves,
  build,
  digest,
  actorEmail,
  // A name that moves follows the last build, whatever became of the tag that one came from.
  movedTo: moves ? null : movedTo,
  updatedAt: updatedAt.toISOString(),
});

/** What describing builds takes, read once for all those of an answer. */
export interface Now {
  builders: BuilderRow[];
  troubles: Standing[];
  waits: Map<string, ImageBuildWait>;
  /** Whether the caller may read what this project's images are made of, and what their builds print. */
  readsAll: (project: string) => boolean;
}

export function nowOf(deps: AppDeps, access: Access): Now {
  const troubles = standingTroubles(deps);
  return {
    builders: listBuilders(deps.db),
    troubles,
    waits: queueOf(deps).waits(troubles),
    readsAll: (project) => hasProjectLevel(access, project, "operator"),
  };
}

/** A viewer is told what is wrong, and not what a step or another server said: that is for the log. */
function inBrief<T extends ImageProblem | null>(problem: T, readsAll: boolean): T | ImageProblem {
  const { reason, step, ...params } = problem?.params ?? {};
  return problem === null || readsAll || (reason === undefined && step === undefined)
    ? problem
    : { code: problem.code, message: "An operator of the project can read why.", params };
}

/** What is in the way of the images somebody may see, counted on them alone. */
export const toTroubles = ({ troubles, readsAll }: Now, seen: ReadonlySet<string>): ImageTrouble[] =>
  troubles.flatMap(({ id, kind, name, problem, since, images }) => {
    const held = images.filter((image) => seen.has(image.id));
    const readable = held.some(({ projectName }) => readsAll(projectName));
    return held.length === 0
      ? []
      : [
          {
            id,
            kind,
            name,
            problem: inBrief(problem, readable),
            since: since.toISOString(),
            images: held.length,
          },
        ];
  });

export function toBuild(
  deps: Pick<AppDeps, "db">,
  { build, image }: { build: BuildRow; image: ImageRow },
  { builders, waits, readsAll }: Now,
): ImageBuild {
  const next = build.status === "waiting" ? builderFor(builders, image) : null;
  const wait = waits.get(build.id);
  const all = readsAll(image.projectName);
  return {
    projectName: image.projectName,
    imageName: image.name,
    number: build.number,
    status: build.status,
    wait: wait === undefined ? null : { ...wait, problem: inBrief(wait.problem, all) },
    trigger: build.trigger,
    actorEmail: build.actorEmail,
    origin: build.origin,
    originDetail: build.originDetail,
    requestKey: keyOf(deps.db, "build", build.id),
    repository: all ? build.repository : null,
    ref: { kind: build.refKind, name: build.refName },
    commit: build.commit,
    recipe: all ? { dockerfile: build.dockerfile, context: build.context, stage: build.stage } : null,
    fresh: build.fresh,
    names: build.names,
    chosen: build.chosen,
    repositories: build.repositories,
    server: next === null ? build.server : serverOfBuilder(deps, next),
    platform: build.platform,
    digest: build.digest,
    sizeBytes: build.sizeBytes,
    sizeBefore: build.sizeBytes === null ? null : sizeBefore(deps.db, build),
    reusedBuild: build.reusedBuild,
    problem: inBrief(build.problem, all),
    actionId: build.actionId,
    returns: build.returns,
    requestedAt: build.requestedAt.toISOString(),
    startedAt: build.startedAt?.toISOString() ?? null,
    finishedAt: build.finishedAt?.toISOString() ?? null,
  };
}

export function toEntry(
  deps: Pick<AppDeps, "db">,
  image: ImageRow,
  now: Now,
  open: readonly OpenBuild[] = listOpenBuilds(deps.db),
): ImageEntry {
  const last = findLastBuild(deps.db, image.id);
  const builder = builderFor(now.builders, image);
  const all = now.readsAll(image.projectName);
  return {
    projectName: image.projectName,
    name: image.name,
    repository: all ? repositoryOf(image.source) : null,
    platform: image.platform,
    server: builder === null ? null : serverOfBuilder(deps, builder),
    lostServer: image.lostServer,
    repositories: targetsOf(deps, image).map(({ key }) => key),
    rules: all ? image.rules.map(({ on, pattern }) => ({ on, pattern })) : [],
    watch: image.watch,
    followed: isFollowed(image),
    watchedAt: image.watchedAt?.toISOString() ?? null,
    repositoryProblem: inBrief(image.repositoryProblem, all),
    troubles: now.troubles
      .filter(({ images }) => images.some(({ id }) => id === image.id))
      .map(({ id }) => id),
    lastBuild: last === undefined ? null : toBuild(deps, { build: last, image }, now),
    waiting: open.filter(({ build }) => build.imageId === image.id && build.status === "waiting").length,
    tags: listTags(deps.db, image.id, { limit: SHOWN_TAGS }).rows.map(toTag),
    createdAt: image.createdAt.toISOString(),
  };
}
