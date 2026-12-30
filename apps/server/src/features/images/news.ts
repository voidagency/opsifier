import { MAX_NEW_AT_ONCE, type RepositoryRef, sortRefs } from "@opsifier/contract";
import { type ActionSource, runAs } from "../../core/actions/source";
import type { AppDeps } from "../../core/context";
import { emitEvent } from "../notifications/service";
import { requestBuild } from "./builds";
import { type Plan, planBuild } from "./plan";
import { queueOf } from "./queue";
import {
  findBuild,
  findTag,
  forgetRefs,
  type ImageRow,
  listKnownRefs,
  listOpenBuildsOf,
  noteMovedTag,
  noteRefs,
  updateImageRow,
} from "./repo";
import { repositoryOf, sourceKey } from "./source";

/** Why a repository was read, which is written with the builds that come of it. */
export interface Asked {
  /** Who wanted it read. The panel itself, for the regular look. */
  by: ActionSource;
  /** What its Git host says was pushed, by the full name of each, with whoever did it when it says so. */
  pushed: Map<string, string | null>;
}

/** Stands for a signal that didn't say what was pushed. */
export const SOMETHING = "*";

export const fullNameOf = ({ kind, name }: Pick<RepositoryRef, "kind" | "name">): string =>
  `refs/${kind === "branch" ? "heads" : "tags"}/${name}`;

/** What a reading came to for one image. */
export interface News {
  builds: number;
  /** How many were new, when they were too many to be built by themselves. */
  tooMany: number | null;
  /** The Git tags that were moved since their version was given, which stays as it is. */
  moved: string[];
}

export const NO_NEWS: News = { builds: 0, tooMany: null, moved: [] };

interface Wanted extends RepositoryRef {
  plan: Plan;
}

/** The commits that the versions among these names were given from, for those that were given. */
const givenFrom = (deps: AppDeps, image: ImageRow, names: Plan["names"]): Array<string | undefined> =>
  names
    .filter(({ moves }) => !moves)
    .flatMap(({ name }) => findTag(deps.db, image.id, name) ?? [])
    .map(({ build }) => findBuild(deps.db, image.id, build)?.commit);

/** What of a repository is not as it was at the last look, and what the rules take of it. */
function compare(deps: AppDeps, image: ImageRow, refs: readonly RepositoryRef[]) {
  const known = new Map(listKnownRefs(deps.db, image.id).map((ref) => [fullNameOf(ref), ref]));
  const changed: RepositoryRef[] = [];
  const wanted: Wanted[] = [];
  const moved: RepositoryRef[] = [];
  for (const ref of refs) {
    const before = known.get(fullNameOf(ref));
    if (before !== undefined && ref.commit === (before.movedTo ?? before.commit)) {
      continue;
    }
    // Put back where it was first, a tag is again what its version was made of.
    if (before?.commit === ref.commit) {
      changed.push(ref);
      continue;
    }
    const { kind, name, commit } = ref;
    const plan = planBuild(deps, image, { ref: { kind, name }, commit, chosen: null });
    const given = before === undefined || kind === "branch" ? [] : givenFrom(deps, image, plan?.names ?? []);
    if (given.some((from) => from !== commit)) {
      moved.push(ref);
      continue;
    }
    changed.push(ref);
    if (plan !== null && given.length === 0) {
      wanted.push({ kind, name, commit, plan });
    }
  }
  return { changed, wanted, moved };
}

/** Whoever pushed a branch again no longer wants what it was before, if that has not begun. */
function dropOlder(deps: AppDeps, image: ImageRow, { kind, name, commit }: RepositoryRef): void {
  for (const build of listOpenBuildsOf(deps.db, image.id)) {
    if (
      build.status === "waiting" &&
      (build.trigger === "push" || build.trigger === "watch") &&
      build.refKind === kind &&
      build.refName === name &&
      build.commit !== commit
    ) {
      queueOf(deps).drop(build, "superseded", `${name} was pushed again before its turn came.`);
    }
  }
}

/** Puts one in line, in the name of whoever pushed it when a signal said so. */
function ask(deps: AppDeps, image: ImageRow, { plan, ...ref }: Wanted, { by, pushed }: Asked): void {
  dropOlder(deps, image, ref);
  const said = [fullNameOf(ref), SOMETHING].find((name) => pushed.has(name));
  const login = said === undefined ? undefined : pushed.get(said);
  const source: ActionSource =
    said === undefined ? by : { origin: "webhook", ...(login == null ? {} : { detail: `Push by ${login}` }) };
  const { kind, name, commit } = ref;
  runAs(source, () =>
    requestBuild(deps, image, {
      ref: { kind, name },
      commit,
      plan,
      chosen: false,
      trigger: said === undefined ? "watch" : "push",
    }),
  );
}

/**
 * Weighs what a repository holds now against what it held at the last look, and puts in line what the rules
 * of the image take of the difference.
 *
 * Every branch and tag is noted, taken or not. So the first look builds nothing, and neither does a rule
 * added later to an image already followed: what was there before is no news. One that is gone stays known,
 * as a copy of a repository can lose some and have them back.
 */
export function takeNews(deps: AppDeps, image: ImageRow, refs: readonly RepositoryRef[], asked: Asked): News {
  // All or nothing: a push noted by a panel that stops before its build is in line would never be built.
  return deps.db.transaction((): News => {
    const repository = sourceKey(image.source);
    if (image.knownRepository !== repository) {
      forgetRefs(deps.db, image.id);
      noteRefs(deps.db, image.id, refs);
      updateImageRow(deps.db, image.id, { knownRepository: repository });
      return NO_NEWS;
    }
    const { changed, wanted, moved } = compare(deps, image, refs);
    noteRefs(deps.db, image.id, changed);
    for (const { name, commit } of moved) {
      noteMovedTag(deps.db, image.id, name, commit);
    }
    const tooMany = wanted.length > MAX_NEW_AT_ONCE;
    // The highest version last: that is the one `latest` stays on.
    for (const each of tooMany ? [] : sortRefs(wanted).reverse()) {
      ask(deps, image, each, asked);
    }
    return {
      builds: tooMany ? 0 : wanted.length,
      tooMany: tooMany ? wanted.length : null,
      moved: moved.map(({ name }) => name),
    };
  });
}

/**
 * Somebody pushed and waits for images that aren't going to be: whoever follows failures is told why, once
 * for all the images of that repository.
 */
export function tellNews(deps: AppDeps, found: ReadonlyArray<{ image: ImageRow; news: News }>): void {
  const tell = (what: string, some: typeof found, title: string, body: (images: string) => string): void => {
    const [first] = some;
    if (first !== undefined) {
      emitEvent(deps, {
        id: `image-${what}:${sourceKey(first.image.source)}:${deps.now()}`,
        name: "imageBuildFailed",
        title: `${title} in ${repositoryOf(first.image.source)}`,
        body: body(some.map(({ image }) => `${image.projectName}/${image.name}`).join(", ")),
      });
    }
  };
  const flooded = found.filter(({ news }) => news.tooMany !== null);
  tell(
    "many",
    flooded,
    `Not built: ${Math.max(...flooded.map(({ news }) => news.tooMany ?? 0))} branches and tags are new at once`,
    (images) =>
      `This happens when a repository is imported or copied. The panel builds up to ${MAX_NEW_AT_ONCE} by itself at a time for an image, so it built none of these for ${images}. Build the ones you need by hand, on the page of the image.`,
  );
  const kept = found.filter(({ news }) => news.moved.length > 0);
  const [tag = "", ...others] = new Set(kept.flatMap(({ news }) => news.moved));
  tell(
    "moved",
    kept,
    `Not built again: ${others.length === 0 ? `${tag} was` : `${tag} and ${others.length} more tags were`} moved`,
    (images) =>
      `A version is given once, so its image stays what it was: ${images}. Push another tag to build the new code.`,
  );
}
